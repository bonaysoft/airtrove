import { SEARCH_PREVIEW_LIMIT, type SearchGroup, searchGroupsFor } from '@shared/global-search'
import { buildTmdbMediaKey } from '@shared/media-key'
import type { RequestKind } from '@shared/types/common'
import type {
  BookSearchItem,
  MediaSearchItem,
  MusicAlbumSearchItem,
  MusicArtistSearchItem,
  MusicSongSearchItem,
  PersonSearchItem,
} from '@shared/types/metadata'
import { Command as CommandPrimitive } from 'cmdk'
import { History, Search } from 'lucide-react'
import type { KeyboardEvent, ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { type NavigationItem, visibleNavigationGroups } from '@/app/app-shell/navigation'
import { getTmdbLanguage } from '@/app/i18n'
import { useAuth } from '@/app/providers/auth'
import { bookPath } from '@/features/books/book-format'
import { albumPath, artistPath, songPath } from '@/features/music/music-format'
import { requestFailureMessage } from '@/features/requests/request-status'
import { useGlobalSearch } from '@/shared/lib/hooks/use-global-search'
import { useCreateRequest } from '@/shared/lib/hooks/use-request-queries'
import { departmentLabel } from '@/shared/lib/people'
import { readRecentSearches, rememberRecentSearch } from '@/shared/lib/recent-searches'
import { cn } from '@/shared/lib/utils'
import { Command, CommandDialog, CommandGroup, CommandItem, CommandList, CommandShortcut } from '@/shared/ui/command'
import { Kbd } from '@/shared/ui/kbd'

type PaletteScope = 'all' | SearchGroup
const QUERY_DELAY_MS = 250

interface ResultRow {
  key: string
  title: string
  meta: string
  imageUrl: string | null
  shape: 'poster' | 'square' | 'round'
  held?: boolean
  item: PickedItem | null
  open: () => void
  get?: PickedItem
}

export interface PickedItem {
  mediaKey: string
  kind: RequestKind
  title: string
}

export interface SearchPalettePick {
  onPick: (item: PickedItem) => void
}

export function shortcutLabel() {
  return /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘K' : 'Ctrl K'
}

export function SearchPalette({
  open,
  onOpenChange,
  pick,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  pick?: SearchPalettePick | null
}) {
  const { t } = useTranslation()
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('searchPaletteTitle')}
      description={t('searchPaletteDescription')}
      className="top-[8vh] max-w-[calc(100%-1.5rem)] gap-0 rounded-[18px]! p-0 shadow-2xl sm:top-24 sm:max-w-[660px]"
    >
      {open ? <SearchPaletteContent onClose={() => onOpenChange(false)} pick={pick ?? null} /> : null}
    </CommandDialog>
  )
}

function SearchPaletteContent({ onClose, pick }: { onClose: () => void; pick: SearchPalettePick | null }) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { isAdmin } = useAuth()
  const inputRef = useRef<HTMLInputElement>(null)
  const [value, setValue] = useState('')
  const [selected, setSelected] = useState('')
  const [scope, setScope] = useState<PaletteScope>('all')
  const searchScope = pick ? 'pick' : 'all'
  const groups = searchGroupsFor(searchScope)
  const scopes: PaletteScope[] = ['all', ...groups]
  const [recent, setRecent] = useState(readRecentSearches)
  const create = useCreateRequest()
  const typed = value.trim()
  const query = useDelayedValue(typed, QUERY_DELAY_MS)
  const settled = query === typed
  const results = useGlobalSearch(settled ? query : '', getTmdbLanguage(i18n.language), searchScope, scope)
  const shownRows = <T,>(items: T[]) => (scope === 'all' ? items.slice(0, SEARCH_PREVIEW_LIMIT) : items)
  const pages = pick ? [] : visibleNavigationGroups(isAdmin).flatMap((group) => group.items)
  const actionLabel = pick ? t('requestPickerSelect') : t('searchHintOpen')

  function openAndRemember(open: () => void) {
    if (typed) setRecent(rememberRecentSearch(typed))
    onClose()
    open()
  }

  function chooseRow(row: ResultRow) {
    const picked = row.item
    openAndRemember(pick && picked ? () => pick.onPick(picked) : row.open)
  }

  function getRow(item: PickedItem) {
    openAndRemember(() =>
      create.mutate(
        { mediaKey: item.mediaKey },
        {
          onSuccess: () => toast.success(t('requestSubmitted', { title: item.title })),
          onError: (error) => toast.error(requestFailureMessage(error, t, i18n.language)),
        },
      ),
    )
  }

  function changeQuery(next: string) {
    setValue(next)
    setSelected('')
  }

  function changeScope(next: PaletteScope) {
    setScope(next)
    setSelected('')
    inputRef.current?.focus()
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Tab') return
    event.preventDefault()
    const step = event.shiftKey ? scopes.length - 1 : 1
    changeScope(scopes[(scopes.indexOf(scope) + step) % scopes.length])
  }

  const rows: Record<SearchGroup, ResultRow[]> = settled
    ? {
        media: shownRows(results.media.items).map((item) => mediaRow(item, t, navigate, item.held)),
        people: shownRows(results.people.items).map((item) => personRow(item, t, navigate)),
        music: shownRows(results.music.items).map((item) => musicRow(item, t, navigate)),
        artists: shownRows(results.artists.items).map((item) => artistRow(item, t, navigate)),
        songs: shownRows(results.songs.items).map((item) => songRow(item, navigate)),
        books: shownRows(results.books.items).map((item) => bookRow(item, t, navigate)),
      }
    : { media: [], people: [], music: [], artists: [], songs: [], books: [] }
  const count = (option: PaletteScope) => {
    if (option !== 'all') return results[option].count
    if (groups.every((group) => !results[group].pending)) {
      return groups.reduce((total, group) => total + (results[group].count ?? 0), 0)
    }
  }
  const matchedPages =
    typed && scope === 'all'
      ? pages.filter((page) => t(page.labelKey).toLocaleLowerCase().includes(typed.toLocaleLowerCase()))
      : []
  const visibleGroups = groups.filter((group) => scope === 'all' || scope === group)
  const failed = (group: SearchGroup) => settled && results[group].failed
  const pending = !settled || visibleGroups.some((group) => results[group].pending)
  const hasResults = matchedPages.length > 0 || visibleGroups.some((group) => rows[group].length > 0)
  const optionValues = typed
    ? [
        ...matchedPages.map(pageValue),
        ...visibleGroups.flatMap((group) => (failed(group) ? [] : rows[group].map((row) => row.key))),
      ]
    : [...recent.map(recentValue), ...pages.map(pageValue)]
  const activeValue = optionValues.includes(selected) ? selected : (optionValues[0] ?? '')
  const groupLabels: Record<SearchGroup, string> = {
    media: t('filmAndTv'),
    people: t('searchPeople'),
    music: t('music'),
    artists: t('musicViewArtists'),
    songs: t('musicViewSongs'),
    books: t('books'),
  }
  const scopeLabels: Record<PaletteScope, string> = { all: t('all'), ...groupLabels }

  return (
    <Command
      shouldFilter={false}
      loop
      value={activeValue}
      onValueChange={setSelected}
      onKeyDown={handleKeyDown}
      className="rounded-none! p-0"
    >
      <div className="flex h-[60px] items-center gap-3 border-b px-[18px] text-muted-foreground">
        <Search aria-hidden="true" className="size-4 shrink-0" />
        <CommandPrimitive.Input
          ref={inputRef}
          autoFocus
          value={value}
          onValueChange={changeQuery}
          placeholder={pick ? t('requestPickerPlaceholder') : t('searchPalettePlaceholder')}
          className="h-full min-w-0 flex-1 bg-transparent text-[17px] text-foreground outline-hidden placeholder:text-muted-foreground/80"
        />
        <Kbd className="hidden sm:inline-flex">esc</Kbd>
      </div>

      <fieldset className="x-scroller flex gap-1.5 overflow-x-auto border-b px-3.5 py-2.5">
        <legend className="sr-only">{t('searchScopes')}</legend>
        {scopes.map((option) => {
          const active = option === scope
          const total = settled ? count(option) : undefined
          return (
            <button
              key={option}
              type="button"
              aria-pressed={active}
              onClick={() => changeScope(option)}
              className={cn(
                'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-3 font-medium text-[13px] outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50',
                active ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:text-foreground',
              )}
            >
              {scopeLabels[option]}
              {typed && total !== undefined ? (
                <span className="text-[11.5px] tabular-nums opacity-70">{total}</span>
              ) : null}
            </button>
          )
        })}
      </fieldset>

      <CommandList className="max-h-[min(560px,62vh)] px-2 pt-1.5 pb-2">
        {typed ? (
          <>
            {matchedPages.length ? (
              <CommandGroup>
                <GroupHeading>{t('searchPages')}</GroupHeading>
                {matchedPages.map((page) => (
                  <PageItem
                    key={page.to}
                    page={page}
                    actionLabel={actionLabel}
                    onOpen={() => openAndRemember(() => navigate(page.to))}
                  />
                ))}
              </CommandGroup>
            ) : null}
            {visibleGroups.map((group) => {
              const items = rows[group]
              const total = results[group].count ?? 0
              if (!items.length && !failed(group)) return null
              return (
                <CommandGroup key={group}>
                  <GroupHeading
                    action={
                      scope === 'all' && total > SEARCH_PREVIEW_LIMIT ? (
                        <button
                          type="button"
                          onClick={() => changeScope(group)}
                          className="ml-auto rounded font-medium text-primary outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
                        >
                          {t('searchViewAll', { count: total })}
                        </button>
                      ) : null
                    }
                  >
                    {groupLabels[group]}
                  </GroupHeading>
                  {failed(group) ? (
                    <p className="px-2.5 py-2 text-muted-foreground text-sm">{t('searchGroupFailed')}</p>
                  ) : (
                    items.map((row) => (
                      <ResultItem
                        key={row.key}
                        row={row}
                        actionLabel={actionLabel}
                        onOpen={() => chooseRow(row)}
                        onGet={pick ? undefined : (item) => getRow(item)}
                      />
                    ))
                  )}
                </CommandGroup>
              )
            })}
            {!hasResults && !visibleGroups.some(failed) ? (
              <p className="px-2.5 py-9 text-center text-muted-foreground text-sm">
                {pending ? t('searchInProgress') : t('searchNoResults', { query: typed })}
              </p>
            ) : null}
          </>
        ) : (
          <>
            {recent.length ? (
              <CommandGroup>
                <GroupHeading>{t('recentSearches')}</GroupHeading>
                {recent.map((item) => (
                  <PaletteItem
                    key={item}
                    value={recentValue(item)}
                    onSelect={() => changeQuery(item)}
                    icon={<History />}
                    title={item}
                    actionLabel={actionLabel}
                  />
                ))}
              </CommandGroup>
            ) : null}
            {pages.length ? (
              <CommandGroup>
                <GroupHeading>{t('jumpTo')}</GroupHeading>
                {pages.map((page) => (
                  <PageItem
                    key={page.to}
                    page={page}
                    actionLabel={actionLabel}
                    onOpen={() => openAndRemember(() => navigate(page.to))}
                  />
                ))}
              </CommandGroup>
            ) : null}
          </>
        )}
      </CommandList>

      <div className="hidden items-center gap-4 border-t bg-muted/40 px-4 py-2.5 text-muted-foreground text-xs sm:flex">
        <span className="flex items-center gap-1">
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd>
          {t('searchHintSelect')}
        </span>
        <span className="flex items-center gap-1">
          <Kbd>↵</Kbd>
          {actionLabel}
        </span>
        <span className="flex items-center gap-1">
          <Kbd>tab</Kbd>
          {t('searchHintScope')}
        </span>
        <span className="ml-auto flex items-center gap-1">
          <Kbd>{shortcutLabel()}</Kbd>
          {t('searchHintAnywhere')}
        </span>
      </div>
    </Command>
  )
}

function GroupHeading({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex items-center px-2.5 pt-3 pb-1.5 font-semibold text-muted-foreground text-xs">
      {children}
      {action}
    </div>
  )
}

function PageItem({ page, actionLabel, onOpen }: { page: NavigationItem; actionLabel: string; onOpen: () => void }) {
  const { t } = useTranslation()
  const Icon = page.icon
  return (
    <PaletteItem
      value={pageValue(page)}
      onSelect={onOpen}
      icon={<Icon />}
      title={t(page.labelKey)}
      actionLabel={actionLabel}
    />
  )
}

function ResultItem({
  row,
  actionLabel,
  onOpen,
  onGet,
}: {
  row: ResultRow
  actionLabel: string
  onOpen: () => void
  onGet?: (item: PickedItem) => void
}) {
  const { t } = useTranslation()
  return (
    <PaletteItem
      value={row.key}
      actionLabel={actionLabel}
      onSelect={onOpen}
      icon={
        <span
          aria-hidden="true"
          className={cn(
            'shrink-0 overflow-hidden bg-ground-raise ring-1 ring-ink/5',
            row.shape === 'poster' && 'h-[60px] w-10 rounded-md',
            row.shape === 'square' && 'size-10 rounded-md',
            row.shape === 'round' && 'size-11 rounded-full',
          )}
        >
          {row.imageUrl ? (
            <img src={row.imageUrl} alt="" referrerPolicy="no-referrer" className="size-full object-cover" />
          ) : null}
        </span>
      }
      title={row.title}
      meta={row.meta}
      state={
        row.get && onGet ? (
          <button
            type="button"
            aria-label={t('musicGetSong', { title: row.get.title })}
            onClick={(event) => {
              event.stopPropagation()
              if (row.get) onGet(row.get)
            }}
            className="shrink-0 rounded-full border border-line px-2.5 py-0.5 font-semibold text-[12px] text-ink-2 hover:bg-glass hover:text-ink"
          >
            {t('titleGet')}
          </button>
        ) : row.held === undefined ? undefined : (
          <span className="inline-flex shrink-0 items-center gap-1.5 font-semibold text-[12px] text-ink-2">
            <i aria-hidden="true" className={cn('size-1.5 rounded-full', row.held ? 'bg-ready' : 'bg-ink-3')} />
            {row.held ? t('searchInLibrary') : t('searchNotInLibrary')}
          </span>
        )
      }
    />
  )
}

function PaletteItem({
  value,
  onSelect,
  icon,
  title,
  meta,
  state,
  actionLabel,
}: {
  value: string
  onSelect: () => void
  icon: ReactNode
  title: string
  meta?: string
  state?: ReactNode
  actionLabel: string
}) {
  return (
    <CommandItem value={value} onSelect={onSelect} className="gap-3.5 rounded-[10px]! px-3 py-2">
      {meta === undefined ? (
        <span className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-muted text-muted-foreground">
          {icon}
        </span>
      ) : (
        icon
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate font-semibold text-[15px]">{title}</span>
        {meta ? <span className="mt-0.5 block truncate text-[13px] text-ink-3">{meta}</span> : null}
      </span>
      {state ?? (
        <CommandShortcut className="tracking-normal opacity-0 group-data-selected/command-item:opacity-100">
          ↵ {actionLabel}
        </CommandShortcut>
      )}
    </CommandItem>
  )
}

type Translate = (key: string) => string
type Navigate = ReturnType<typeof useNavigate>

function mediaRow(item: MediaSearchItem, t: Translate, navigate: Navigate, held?: boolean): ResultRow {
  const path = item.kind === 'movie' ? `/movies/${item.id}` : `/series/${item.id}`
  const mediaKey = buildTmdbMediaKey(item.kind, item.id)
  return {
    key: `media:${item.kind}:${item.id}`,
    title: item.title,
    meta: joinMeta(t(item.kind === 'movie' ? 'movie' : 'tv'), item.releaseYear),
    imageUrl: item.posterUrl,
    shape: 'poster',
    held,
    item: { mediaKey, kind: item.kind, title: item.title },
    open: () => navigate(path, { state: { media: item } }),
  }
}

function personRow(item: PersonSearchItem, t: Translate, navigate: Navigate): ResultRow {
  return {
    key: `people:${item.id}`,
    title: item.name,
    meta: joinMeta(departmentLabel(item.knownForDepartment, t), item.knownFor.slice(0, 2).join(' / ')),
    imageUrl: item.portraitUrl,
    shape: 'round',
    item: null,
    open: () => navigate(`/people/${item.id}`),
  }
}

function musicRow(item: MusicAlbumSearchItem, t: Translate, navigate: Navigate): ResultRow {
  return {
    key: `music:${item.mediaKey}`,
    title: item.title,
    meta: joinMeta(t('music'), item.artist, item.releaseYear),
    imageUrl: item.coverArt.frontThumbnailUrl ?? item.coverArt.frontUrl,
    shape: 'square',
    item: { mediaKey: item.mediaKey, kind: 'music', title: item.title },
    open: () => navigate(albumPath(item.mediaKey)),
  }
}

function artistRow(item: MusicArtistSearchItem, t: Translate, navigate: Navigate): ResultRow {
  return {
    key: `artists:${item.mediaKey}`,
    title: item.name,
    meta: joinMeta(t('musicArtist'), item.disambiguation ?? item.type, item.country),
    imageUrl: item.photoUrl,
    shape: 'round',
    item: null,
    open: () => navigate(artistPath(item.mediaKey)),
  }
}

function songRow(item: MusicSongSearchItem, navigate: Navigate): ResultRow {
  const picked: PickedItem = { mediaKey: item.mediaKey, kind: 'music', title: item.title }
  return {
    key: `songs:${item.mediaKey}`,
    title: item.title,
    meta: joinMeta(item.artists.join(', '), item.album?.title),
    imageUrl: item.coverUrl,
    shape: 'square',
    item: picked,
    get: picked,
    open: () => navigate(songPath(item.mediaKey) ?? '/music'),
  }
}

function bookRow(item: BookSearchItem, t: Translate, navigate: Navigate): ResultRow {
  return {
    key: `books:${item.mediaKey}`,
    title: item.title,
    meta: joinMeta(t('books'), item.authors[0], item.firstPublishYear ? String(item.firstPublishYear) : null),
    imageUrl: item.coverUrl,
    shape: 'poster',
    item: { mediaKey: item.mediaKey, kind: 'book', title: item.title },
    open: () => navigate(bookPath(item.mediaKey)),
  }
}

function pageValue(page: NavigationItem) {
  return `page:${page.to}`
}

function recentValue(query: string) {
  return `recent:${query}`
}

function joinMeta(...parts: Array<string | null | undefined>) {
  return parts.filter(Boolean).join(' · ')
}

function useDelayedValue(value: string, delayMs: number) {
  const [delayed, setDelayed] = useState(value)
  useEffect(() => {
    if (!value) {
      setDelayed('')
      return
    }
    const timer = window.setTimeout(() => setDelayed(value), delayMs)
    return () => window.clearTimeout(timer)
  }, [value, delayMs])
  return delayed
}
