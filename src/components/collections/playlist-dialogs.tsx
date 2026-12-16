import type { PlaylistSummary, PlaylistTitle } from '@shared/types/shelf'
import { ListPlus, LoaderCircle, Plus } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { LoadMore } from '@/components/load-more'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { useAddToPlaylist, useCreatePlaylist, usePlaylists } from '@/hooks/use-collection-queries'
import { cn } from '@/lib/utils'

export function NewPlaylistDialog({
  open,
  onOpenChange,
  titles,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  titles?: PlaylistTitle[]
  onCreated?: (playlist: PlaylistSummary) => void
}) {
  const { t } = useTranslation()
  const create = useCreatePlaylist()
  const [name, setName] = useState('')

  function submit(event: FormEvent) {
    event.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) return
    create.mutate(
      { name: trimmed, titles },
      {
        onSuccess: (playlist) => {
          toast.success(t('playlistCreated', { name: playlist.name }))
          setName('')
          onOpenChange(false)
          onCreated?.(playlist)
        },
        onError: (error) => toast.error(error.message),
      },
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="grid gap-5">
          <DialogHeader>
            <DialogTitle>{t('playlistsNew')}</DialogTitle>
            <DialogDescription>{t('playlistsSharedNote')}</DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor="playlist-name">{t('playlistNameLabel')}</FieldLabel>
            <Input
              id="playlist-name"
              value={name}
              maxLength={120}
              autoFocus
              placeholder={t('playlistNamePlaceholder')}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={!name.trim() || create.isPending}>
              {create.isPending ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : null}
              {t('playlistCreate')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function AddToPlaylistDialog({
  open,
  onOpenChange,
  title,
  name,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: PlaylistTitle
  name: string
}) {
  const { t } = useTranslation()
  const playlists = usePlaylists()
  const add = useAddToPlaylist()
  const [creating, setCreating] = useState(false)
  const items = playlists.data?.items ?? []

  function addTo(playlist: PlaylistSummary) {
    add.mutate(
      { id: playlist.id, titles: [title] },
      {
        onSuccess: () => {
          toast.success(t('playlistAdded', { name: playlist.name }))
          onOpenChange(false)
        },
        onError: (error) => toast.error(error.message),
      },
    )
  }

  return (
    <>
      <Dialog open={open && !creating} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('playlistAddTitle')}</DialogTitle>
            <DialogDescription>{t('playlistAddDescription', { title: name })}</DialogDescription>
          </DialogHeader>
          {playlists.isPending ? (
            <LoaderCircle className="mx-auto size-5 animate-spin text-ink-3" aria-hidden="true" />
          ) : items.length === 0 ? (
            <p className="text-[14px] text-ink-2">{t('playlistAddNone')}</p>
          ) : (
            <ul className="-mx-2 grid max-h-[50vh] gap-0.5 overflow-y-auto">
              {items.map((playlist) => (
                <li key={playlist.id}>
                  <button
                    type="button"
                    disabled={add.isPending}
                    onClick={() => addTo(playlist)}
                    className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors hover:bg-glass disabled:opacity-60"
                  >
                    <PlaylistThumb covers={playlist.covers} className="w-16" />
                    <span className="min-w-0 flex-1">
                      <b className="block truncate font-semibold text-[14px] text-ink">{playlist.name}</b>
                      <span className="block text-[13px] text-ink-3">
                        <PlaylistCountLine playlist={playlist} />
                      </span>
                    </span>
                    <ListPlus className="size-4 text-ink-3" aria-hidden="true" />
                  </button>
                </li>
              ))}
              <li>
                <LoadMore list={playlists} className="mt-1" />
              </li>
            </ul>
          )}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setCreating(true)}>
              <Plus data-icon="inline-start" />
              {t('playlistsNew')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <NewPlaylistDialog
        open={open && creating}
        titles={[title]}
        onOpenChange={(next) => {
          setCreating(false)
          if (!next) onOpenChange(false)
        }}
      />
    </>
  )
}

export function PlaylistCountLine({ playlist }: { playlist: Pick<PlaylistSummary, 'videoCount' | 'audioCount'> }) {
  const { t } = useTranslation()
  const parts = [
    playlist.audioCount > 0 ? t('playlistAudioCount', { count: playlist.audioCount }) : null,
    playlist.videoCount > 0 ? t('playlistVideoCount', { count: playlist.videoCount }) : null,
  ].filter(Boolean)
  return <>{parts.length > 0 ? parts.join(' · ') : t('playlistEmptyCount')}</>
}

export function PlaylistThumb({ covers, className }: { covers: string[]; className?: string }) {
  const cells = covers.length <= 1 ? covers : Array.from({ length: 4 }, (_, index) => covers[index % covers.length])
  return (
    <span
      data-theme="dark"
      className={cn(
        'grid aspect-square shrink-0 grid-cols-2 grid-rows-2 overflow-hidden rounded-md bg-ground-raise',
        className,
      )}
    >
      {cells.map((url, index) => (
        <img
          // biome-ignore lint/suspicious/noArrayIndexKey: the same backdrop can repeat
          key={index}
          src={url}
          alt=""
          loading="lazy"
          className={cn('size-full object-cover', covers.length === 1 && 'col-span-2 row-span-2')}
        />
      ))}
    </span>
  )
}
