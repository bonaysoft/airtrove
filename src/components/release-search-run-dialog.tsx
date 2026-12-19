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
  // [spec: requests/manual-ingest-methods]
  const search = useReleaseSearch(context, { shares: Boolean(requestId) && shown?.fulfilmentTarget.kind === 'movie' })
  if (!shown) return null
  return (
    <ReleaseSearchDialog
      media={shown.media}
      query={shown.displayQuery}
      items={search.items}
      loading={search.loading}
      error={search.error}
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
