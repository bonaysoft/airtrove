import type { FulfilmentTarget } from '@shared/fulfilment-rules'
import { useNavigate } from 'react-router'
import { DownloaderMissingNotice } from '@/components/downloads/downloader-missing-notice'
import { ReleaseSearchDialog, type ReleaseSearchMedia } from '@/components/release-search-dialog'
import { useFulfilmentRules } from '@/hooks/use-fulfilment-rules'
import { useDownloaderMissing } from '@/hooks/use-onboarding'
import { useReleaseSearch } from '@/hooks/use-release-search'
import type { ReleaseSearchContext } from '@/lib/release-search-context'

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
  const downloaderMissing = useDownloaderMissing()
  const shown = context ?? preview
  // [spec: requests/manual-ingest-methods] [spec: requests/manual-search-shares]
  const withShares = context?.shares ?? false
  const search = useReleaseSearch(context)
  if (!shown) return null
  // [spec: requests/manual-search-same-plan]
  const asked = search.loading ? null : search.asked
  return (
    <ReleaseSearchDialog
      media={shown.media}
      query={asked?.queries[0] ?? shown.displayQuery}
      items={search.items}
      loading={search.loading}
      error={search.error}
      notice={downloaderMissing ? <DownloaderMissingNotice /> : null}
      withShares={withShares}
      shareSearch={search.shares}
      failedSources={search.failedSources}
      progress={search.progress}
      onSearch={search.search}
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
      target={asked?.target ?? shown.fulfilmentTarget}
      requestId={requestId}
      work={context?.work}
      onClose={onClose}
    />
  )
}
