import { buildTmdbMediaKey } from '@shared/media-key'
import type { LibraryResourceInput } from '@shared/types/library'
import type { MediaSearchItem } from '@shared/types/metadata'
import { Bookmark, BookmarkCheck, CircleCheck, CircleCheckBig, X } from 'lucide-react'
import type { ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { type MediaStatus, useLibrary } from '@/app/providers/library'
import { cn } from '@/shared/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'

export function mediaResource(media: Pick<MediaSearchItem, 'id' | 'kind'>): LibraryResourceInput {
  return { mediaKey: buildTmdbMediaKey(media.kind, media.id), kind: media.kind }
}

const MARK_COPY = {
  watch: { saved: 'saveMarkWant', watched: 'saveMarkWatched' },
  read: { saved: 'saveMarkWantRead', watched: 'saveMarkRead' },
} as const

function markCopy(kind: LibraryResourceInput['kind']) {
  return kind === 'book' ? MARK_COPY.read : MARK_COPY.watch
}

export function saveMarkLabel(
  status: MediaStatus,
  t: (key: string) => string,
  kind: LibraryResourceInput['kind'] = 'movie',
): string {
  if (kind === 'music') return status === 'none' ? t('musicLikeAlbum') : t('musicUnlikeAlbum')
  if (status === 'none') return t('saveMarkNone')
  return t(markCopy(kind)[status])
}

export function SaveMarkIcon({ status, className }: { status: MediaStatus; className?: string }) {
  if (status === 'watched') return <CircleCheckBig className={className} strokeWidth={1.8} aria-hidden="true" />
  if (status === 'saved') return <BookmarkCheck className={className} strokeWidth={1.8} aria-hidden="true" />
  return <Bookmark className={className} strokeWidth={1.8} aria-hidden="true" />
}

export function SaveMarkMenu({
  item,
  trigger,
  align = 'start',
}: {
  item: LibraryResourceInput
  trigger: (status: MediaStatus) => ReactElement
  align?: 'start' | 'end'
}) {
  const { t } = useTranslation()
  const { getResourceStatus, setResourceStatus } = useLibrary()
  const status = getResourceStatus(item)
  const copy = markCopy(item.kind)

  async function choose(next: MediaStatus) {
    try {
      await setResourceStatus(item, next)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('mediaStatusToggleFailed'))
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={trigger(status)} />
      <DropdownMenuContent align={align} sideOffset={8} className="w-48 rounded-xl p-1.5">
        <DropdownMenuRadioGroup value={status} onValueChange={(value) => void choose(value as MediaStatus)}>
          <DropdownMenuRadioItem closeOnClick value="saved" className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]">
            <Bookmark strokeWidth={1.8} />
            {t(copy.saved)}
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem closeOnClick value="watched" className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]">
            <CircleCheck strokeWidth={1.8} />
            {t(copy.watched)}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        {status !== 'none' ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => void choose('none')}
              className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px] text-ink-3"
            >
              <X strokeWidth={1.8} />
              {t('saveMarkRemove')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function CardSaveMark({ item }: { item: LibraryResourceInput }) {
  const { t } = useTranslation()
  const { getResourceStatus, setResourceStatus } = useLibrary()
  const button = (status: MediaStatus, onClick?: () => void) => (
    <button
      type="button"
      data-theme="dark"
      aria-label={saveMarkLabel(status, t, item.kind)}
      aria-pressed={onClick ? status !== 'none' : undefined}
      onClick={onClick}
      className={cn(
        'absolute top-1.5 right-1.5 grid size-9 place-items-center text-ink drop-shadow-[0_1px_4px_color-mix(in_srgb,var(--shadow)_70%,transparent)] transition-opacity focus-visible:opacity-100',
        status === 'none' && 'opacity-0 group-hover/card:opacity-100',
      )}
    >
      <SaveMarkIcon status={status} className={cn('size-5', status !== 'none' && 'fill-ink/25')} />
    </button>
  )
  if (item.kind !== 'music') return <SaveMarkMenu item={item} align="end" trigger={(status) => button(status)} />
  const status = getResourceStatus(item)
  return button(
    status,
    () =>
      void setResourceStatus(item, status === 'none' ? 'saved' : 'none').catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : t('mediaStatusToggleFailed')),
      ),
  )
}
