export interface ContentsItem {
  label: string
  href: string
  subitems?: ContentsItem[] | null
}

import { useTranslation } from 'react-i18next'
import { cn } from '@/shared/lib/utils'
import { Sheet, SheetContent, SheetTitle } from '@/shared/ui/sheet'

interface ReaderContentsProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  toc: ContentsItem[]
  current: string | null
  onPick: (href: string) => void
}

export function ReaderContents({ open, onOpenChange, toc, current, onPick }: ReaderContentsProps) {
  const { t } = useTranslation()
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="left" className="gap-0 bg-ground-raise p-0">
        <SheetTitle className="border-line border-b px-5 py-4 font-semibold text-[15px] text-ink">
          {t('bookContents')}
        </SheetTitle>
        <nav aria-label={t('bookContents')} className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {toc.length > 0 ? (
            <ContentsList items={toc} depth={0} current={current} onPick={onPick} />
          ) : (
            <p className="px-3 py-4 text-[13px] text-ink-3">{t('bookNoContents')}</p>
          )}
        </nav>
      </SheetContent>
    </Sheet>
  )
}

function ContentsList({
  items,
  depth,
  current,
  onPick,
}: {
  items: ContentsItem[]
  depth: number
  current: string | null
  onPick: (href: string) => void
}) {
  return (
    <ol className="flex flex-col">
      {items.map((item, index) => {
        const here = item.href === current
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the list never reorders
          <li key={`${index}-${item.href}`}>
            <button
              type="button"
              aria-current={here ? 'location' : undefined}
              onClick={() => onPick(item.href)}
              style={{ paddingLeft: `${12 + depth * 16}px` }}
              className={cn(
                'block w-full truncate rounded-lg py-2 pr-3 text-left text-[14px] text-ink-2 hover:bg-glass hover:text-ink',
                here && 'bg-glass font-semibold text-ink',
              )}
            >
              {item.label.trim()}
            </button>
            {item.subitems?.length ? (
              <ContentsList items={item.subitems} depth={depth + 1} current={current} onPick={onPick} />
            ) : null}
          </li>
        )
      })}
    </ol>
  )
}
