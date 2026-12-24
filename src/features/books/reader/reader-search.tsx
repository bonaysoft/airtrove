import { Search } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Sheet, SheetContent, SheetTitle } from '@/shared/ui/sheet'

export interface SearchMatch {
  target: string
  excerpt: { pre: string; match: string; post: string }
}

export type SearchEvent = { progress: number } | { label: string; matches: SearchMatch[] }

interface SearchGroup {
  label: string
  matches: SearchMatch[]
}

interface ReaderSearchProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  search: ((query: string) => AsyncIterable<SearchEvent>) | null
  onClear?: () => void
  onPick: (target: string) => void
}

export function ReaderSearch({ open, onOpenChange, search: runSearch, onClear, onPick }: ReaderSearchProps) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [searched, setSearched] = useState<string | null>(null)
  const [groups, setGroups] = useState<SearchGroup[]>([])
  const [progress, setProgress] = useState<number | null>(null)
  const run = useRef(0)

  useEffect(
    () => () => {
      run.current += 1
    },
    [],
  )

  async function search(event: FormEvent) {
    event.preventDefault()
    const text = query.trim()
    if (!runSearch) return
    const mine = ++run.current
    onClear?.()
    setGroups([])
    setSearched(text || null)
    if (!text) {
      setProgress(null)
      return
    }
    setProgress(0)
    for await (const found of runSearch(text)) {
      if (run.current !== mine) return
      if ('progress' in found) setProgress(found.progress)
      else {
        const group = { label: found.label.trim(), matches: found.matches }
        setGroups((current) => [...current, group])
      }
    }
    if (run.current === mine) setProgress(null)
  }

  const count = groups.reduce((sum, group) => sum + group.matches.length, 0)
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="gap-0 bg-ground-raise p-0">
        <SheetTitle className="px-5 pt-4 font-semibold text-[15px] text-ink">{t('bookSearch')}</SheetTitle>
        <form onSubmit={search} className="border-line border-b px-4 pt-3 pb-4">
          <label className="flex h-10 items-center gap-2 rounded-[10px] bg-glass px-3 text-ink-2 focus-within:text-ink">
            <Search className="size-4 shrink-0" />
            <input
              type="search"
              // biome-ignore lint/a11y/noAutofocus: the panel opens to type a search
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('bookSearchPlaceholder')}
              aria-label={t('bookSearch')}
              className="min-w-0 flex-1 bg-transparent text-base mouse:text-[14px] text-ink outline-none placeholder:text-ink-3"
            />
          </label>
          <p className="mt-2 text-[12px] text-ink-3" aria-live="polite">
            {progress !== null
              ? t('bookSearching', { percent: Math.round(progress * 100) })
              : searched
                ? count > 0
                  ? t('bookSearchCount', { count })
                  : t('bookSearchNoResults', { query: searched })
                : null}
          </p>
        </form>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {groups.map((group, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: groups only ever append
            <section key={index} className="mb-2">
              {group.label ? (
                <h3 className="px-3 pt-2 pb-1 font-semibold text-[12px] text-ink-3">{group.label}</h3>
              ) : null}
              <ul>
                {group.matches.map((match, position) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: matches on one page share a target
                  <li key={`${match.target}-${position}`}>
                    <button
                      type="button"
                      onClick={() => onPick(match.target)}
                      className="block w-full rounded-lg px-3 py-2 text-left text-[13px] text-ink-2 leading-relaxed hover:bg-glass hover:text-ink"
                    >
                      {match.excerpt.pre}
                      <mark className="rounded-[3px] bg-brand/25 px-0.5 text-ink">{match.excerpt.match}</mark>
                      {match.excerpt.post}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </SheetContent>
    </Sheet>
  )
}
