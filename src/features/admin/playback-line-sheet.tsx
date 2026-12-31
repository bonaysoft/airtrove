import { type PlaybackRoute, playbackRoutesOf, type StorageSummary, uploadRoutesOf } from '@shared/types/storage'
import { useMutation, useQuery } from '@tanstack/react-query'
import { LoaderCircle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { nodeName } from '@/features/admin/admin-nodes'
import { adminButtonClass, adminButtonLightClass } from '@/features/admin/admin-ui'
import { type LineSpeed, timeLine } from '@/features/admin/playback-speed'
import { StorageLogo } from '@/features/admin/storage-state'
import { ApiError, getStorage, listDownloaders, testUploadLine, updateStorage } from '@/shared/api'
import { formatSpeed } from '@/shared/lib/format-size'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/shared/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/shared/ui/sheet'

const LINES_AT_ONCE = 5

type Measurement = LineSpeed & { elapsedMs?: number; colo?: string | null }
type Results = Partial<Record<PlaybackRoute, Measurement>>

function fastestOf(results: Results): string | undefined {
  let fastest: { route: string; speed: number } | undefined
  for (const [route, result] of Object.entries(results)) {
    if (result.status === 'timed' && result.bytesPerSecond > (fastest?.speed ?? 0))
      fastest = { route, speed: result.bytesPerSecond }
  }
  return fastest?.route
}

export function StorageLineSheet({
  upload,
  storage,
  open,
  onOpenChange,
  onUpdated,
}: {
  upload: boolean
  storage: StorageSummary | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onUpdated: (storage: StorageSummary) => void
}) {
  return (
    <Sheet open={open && storage !== null} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-0 bg-ground-raise p-0 sm:max-w-[520px] data-[side=right]:sm:max-w-[520px]"
      >
        {storage && open ? (
          <StorageLines
            key={storage.id}
            upload={upload}
            storage={storage}
            onOpenChange={onOpenChange}
            onUpdated={onUpdated}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  )
}

function StorageLines({
  upload,
  storage,
  onOpenChange,
  onUpdated,
}: {
  upload: boolean
  storage: StorageSummary
  onOpenChange: (open: boolean) => void
  onUpdated: (storage: StorageSummary) => void
}) {
  const { t } = useTranslation()
  const title = t(upload ? 'uploadLine' : 'playbackLine')
  const current = upload ? storage.uploadRoute : storage.playbackRoute
  const [selected, setSelected] = useState(current)
  const [nodeId, setNodeId] = useState('')
  const [unavailable, setUnavailable] = useState(false)
  const cannotDiscard = upload && storage.kind === 'quark' && !storage.cookieCloud
  const nodes = useQuery({
    queryKey: queryKeys.downloaders,
    queryFn: async () => (await listDownloaders()).items,
    enabled: upload && !cannotDiscard,
  })
  const online = nodes.data?.filter((node) => node.enabled && node.healthStatus === 'online') ?? []
  const node = online.find((item) => item.id === nodeId) ?? (!nodeId ? online[0] : undefined)

  const [results, setResults] = useState<Results>({})
  const [testing, setTesting] = useState<readonly PlaybackRoute[]>([])
  const [runningTest, setRunningTest] = useState(false)
  const running = useRef<AbortController | null>(null)
  const routes = upload
    ? uploadRoutesOf(storage.kind)
    : playbackRoutesOf(storage.kind).filter((route) => route !== 'direct' || !storage.cookieCloud)
  const fastest = runningTest ? undefined : fastestOf(results)

  useEffect(() => () => running.current?.abort(), [])

  async function testLines() {
    const run = new AbortController()
    running.current = run
    setResults({})
    setRunningTest(true)
    setUnavailable(false)
    try {
      if (upload) {
        if (!node) return
        setNodeId(node.id)
        for (const route of routes) {
          run.signal.throwIfAborted()
          setTesting([route])
          let result: Measurement
          try {
            const { elapsedMs, sizeBytes, colo } = await testUploadLine(storage.id, node.id, route, run.signal)
            result = { status: 'timed', elapsedMs, colo, bytesPerSecond: (sizeBytes * 1000) / elapsedMs }
          } catch (error) {
            if (run.signal.aborted) return
            if (error instanceof ApiError && error.status === 409) {
              setUnavailable(true)
              return
            }
            result = { status: 'failed' }
          }
          setResults((previous) => ({ ...previous, [route]: result }))
        }
        return
      }

      for (let start = 0; start < routes.length; start += LINES_AT_ONCE) {
        const batch = routes.slice(start, start + LINES_AT_ONCE)
        setTesting(batch)
        await Promise.all(
          batch.map(async (route) => {
            const speed = await timeLine(storage.id, route, run.signal)
            setResults((current) => ({ ...current, [route]: speed }))
            setTesting((current) => current.filter((other) => other !== route))
          }),
        )
      }
    } catch (error) {
      if (!run.signal.aborted) throw error
    } finally {
      setTesting([])
      running.current = null
      setRunningTest(false)
    }
  }

  const save = useMutation({
    mutationFn: async (route: PlaybackRoute) => {
      const { etag } = await getStorage(storage.id)
      return (await updateStorage(storage.id, etag ?? '', upload ? { uploadRoute: route } : { playbackRoute: route }))
        .item
    },
    onSuccess: (item) => {
      onUpdated(item)
      onOpenChange(false)
      toast.success(t(upload ? 'uploadLineSwitched' : 'playbackLineSwitched'))
    },
    onError: (error) =>
      toast.error(
        error instanceof Error ? error.message : t(upload ? 'uploadLineSwitchFailed' : 'playbackLineSwitchFailed'),
      ),
  })

  return (
    <>
      <SheetHeader className="shrink-0 border-line border-b px-6 pt-5 pb-4">
        <div className="flex items-center gap-3.5 pr-9">
          <StorageLogo kind={storage.kind} />
          <div className="min-w-0">
            <SheetTitle className="font-semibold text-[18px] text-ink tracking-[-0.02em]">{title}</SheetTitle>
            <SheetDescription className="mt-0.5 truncate text-[13px] text-ink-3">{storage.name}</SheetDescription>
          </div>
        </div>
      </SheetHeader>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        {cannotDiscard ? (
          <p className="text-[13px] text-ink-2">{t('uploadLineNoAbort')}</p>
        ) : upload ? (
          <div className="mb-4 grid gap-2">
            <span className="text-[13px] text-ink-2">{t('uploadLineNode')}</span>
            <Select
              value={node?.id ?? null}
              disabled={runningTest || !online.length}
              onValueChange={(id) => {
                if (!id) return
                setNodeId(id)
                setResults({})
                setUnavailable(false)
              }}
            >
              <SelectTrigger aria-label={t('uploadLineNode')} className="w-full">
                <SelectValue>
                  {node ? nodeName(node, t) : nodes.isPending ? t('loading') : t('uploadLineNoNode')}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {online.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {nodeName(item, t)}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            {unavailable || nodes.isError ? (
              <p role="alert" className="text-[13px] text-danger">
                {t('uploadLineUnavailable')}
              </p>
            ) : null}
          </div>
        ) : null}
        <fieldset className="grid gap-1.5" disabled={save.isPending}>
          <legend className="sr-only">{title}</legend>
          {routes.map((route) => (
            <label
              key={route}
              className={cn(
                'flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border px-3 py-2',
                selected === route ? 'border-ink bg-glass' : 'border-line',
              )}
            >
              <input
                type="radio"
                name="storage-line"
                className="size-4 shrink-0 accent-ink"
                checked={selected === route}
                onChange={() => setSelected(route)}
              />
              <span className="min-w-0 flex-1 text-[14px] text-ink">
                {upload && route === 'direct'
                  ? t('uploadLineDirect')
                  : upload && route === 'airtrove'
                    ? t('uploadLineAirtrove')
                    : t(`playbackLine_${route}`)}
                {current === route ? (
                  <small className="ml-2 text-[12px] text-ink-3">{t('playbackLineCurrent')}</small>
                ) : null}
              </span>
              <span className="shrink-0 text-right text-[13px] text-ink-2 tabular-nums">
                {testing.includes(route) ? (
                  <LoaderCircle className="size-4 motion-safe:animate-spin" aria-label={t('playbackLineTesting')} />
                ) : (
                  <LineResult upload={upload} result={results[route]} fastest={fastest === route} />
                )}
              </span>
            </label>
          ))}
        </fieldset>
        <p className="mt-4 text-[12px] text-ink-3 leading-normal">
          {!cannotDiscard && t(upload ? 'uploadLineTestNote' : 'playbackLineTestNote')}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-line border-t px-6 py-4">
        <button
          type="button"
          className={adminButtonClass}
          disabled={cannotDiscard || (upload && !node && !runningTest)}
          onClick={() => (runningTest ? running.current?.abort() : void testLines())}
        >
          {runningTest ? t('playbackLineStopTest') : t('playbackLineTest')}
        </button>
        <button
          type="button"
          className={adminButtonLightClass}
          disabled={!selected || selected === current || save.isPending}
          onClick={() => selected && save.mutate(selected)}
        >
          {t('playbackLineSwitch')}
        </button>
      </div>
    </>
  )
}

function LineResult({
  upload,
  result,
  fastest,
}: {
  upload: boolean
  result: Measurement | undefined
  fastest: boolean
}) {
  const { t } = useTranslation()
  if (!result) return null
  if (result.status !== 'timed')
    return (
      <span className="text-ink-3">
        {t(upload ? 'uploadLineFailed' : result.status === 'failed' ? 'playbackLineFailed' : 'playbackLineUntimeable')}
      </span>
    )
  return (
    <>
      {formatSpeed(result.bytesPerSecond)}
      {fastest ? <b className="ml-2 font-semibold text-ready">{t('playbackLineFastest')}</b> : null}
      {result.elapsedMs !== undefined ? (
        <small className="block text-ink-3">
          {result.colo ? `${result.colo} · ` : ''}
          {(result.elapsedMs / 1000).toFixed(2)} s
        </small>
      ) : null}
    </>
  )
}
