import { buildTmdbMediaKey } from '@shared/media-key'
import type { MediaSearchItem } from '@shared/types/metadata'
import type { FilmMatchRef } from '@shared/types/subscriptions'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, LoaderCircle } from 'lucide-react'
import type { FormEvent } from 'react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { getTmdbLanguage } from '@/app/i18n'
import { correctFilmMatch } from '@/shared/api'
import { useMediaSearch } from '@/shared/lib/hooks/use-media-queries'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import { Skeleton } from '@/shared/ui/skeleton'

export function FilmMatchDialog({
  kind,
  currentId,
  filmMatches,
  open,
  onOpenChange,
}: {
  kind: 'movie' | 'tv'
  currentId: number
  filmMatches: FilmMatchRef[]
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [selectedKey, setSelectedKey] = useState(refKey(filmMatches[0]))
  const [query, setQuery] = useState('')
  const [searched, setSearched] = useState<string | null>(null)
  const [chosen, setChosen] = useState<MediaSearchItem | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const search = useMediaSearch(searched ?? '', getTmdbLanguage(i18n.language), { enabled: searched !== null })
  const oldMediaKey = buildTmdbMediaKey(kind, currentId)

  useEffect(() => {
    if (!open) return
    setSelectedKey(refKey(filmMatches[0]))
    setQuery('')
    setSearched(null)
    setChosen(null)
    setFailure(null)
  }, [open, filmMatches])

  const selected = filmMatches.find((item) => refKey(item) === selectedKey) ?? filmMatches[0] ?? null
  const choices = useMemo(
    () =>
      (search.data ?? []).filter(
        (media) => (media.kind === 'movie' || media.kind === 'tv') && !(media.kind === kind && media.id === currentId),
      ),
    [search.data, kind, currentId],
  )
  const invalidate = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.availability.root }),
      queryClient.invalidateQueries({ queryKey: queryKeys.library.root }),
      queryClient.invalidateQueries({ queryKey: queryKeys.connectors.root }),
      queryClient.invalidateQueries({ queryKey: queryKeys.importLists }),
    ])
  const save = useMutation({
    mutationFn: (input: { mediaKey: string | null }) => {
      if (!selected) throw new Error(t('matchFailed'))
      return correctFilmMatch(selected.source, selected.sourceId, input.mediaKey)
    },
    onMutate: () => setFailure(null),
    onError: (error) => setFailure(error instanceof Error && error.message ? error.message : t('matchFailed')),
  })
  const busy = save.isPending

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const value = query.trim()
    setChosen(null)
    setSearched(value ? value : null)
  }

  function chooseTitle() {
    if (!chosen) return
    const mediaKey = buildTmdbMediaKey(chosen.kind, chosen.id)
    save.mutate(
      { mediaKey },
      {
        onSuccess: async () => {
          toast.success(t('filmMatchChanged', { title: chosen.title }))
          await invalidate()
          onOpenChange(false)
          navigate(chosen.kind === 'movie' ? `/movies/${chosen.id}` : `/series/${chosen.id}`, { replace: true })
        },
      },
    )
  }

  function chooseNone() {
    if (!selected) return
    const ref = selected
    save.mutate(
      { mediaKey: null },
      {
        onSuccess: async () => {
          toast(t('filmMatchCleared'), {
            action: {
              label: t('filmMatchUndo'),
              onClick: () => {
                void correctFilmMatch(ref.source, ref.sourceId, oldMediaKey)
                  .then(async () => {
                    await invalidate()
                    toast.success(t('filmMatchUndone'))
                  })
                  .catch((error: unknown) =>
                    toast.error(error instanceof Error && error.message ? error.message : t('matchFailed')),
                  )
              },
            },
          })
          await invalidate()
          onOpenChange(false)
        },
      },
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-3 overflow-hidden sm:max-w-xl">
        <DialogHeader className="shrink-0">
          <DialogTitle>{t(kind === 'tv' ? 'filmMatchWrongSeries' : 'filmMatchWrongMovie')}</DialogTitle>
          <DialogDescription>{t('filmMatchDescription')}</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-3">
          <ul className="grid max-h-[16vh] shrink-0 gap-2 overflow-y-auto">
            {filmMatches.map((item) => (
              <li key={refKey(item)} className="flex flex-wrap items-center gap-2 text-[14px]">
                {filmMatches.length > 1 ? (
                  <input
                    type="radio"
                    name="film-match-entry"
                    aria-label={entryLabel(item, t)}
                    checked={refKey(item) === refKey(selected)}
                    onChange={() => setSelectedKey(refKey(item))}
                    className="size-4 accent-brand"
                  />
                ) : null}
                <a
                  href={entryUrl(item)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 underline"
                >
                  {entryLabel(item, t)}
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                </a>
              </li>
            ))}
          </ul>
          <form onSubmit={submitSearch} className="flex shrink-0 items-center gap-2">
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('matchSearchPlaceholder')}
              aria-label={t('matchSearchPlaceholder')}
              enterKeyHint="search"
              className="h-9 min-w-0 flex-1 rounded-[9px] border border-line bg-ground/50 px-3 font-medium text-base mouse:text-[14px] text-ink outline-none placeholder:text-ink-3 focus-visible:border-ink/35"
            />
          </form>
          <div className="min-h-0 max-h-[38vh] overflow-y-auto">
            {searched !== null && search.error ? (
              <p role="alert" className="py-8 text-center text-danger text-[14px]">
                {search.error instanceof Error && search.error.message ? search.error.message : t('matchSearchFailed')}
              </p>
            ) : search.isLoading ? (
              <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
                {[0, 1, 2, 3].map((index) => (
                  <Skeleton key={index} className="aspect-[2/3] rounded-xl" />
                ))}
              </div>
            ) : searched !== null && choices.length === 0 ? (
              <p className="py-8 text-center text-[14px] text-ink-3">{t('matchNoResults')}</p>
            ) : choices.length > 0 ? (
              <ul className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
                {choices.map((media) => {
                  const on = chosen?.id === media.id && chosen.kind === media.kind
                  return (
                    <li key={`${media.kind}:${media.id}`}>
                      <button
                        type="button"
                        aria-pressed={on}
                        onClick={() => setChosen(media)}
                        className={cn(
                          'block w-full rounded-xl border border-line p-2.5 text-left hover:border-ink/30',
                          on && 'border-brand bg-brand/6 hover:border-brand',
                        )}
                      >
                        <span className="block aspect-[2/3] overflow-hidden rounded-[7px] bg-glass">
                          {media.posterUrl ? (
                            <img src={media.posterUrl} alt="" className="size-full object-cover" />
                          ) : null}
                        </span>
                        <b className="mt-2 block truncate font-semibold text-[14px] text-ink">{media.title}</b>
                        <small className="mt-0.5 block text-[12px] text-ink-3">
                          {t(`matchKind_${media.kind === 'tv' ? 'tv' : 'movie'}`)}
                          {media.releaseYear ? ` · ${media.releaseYear}` : ''}
                        </small>
                      </button>
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </div>
        </div>
        <DialogFooter className="grid grid-cols-2 gap-2 sm:flex sm:items-center sm:justify-between">
          <Button
            type="button"
            variant="secondary"
            className="order-2 w-full sm:order-none sm:w-auto"
            disabled={busy || !selected}
            onClick={chooseNone}
          >
            {t('filmMatchNone')}
          </Button>
          {failure ? (
            <p
              role="alert"
              className="order-1 col-span-2 w-full text-danger text-[13px] sm:order-none sm:col-auto sm:ml-auto sm:w-auto sm:text-right"
            >
              {failure}
            </p>
          ) : null}
          <Button
            type="button"
            className="order-3 w-full sm:order-none sm:w-auto"
            disabled={busy || !chosen}
            onClick={chooseTitle}
          >
            {busy ? <LoaderCircle className="animate-spin" /> : null}
            {t('filmMatchUse')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function refKey(ref: FilmMatchRef | undefined): string {
  return ref ? `${ref.source}:${ref.sourceId}` : ''
}

function entryUrl(ref: FilmMatchRef): string {
  return ref.source === 'douban'
    ? `https://movie.douban.com/subject/${encodeURIComponent(ref.sourceId)}/`
    : `https://letterboxd.com/film/${encodeURIComponent(ref.sourceId)}/`
}

function entryLabel(ref: FilmMatchRef, t: (key: string, options?: Record<string, unknown>) => string): string {
  return t(ref.source === 'douban' ? 'filmMatchDoubanEntry' : 'filmMatchLetterboxdEntry', { id: ref.sourceId })
}
