import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download, LoaderCircle, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { formatClock } from '@/components/music/music-format'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { downloadIndexTrack, type MusicIndexTrack, requestIndexTrack, searchMusicIndex } from '@/lib/api'
import { openLocalDownload } from '@/lib/local-download'
import { queryKeys } from '@/lib/query-keys'

export function SongSearch() {
  const { t } = useTranslation()
  const [params, setParams] = useSearchParams()
  const q = params.get('q')?.trim() ?? ''
  const results = useQuery({
    queryKey: ['music-index-tracks', q],
    queryFn: () => searchMusicIndex(q),
    enabled: Boolean(q),
    retry: false,
  })
  return (
    <div className="mt-3">
      <form
        aria-label={t('musicIndexSearch')}
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          const value = String(new FormData(event.currentTarget).get('q') ?? '').trim()
          if (value && value === q) void results.refetch()
          else
            setParams((current) => {
              if (value) current.set('q', value)
              else current.delete('q')
              return current
            })
        }}
      >
        <Input
          key={q}
          name="q"
          type="search"
          maxLength={160}
          defaultValue={q}
          aria-label={t('musicIndexSearch')}
          placeholder={t('musicIndexSearch')}
        />
        <Button type="submit" disabled={results.isFetching}>
          {results.isFetching ? <LoaderCircle className="animate-spin" /> : <Search />}
          {t('searchPaletteTitle')}
        </Button>
      </form>
      {results.isError ? (
        <p role="alert" className="mt-3 text-danger text-sm">
          {results.error.message}
        </p>
      ) : null}
      {results.data?.items.length === 0 && (
        <p role="status" className="mt-3 text-sm text-ink-3">
          {t('musicIndexNoResults')}
        </p>
      )}
      <ul className="divide-y divide-border">
        {results.data?.items.map((track) => (
          <Song key={`${q}:${track.source}:${track.id}`} q={q} track={track} />
        ))}
      </ul>
    </div>
  )
}

function Song({ q, track }: { q: string; track: MusicIndexTrack }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const local = useMutation({
    mutationFn: () => downloadIndexTrack(q, track),
    onSuccess: ({ href }) => openLocalDownload(href),
  })
  const request = useMutation({
    mutationFn: () => requestIndexTrack(q, track),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.requests.root }),
  })
  return (
    <li className="py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{track.title}</p>
          <p className="truncate text-xs text-ink-3">
            {[track.artists.join(', '), track.album, track.durationMs && formatClock(track.durationMs / 1000)]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={request.isPending || request.isSuccess}
            onClick={() => request.mutate()}
          >
            {request.isPending && <LoaderCircle className="animate-spin" />}
            {t(request.isSuccess ? 'getSeriesRequested' : 'musicIndexRequest')}
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={local.isPending} onClick={() => local.mutate()}>
            {local.isPending ? <LoaderCircle className="animate-spin" /> : <Download />}
            {t('downloadToLocal')}
          </Button>
        </div>
      </div>
      {local.error && (
        <p role="alert" className="text-danger text-sm">
          {local.error.message}
        </p>
      )}
      {request.error && (
        <p role="alert" className="text-danger text-sm">
          {request.error.message}
        </p>
      )}
    </li>
  )
}
