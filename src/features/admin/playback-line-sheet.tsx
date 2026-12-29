import { type PlaybackRoute, playbackRoutesOf, type StorageSummary } from '@shared/types/storage'
import { useMutation } from '@tanstack/react-query'
import { LoaderCircle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { adminButtonClass, adminButtonLightClass } from '@/features/admin/admin-ui'
import { type LineSpeed, timeLine } from '@/features/admin/playback-speed'
import { StorageLogo } from '@/features/admin/storage-state'
import { getStorage, updateStorage } from '@/shared/api'
import { formatSpeed } from '@/shared/lib/format-size'
import { cn } from '@/shared/lib/utils'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/shared/ui/sheet'

const LINES_AT_ONCE = 5

type Results = Partial<Record<PlaybackRoute, LineSpeed>>

function fastestOf(results: Results): string | undefined {
  let fastest: { route: string; speed: number } | undefined
  for (const [route, result] of Object.entries(results)) {
    if (result.status === 'timed' && result.bytesPerSecond > (fastest?.speed ?? 0))
      fastest = { route, speed: result.bytesPerSecond }
  }
  return fastest?.route
}

export function PlaybackLineSheet({
  storage,
  open,
  onOpenChange,
  onUpdated,
}: {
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
        {storage ? <PlaybackLines storage={storage} onOpenChange={onOpenChange} onUpdated={onUpdated} /> : null}
      </SheetContent>
    </Sheet>
  )
}

function PlaybackLines({
  storage,
  onOpenChange,
  onUpdated,
}: {
  storage: StorageSummary
  onOpenChange: (open: boolean) => void
  onUpdated: (storage: StorageSummary) => void
}) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState(storage.playbackRoute)
  const [results, setResults] = useState<Results>({})
  const [testing, setTesting] = useState<readonly PlaybackRoute[]>([])
  const [runningTest, setRunningTest] = useState(false)
  const running = useRef<AbortController | null>(null)
  const routes = playbackRoutesOf(storage.kind).filter((route) => route !== 'direct' || !storage.cookieCloud)
  const fastest = runningTest ? undefined : fastestOf(results)

  useEffect(() => () => running.current?.abort(), [])

  async function testLines() {
    const run = new AbortController()
    running.current = run
    setResults({})
    setRunningTest(true)
    try {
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
    mutationFn: async (playbackRoute: PlaybackRoute) => {
      const { etag } = await getStorage(storage.id)
      return (await updateStorage(storage.id, etag ?? '', { playbackRoute })).item
    },
    onSuccess: (item) => {
      onUpdated(item)
      onOpenChange(false)
      toast.success(t('playbackLineSwitched'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('playbackLineSwitchFailed')),
  })

  return (
    <>
      <SheetHeader className="shrink-0 border-line border-b px-6 pt-5 pb-4">
        <div className="flex items-center gap-3.5 pr-9">
          <StorageLogo kind={storage.kind} />
          <div className="min-w-0">
            <SheetTitle className="font-semibold text-[18px] text-ink tracking-[-0.02em]">
              {t('playbackLine')}
            </SheetTitle>
            <SheetDescription className="mt-0.5 truncate text-[13px] text-ink-3">{storage.name}</SheetDescription>
          </div>
        </div>
      </SheetHeader>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <fieldset className="grid gap-1.5" disabled={save.isPending}>
          <legend className="sr-only">{t('playbackLine')}</legend>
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
                name="playback-line"
                className="size-4 shrink-0 accent-ink"
                checked={selected === route}
                onChange={() => setSelected(route)}
              />
              <span className="min-w-0 flex-1 text-[14px] text-ink">
                {t(`playbackLine_${route}`)}
                {storage.playbackRoute === route ? (
                  <small className="ml-2 text-[12px] text-ink-3">{t('playbackLineCurrent')}</small>
                ) : null}
              </span>
              <span className="shrink-0 text-right text-[13px] text-ink-2 tabular-nums">
                {testing.includes(route) ? (
                  <LoaderCircle className="size-4 motion-safe:animate-spin" aria-label={t('playbackLineTesting')} />
                ) : (
                  <LineResult result={results[route]} fastest={fastest === route} />
                )}
              </span>
            </label>
          ))}
        </fieldset>
        <p className="mt-4 text-[12px] text-ink-3 leading-normal">{t('playbackLineTestNote')}</p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-line border-t px-6 py-4">
        <button
          type="button"
          className={adminButtonClass}
          onClick={() => (runningTest ? running.current?.abort() : void testLines())}
        >
          {runningTest ? t('playbackLineStopTest') : t('playbackLineTest')}
        </button>
        <button
          type="button"
          className={adminButtonLightClass}
          disabled={!selected || selected === storage.playbackRoute || save.isPending}
          onClick={() => selected && save.mutate(selected)}
        >
          {t('playbackLineSwitch')}
        </button>
      </div>
    </>
  )
}

function LineResult({ result, fastest }: { result: LineSpeed | undefined; fastest: boolean }) {
  const { t } = useTranslation()
  if (!result) return null
  if (result.status !== 'timed')
    return (
      <span className="text-ink-3">
        {t(result.status === 'failed' ? 'playbackLineFailed' : 'playbackLineUntimeable')}
      </span>
    )
  return (
    <>
      {formatSpeed(result.bytesPerSecond)}
      {fastest ? <b className="ml-2 font-semibold text-ready">{t('playbackLineFastest')}</b> : null}
    </>
  )
}
