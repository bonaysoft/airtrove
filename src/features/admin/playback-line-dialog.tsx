import { type PlaybackRoute, playbackRoutesOf, type StorageSummary } from '@shared/types/storage'
import { useMutation } from '@tanstack/react-query'
import { LoaderCircle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { adminButtonClass, adminButtonLightClass } from '@/features/admin/admin-ui'
import { type LineSpeed, timeLine } from '@/features/admin/playback-speed'
import { getStorage, updateStorage } from '@/shared/api'
import { formatSpeed } from '@/shared/lib/format-size'
import { cn } from '@/shared/lib/utils'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/shared/ui/dialog'

type Results = Partial<Record<PlaybackRoute, LineSpeed>>

function fastestOf(results: Results): string | undefined {
  let fastest: { route: string; speed: number } | undefined
  for (const [route, result] of Object.entries(results)) {
    if (result.status === 'timed' && result.bytesPerSecond > (fastest?.speed ?? 0))
      fastest = { route, speed: result.bytesPerSecond }
  }
  return fastest?.route
}

export function PlaybackLineDialog({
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
  const [testing, setTesting] = useState<PlaybackRoute | null>(null)
  const running = useRef<AbortController | null>(null)
  const routes = playbackRoutesOf(storage.kind)
  const fastest = testing ? undefined : fastestOf(results)

  useEffect(() => () => running.current?.abort(), [])

  async function testLines() {
    const run = new AbortController()
    running.current = run
    setResults({})
    try {
      for (const route of routes) {
        setTesting(route)
        const speed = await timeLine(storage.id, route, run.signal)
        setResults((current) => ({ ...current, [route]: speed }))
      }
    } catch (error) {
      if (!run.signal.aborted) throw error
    } finally {
      setTesting(null)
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
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('playbackLineTitle', { name: storage.name })}</DialogTitle>
          <DialogDescription>{t('playbackLineDescription')}</DialogDescription>
        </DialogHeader>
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
                {testing === route ? (
                  <LoaderCircle className="size-4 motion-safe:animate-spin" aria-label={t('playbackLineTesting')} />
                ) : (
                  <LineResult result={results[route]} fastest={fastest === route} />
                )}
              </span>
            </label>
          ))}
        </fieldset>
        <p className="text-[12px] text-ink-3 leading-normal">{t('playbackLineTestNote')}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button
            type="button"
            className={adminButtonClass}
            onClick={() => (testing ? running.current?.abort() : void testLines())}
          >
            {testing ? t('playbackLineStopTest') : t('playbackLineTest')}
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
      </DialogContent>
    </Dialog>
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
