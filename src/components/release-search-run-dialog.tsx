import type { FulfilmentTarget } from '@shared/fulfilment-rules'
import { useNavigate } from 'react-router'
import { ReleaseSearchDialog, type ReleaseSearchMedia } from '@/components/release-search-dialog'
import { useFulfilmentRules } from '@/hooks/use-fulfilment-rules'
import { useReleaseSearch } from '@/hooks/use-release-search'
import { downloadWorkLabel, type ReleaseSearchContext } from '@/lib/release-search-context'

export interface ReleaseSearchPreview {
  media: ReleaseSearchMedia
  displayQuery: string
  fulfilmentTarget: FulfilmentTarget
}

export function ReleaseSearchRunDialog({
  context,
  preview,
  requestId,
  onClose,
}: {
  context: ReleaseSearchContext | null
  preview?: ReleaseSearchPreview
  requestId?: string
  onClose: () => void
}) {
  const navigate = useNavigate()
  const rules = useFulfilmentRules()
  const shown = context ?? preview
  // [spec: requests/manual-ingest-methods] [spec: requests/manual-search-shares]
  const withShares = context ? searchesShares(context) : false
  const search = useReleaseSearch(context, { shares: withShares })
  if (!shown) return null
  return (
    <ReleaseSearchDialog
      media={shown.media}
      query={shown.displayQuery}
      items={search.items}
      loading={search.loading}
      error={search.error}
      withShares={withShares}
      shareSearch={search.shares}
      progress={search.progress}
      canSearchMore={search.canSearchMore}
      onSearch={search.search}
      onSearchMore={search.searchMore}
      onConfigureIndexers={() => {
        onClose()
        navigate('/admin/indexers')
      }}
      onConfigureRules={() => {
        onClose()
        navigate('/admin/indexers?tab=rules')
      }}
      rules={rules.data ?? null}
      rulesLoading={rules.isPending}
      rulesFailed={rules.isError}
      target={shown.fulfilmentTarget}
      requestId={requestId}
      work={context ? downloadWorkLabel(context) : undefined}
      onClose={onClose}
    />
  )
}

function searchesShares(context: ReleaseSearchContext): boolean {
  if (context.mode !== 'media' || !context.search.tmdbId) return false
  return context.search.kind === 'movie' || (context.search.kind === 'tv' && context.search.seasonNumber != null)
}
