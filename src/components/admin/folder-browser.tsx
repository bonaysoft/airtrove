import type { StorageCredentialsInput, StorageKind } from '@shared/types/storage'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Folder, FolderSearch, LoaderCircle, RotateCw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { listStorageFolders } from '@/lib/api'
import { cn } from '@/lib/utils'

export interface FolderChoice {
  locator: string
  path: string[]
}

interface FolderBrowserProps {
  storageId?: string
  kind: Exclude<StorageKind, 's3'>
  endpoint: string
  bucket: string
  credentials?: StorageCredentialsInput
  value: string
  onSelect: (choice: FolderChoice) => void
  onAuthorization?: (authorization: string) => void
}

interface TrailStep {
  name: string
  locator: string
}

export function FolderBrowser({
  storageId,
  kind,
  endpoint,
  bucket,
  credentials,
  value,
  onSelect,
  onAuthorization,
}: FolderBrowserProps) {
  const { t } = useTranslation()
  const [trail, setTrail] = useState<TrailStep[]>(() => initialTrail(kind, value))
  const parent = trail.at(-1)?.locator ?? ''
  const signature = credentialSignature(credentials ?? {})
  const credentialsKey = useMemo(() => ({ signature, key: crypto.randomUUID() }), [signature]).key

  const listing = useQuery({
    queryKey: ['storage-folders', storageId ?? '', kind, endpoint, bucket, parent, credentialsKey],
    queryFn: () =>
      listStorageFolders({
        ...(storageId ? { storageId } : {}),
        kind,
        endpoint,
        bucket,
        parent,
        ...(credentials && Object.keys(credentials).length > 0 ? { credentials } : {}),
      }),
    retry: false,
    gcTime: 0,
  })

  const reportedAuthorization = useRef<string | null>(null)
  useEffect(() => {
    const authorization = listing.data?.authorization
    if (!authorization || authorization === reportedAuthorization.current) return
    reportedAuthorization.current = authorization
    onAuthorization?.(authorization)
  }, [listing.data, onAuthorization])

  function selectFolder(next: TrailStep[]) {
    setTrail(next)
    onSelect({ locator: next.at(-1)?.locator ?? '', path: next.map((step) => step.name) })
  }

  return (
    <div className="rounded-xl border border-line bg-ground">
      <nav
        className="flex flex-wrap items-center gap-1 border-line border-b px-3 py-2 text-[12px]"
        aria-label={t('folderBrowserRoot')}
      >
        <button
          type="button"
          onClick={() => selectFolder([])}
          className={cn(
            'rounded-md px-1.5 py-0.5 font-medium hover:bg-glass-hover',
            trail.length === 0 ? 'text-ink' : 'text-ink-2',
          )}
        >
          {t('folderBrowserRoot')}
        </button>
        {trail.map((step, index) => (
          <span key={step.locator} className="flex min-w-0 items-center gap-1">
            <ChevronRight className="size-3 shrink-0 text-ink-3" aria-hidden="true" />
            <button
              type="button"
              onClick={() => selectFolder(trail.slice(0, index + 1))}
              className={cn(
                'truncate rounded-md px-1.5 py-0.5 font-medium hover:bg-glass-hover',
                index === trail.length - 1 ? 'text-ink' : 'text-ink-2',
              )}
            >
              {step.name}
            </button>
          </span>
        ))}
      </nav>

      {listing.isPending ? (
        <div className="flex items-center gap-2 px-3 py-4 text-[12px] text-ink-3">
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          {t('folderBrowserLoading')}
        </div>
      ) : listing.isError ? (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-3 text-[12px] text-danger">
          <span className="min-w-0 break-words">
            {listing.error instanceof Error && listing.error.message ? listing.error.message : t('folderBrowserFailed')}
          </span>
          <button
            type="button"
            onClick={() => void listing.refetch()}
            className="inline-flex items-center gap-1 rounded-md bg-glass-hover px-2 py-1 font-semibold text-ink hover:bg-ink/20"
          >
            <RotateCw className="size-3" aria-hidden="true" />
            {t('folderBrowserRetry')}
          </button>
        </div>
      ) : listing.data.items.length === 0 ? (
        <div className="flex items-center gap-2 px-3 py-4 text-[12px] text-ink-3">
          <FolderSearch className="size-3.5" aria-hidden="true" />
          {t('folderBrowserEmpty')}
        </div>
      ) : (
        <ul className="max-h-56 overflow-y-auto p-1.5">
          {listing.data.items.map((folder) => (
            <li key={folder.locator}>
              <button
                type="button"
                onClick={() => selectFolder([...trail, folder])}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-ink hover:bg-glass-hover"
              >
                <Folder className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
                <span className="truncate">{folder.name}</span>
                <ChevronRight className="ml-auto size-3 shrink-0 text-ink-3" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function credentialSignature(credentials: StorageCredentialsInput): string {
  return [
    credentials.clientId,
    credentials.clientSecret,
    credentials.refreshToken,
    credentials.authorization,
    credentials.driveSession,
    credentials.tenantId,
    credentials.tokenEndpoint,
  ]
    .map((part) => part ?? '')
    .join('\u0000')
}

function initialTrail(kind: FolderBrowserProps['kind'], value: string): TrailStep[] {
  const locator = value.trim()
  if (!locator || (kind === 'google_drive' && locator === 'root')) return []
  if (kind === 'google_drive') return [{ name: locator, locator }]
  const names = locator.split('/').filter(Boolean)
  return names.map((name, index) => ({ name, locator: names.slice(0, index + 1).join('/') }))
}
