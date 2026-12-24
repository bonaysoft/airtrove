import type {
  ConnectorSummary,
  ConnectorSyncJobStatus,
  ImportListFrequency,
  ImportListProvider,
  ImportListSummary,
  ImportPolicy,
  TraktDeviceLogin,
} from '@shared/types/subscriptions'
import { skipToken, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ExternalLink, Link2, LoaderCircle, Plus, RefreshCw } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Row, SettingsCard, settingsButtonClassName } from '@/features/account/account-settings'
import { fromNow } from '@/features/admin/admin-ui'
import { type MusicProfileUiModule, musicProfileUiModules } from '@/features/music-platforms/registry'
import {
  addImportList,
  deleteConnector,
  deleteImportList,
  getImportListSync,
  getTraktLogin,
  listConnectorProviders,
  listConnectors,
  listImportLists,
  nextPage,
  pagedItems,
  saveDoubanConnector,
  startTraktLogin,
  syncConnector,
  syncImportList,
  updateConnector,
  updateImportList,
} from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/shared/ui/dialog'
import { Input } from '@/shared/ui/input'
import { LoadMore } from '@/shared/ui/load-more'

const LIST_SYNC_POLL_MS = 1000
const POLICIES: ImportPolicy[] = ['save', 'request']
const FREQUENCIES: ImportListFrequency[] = ['daily', 'weekly']
const PROVIDER_NAMES: Record<ImportListProvider, string> = {
  letterboxd: 'Letterboxd',
  tmdb: 'TMDB',
  mdblist: 'MDBList',
}

const IMDB_LINK = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[a-z0-9-]+\.)*imdb\.com(?:[/:?#]|$)/i

const primaryButtonClassName = cn(
  settingsButtonClassName,
  'bg-brand text-brand-ink hover:bg-brand hover:brightness-105',
)

export function ImportSettings() {
  const queryClient = useQueryClient()
  const connectors = useQuery({
    queryKey: queryKeys.connectors.root,
    queryFn: async () => (await listConnectors()).items,
  })
  const providers = useQuery({
    queryKey: queryKeys.connectors.providers,
    queryFn: async () => (await listConnectorProviders()).items,
  })
  const lists = useInfiniteQuery({
    queryKey: queryKeys.importLists,
    queryFn: ({ pageParam }) => listImportLists(pageParam),
    initialPageParam: 1,
    getNextPageParam: nextPage,
    select: pagedItems,
    staleTime: 0,
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) => page.items.some((list) => !list.lastSyncedAt && !list.lastError))
        ? LIST_SYNC_POLL_MS
        : false,
  })
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.connectors.root })
  const find = (kind: string) => connectors.data?.find((item) => item.kind === kind) ?? null

  return (
    <SettingsCard>
      <DoubanRow connector={find('douban')} onChanged={refresh} />
      {musicProfileUiModules.map((module) => (
        <MusicRow key={module.kind} module={module} connector={find(module.kind)} onChanged={refresh} />
      ))}
      <TraktRow
        connector={find('trakt')}
        available={Boolean(providers.data?.some((item) => item.kind === 'trakt'))}
        onChanged={refresh}
      />
      <ListLinksRow />
      {(lists.data?.items ?? []).map((list) => (
        <ImportListRow key={list.id} list={list} />
      ))}
      <LoadMore list={lists} className="mt-3" />
    </SettingsCard>
  )
}

function Glyph({ children, small }: { children: ReactNode; small?: boolean }) {
  return <b className={cn('font-bold', small ? 'text-[13px]' : 'text-[15px]')}>{children}</b>
}

function ConnectedDot() {
  return <span aria-hidden="true" className="mr-1.5 inline-block size-2 rounded-full bg-ready" />
}

function useConnectorActions(connector: ConnectorSummary | null, onChanged: () => Promise<unknown>) {
  const { t } = useTranslation()
  const sync = useMutation({
    mutationFn: () => syncConnector(connector?.id as string),
    onSuccess: () => toast.success(t('connectorSyncQueued')),
    onError: (error) => toast.error(error instanceof Error ? error.message : t('connectorSyncFailed')),
  })
  const remove = useMutation({
    mutationFn: () => deleteConnector(connector?.id as string),
    onSuccess: async () => {
      await onChanged()
      toast.success(t('connectorDeleted'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('connectorDeleteFailed')),
  })
  const policy = useMutation({
    mutationFn: (requestPolicy: ImportPolicy) => updateConnector(connector?.id as string, { requestPolicy }),
    onSuccess: onChanged,
    onError: (error) => toast.error(error instanceof Error ? error.message : t('connectorUpdateFailed')),
  })
  const busy = sync.isPending || remove.isPending
  const buttons = (
    <>
      <button type="button" className={settingsButtonClassName} onClick={() => sync.mutate()} disabled={busy}>
        {sync.isPending ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
        {t('importSyncNow')}
      </button>
      <button type="button" className={settingsButtonClassName} onClick={() => remove.mutate()} disabled={busy}>
        {remove.isPending ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
        {t('importDisconnect')}
      </button>
    </>
  )
  return { buttons, setPolicy: (value: ImportPolicy) => policy.mutate(value), policyPending: policy.isPending }
}

function pendingMatches(connector: ConnectorSummary): number {
  return connector.lastResult?.capability === 'library.import' ? connector.lastResult.pending : 0
}

function stillToCome(connector: ConnectorSummary): number {
  return connector.lastResult?.capability === 'library.import' ? (connector.lastResult.remaining ?? 0) : 0
}

function FilmConnectorStatus({ connector, name }: { connector: ConnectorSummary; name?: string }) {
  const { t, i18n } = useTranslation()
  if (connector.status === 'reauth_required') return <span className="text-danger">{t('importReconnectNeeded')}</span>
  const parts = [
    name ? t('importConnectedAs', { name }) : t('importConnected'),
    t('importWantedCount', { count: connector.imported?.saved ?? 0 }),
    t('importWatchedCount', { count: connector.imported?.watched ?? 0 }),
    ...(stillToCome(connector) > 0 ? [t('importStillToCome', { count: stillToCome(connector) })] : []),
    ...(pendingMatches(connector) > 0 ? [t('importMatching', { count: pendingMatches(connector) })] : []),
    connector.lastSyncedAt
      ? t('importSyncedAgo', { when: fromNow(connector.lastSyncedAt, i18n.language) })
      : t('importNeverSynced'),
  ]
  return (
    <>
      <ConnectedDot />
      {parts.join(' · ')}
      {connector.lastError ? <span className="text-danger"> · {connector.lastError}</span> : null}
    </>
  )
}

function PolicySelect({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string
  value: ImportPolicy
  onChange: (value: ImportPolicy) => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  return (
    <span className="relative inline-flex">
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as ImportPolicy)}
        className="h-[38px] cursor-pointer appearance-none rounded-[10px] border border-line bg-ground/50 pr-9 pl-3.5 font-medium text-base mouse:text-[14px] text-ink-2 outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-brand disabled:opacity-40"
      >
        {POLICIES.map((policy) => (
          <option key={policy} value={policy}>
            {t('importPolicyField', { policy: t(policyKey(policy)) })}
          </option>
        ))}
      </select>
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 right-3 size-3.5 -translate-y-1/2 text-ink-3"
      />
    </span>
  )
}

function DoubanRow({
  connector,
  onChanged,
}: {
  connector: ConnectorSummary | null
  onChanged: () => Promise<unknown>
}) {
  const { t } = useTranslation()
  const actions = useConnectorActions(connector, onChanged)
  return (
    <Row
      icon={<Glyph>{t('importDoubanGlyph')}</Glyph>}
      title={t('douban')}
      actions={
        connector ? (
          <>
            <PolicySelect
              label={t('importPolicyLabel', { source: t('douban') })}
              value={connector.requestPolicy ?? 'save'}
              onChange={actions.setPolicy}
              disabled={actions.policyPending}
            />
            {actions.buttons}
          </>
        ) : (
          <DoubanDialog connector={null} onSaved={onChanged} />
        )
      }
    >
      {connector ? <FilmConnectorStatus connector={connector} /> : t('doubanConnectorDescription')}
    </Row>
  )
}

function DoubanDialog({ connector, onSaved }: { connector: ConnectorSummary | null; onSaved: () => Promise<unknown> }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [profileId, setProfileId] = useState('')
  const [policy, setPolicy] = useState<ImportPolicy>('save')

  useEffect(() => {
    if (!open) return
    setProfileId(connector?.externalAccountId ?? '')
    setPolicy(connector?.requestPolicy ?? 'save')
  }, [connector, open])

  const save = useMutation({
    mutationFn: () => saveDoubanConnector({ profileId, enabled: connector?.enabled ?? true, requestPolicy: policy }),
    onSuccess: async () => {
      await onSaved()
      setOpen(false)
      toast.success(t('connectorSaved'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('connectorSaveFailed')),
  })

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={<button type="button" className={connector ? settingsButtonClassName : primaryButtonClassName} />}
      >
        {connector ? t('configure') : t('connect')}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('doubanConnector')}</DialogTitle>
          <DialogDescription>{t('doubanConnectorDialogDescription')}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            save.mutate()
          }}
        >
          <label htmlFor="settings-douban-profile" className="grid gap-2 text-sm">
            {t('doubanProfile')}
            <Input
              id="settings-douban-profile"
              value={profileId}
              onChange={(event) => setProfileId(event.target.value)}
              placeholder={t('doubanProfilePlaceholder')}
              required
            />
          </label>
          <ChoiceGroup
            legend={t('importNewWanted')}
            name="douban-policy"
            value={policy}
            options={POLICIES.map((value) => ({ value, label: t(policyKey(value)) }))}
            onChange={setPolicy}
          />
          <DialogFooter>
            <Button type="submit" disabled={!profileId.trim() || save.isPending}>
              {save.isPending ? <LoaderCircle className="animate-spin" /> : null}
              {t('save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function MusicRow({
  module,
  connector,
  onChanged,
}: {
  module: MusicProfileUiModule
  connector: ConnectorSummary | null
  onChanged: () => Promise<unknown>
}) {
  const { t, i18n } = useTranslation()
  const actions = useConnectorActions(connector, onChanged)
  const { Configure, glyphKey, descriptionKey } = module.profiles
  const playlists = connector?.lastResult?.capability === 'music.playlists.read' ? connector.lastResult.playlists : 0
  return (
    <Row
      icon={<Glyph>{t(glyphKey)}</Glyph>}
      title={t(module.titleKey)}
      actions={
        <>
          {connector ? (
            <span className="flex h-[38px] items-center rounded-[10px] border border-line bg-ground/50 px-3.5 font-medium text-[14px] text-ink-2">
              {t('importPlaylistsField')}
            </span>
          ) : null}
          <Configure
            connector={connector}
            onChanged={onChanged}
            triggerClassName={connector ? settingsButtonClassName : primaryButtonClassName}
          />
          {connector ? actions.buttons : null}
        </>
      }
    >
      {connector ? (
        <>
          {connector.avatarUrl ? (
            <img
              src={connector.avatarUrl}
              alt=""
              className="mr-1.5 inline-block size-5 rounded-full object-cover align-[-5px]"
            />
          ) : (
            <ConnectedDot />
          )}
          {[
            t('importConnectedAs', { name: connector.displayName }),
            t('importPlaylistsCount', { count: playlists }),
            connector.lastSyncedAt
              ? t('importSyncedAgo', { when: fromNow(connector.lastSyncedAt, i18n.language) })
              : t('importNeverSynced'),
          ].join(' · ')}
          {connector.lastError ? <span className="text-danger"> · {connector.lastError}</span> : null}
        </>
      ) : (
        t(descriptionKey)
      )}
    </Row>
  )
}

function TraktRow({
  connector,
  available,
  onChanged,
}: {
  connector: ConnectorSummary | null
  available: boolean
  onChanged: () => Promise<unknown>
}) {
  const { t } = useTranslation()
  const actions = useConnectorActions(connector, onChanged)
  const connected = connector && connector.status !== 'reauth_required'
  return (
    <Row
      icon={<Glyph small>Trakt</Glyph>}
      title="Trakt"
      actions={
        <>
          {connector ? (
            <PolicySelect
              label={t('importPolicyLabel', { source: 'Trakt' })}
              value={connector.requestPolicy ?? 'save'}
              onChange={actions.setPolicy}
              disabled={actions.policyPending}
            />
          ) : null}
          {connected ? null : <TraktConnectDialog available={available} onConnected={onChanged} />}
          {connector ? actions.buttons : null}
        </>
      }
    >
      {connector ? (
        <FilmConnectorStatus connector={connector} name={`@${connector.externalAccountId}`} />
      ) : available ? (
        t('traktDescription')
      ) : (
        `${t('traktDescription')} · ${t('traktNotConfigured')}`
      )}
    </Row>
  )
}

function TraktConnectDialog({ available, onConnected }: { available: boolean; onConnected: () => Promise<unknown> }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [login, setLogin] = useState<TraktDeviceLogin | null>(null)
  const start = useMutation({
    mutationFn: startTraktLogin,
    onSuccess: setLogin,
    onError: (error) => toast.error(error instanceof Error ? error.message : t('traktLoginFailed')),
  })
  const status = useQuery({
    queryKey: ['trakt-login', login?.id],
    queryFn: () => getTraktLogin(login?.id as string),
    enabled: Boolean(open && login && login.status === 'pending'),
    refetchInterval: (query) =>
      (query.state.data?.status ?? 'pending') === 'pending'
        ? (query.state.data?.interval ?? login?.interval ?? 5) * 1000
        : false,
  })
  const current = status.data ?? login

  useEffect(() => {
    if (current?.status !== 'connected') return
    void onConnected()
    setOpen(false)
    setLogin(null)
    toast.success(t('traktConnected'))
  }, [current?.status, onConnected, t])

  function changeOpen(next: boolean) {
    setOpen(next)
    if (next && !login && !start.isPending) start.mutate()
    if (!next) setLogin(null)
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger render={<button type="button" className={primaryButtonClassName} disabled={!available} />}>
        {t('connect')}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('traktLoginTitle')}</DialogTitle>
          <DialogDescription>
            {t('traktLoginSteps', { url: current?.verificationUrl ?? 'trakt.tv/activate' })}
          </DialogDescription>
        </DialogHeader>
        {!current ? (
          <div className="grid place-items-center py-6">
            <LoaderCircle className="size-5 animate-spin text-ink-3" aria-label={t('traktWaiting')} />
          </div>
        ) : current.status === 'pending' ? (
          <div className="grid justify-items-center gap-4 py-2">
            <output
              aria-label={t('traktCode')}
              className="rounded-xl bg-glass px-5 py-3 font-bold font-mono text-[28px] text-ink tracking-[0.2em]"
            >
              {current.userCode}
            </output>
            <a
              href={current.verificationUrl}
              target="_blank"
              rel="noreferrer"
              className={cn(primaryButtonClassName, 'h-9 px-4 text-[14px]')}
            >
              <ExternalLink aria-hidden="true" />
              {t('traktOpenActivate')}
            </a>
            <p className="flex items-center gap-2 text-[13px] text-ink-3">
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              {t('traktWaiting')}
            </p>
          </div>
        ) : current.status === 'connected' ? null : (
          <div className="grid justify-items-center gap-3 py-2">
            <p className="text-[14px] text-danger">{t('traktExpired')}</p>
            <button type="button" className={settingsButtonClassName} onClick={() => start.mutate()}>
              <RefreshCw aria-hidden="true" />
              {t('traktRetry')}
            </button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

function ListLinksRow() {
  const { t } = useTranslation()
  return (
    <Row icon={<Link2 />} title={t('listLinks')} actions={<AddListDialog />}>
      {t('listLinksDescription')}
    </Row>
  )
}

function policyKey(policy: ImportPolicy) {
  return policy === 'save' ? 'importPolicySave' : 'importPolicyRequest'
}

function ChoiceGroup<T extends string>({
  legend,
  name,
  value,
  options,
  onChange,
}: {
  legend: string
  name: string
  value: T
  options: Array<{ value: T; label: string }>
  onChange: (value: T) => void
}) {
  return (
    <fieldset className="grid gap-2 text-sm">
      <legend className="mb-2">{legend}</legend>
      <div className="inline-flex w-fit rounded-[10px] bg-glass p-[3px]">
        {options.map((option) => (
          <label
            key={option.value}
            className={cn(
              'grid h-8 cursor-pointer place-items-center rounded-lg px-3.5 font-semibold text-[13px] text-ink-2 transition-colors hover:text-ink has-focus-visible:outline-2 has-focus-visible:outline-brand',
              value === option.value && 'bg-glass-hover text-ink',
            )}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
              className="sr-only"
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

function ListChoices({
  frequency,
  policy,
  onFrequency,
  onPolicy,
}: {
  frequency: ImportListFrequency
  policy: ImportPolicy
  onFrequency: (value: ImportListFrequency) => void
  onPolicy: (value: ImportPolicy) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <ChoiceGroup
        legend={t('listFrequency')}
        name="list-frequency"
        value={frequency}
        options={FREQUENCIES.map((value) => ({ value, label: t(`listFrequencyOption_${value}`) }))}
        onChange={onFrequency}
      />
      <ChoiceGroup
        legend={t('listPolicy')}
        name="list-policy"
        value={policy}
        options={POLICIES.map((value) => ({ value, label: t(policyKey(value)) }))}
        onChange={onPolicy}
      />
    </>
  )
}

function AddListDialog() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState('')
  const [frequency, setFrequency] = useState<ImportListFrequency>('daily')
  const [policy, setPolicy] = useState<ImportPolicy>('save')
  const imdb = IMDB_LINK.test(url.trim())
  const add = useMutation({
    mutationFn: () => addImportList({ url: url.trim(), frequency, policy }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.importLists })
      setOpen(false)
      setUrl('')
      toast.success(t('listAdded'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('listAddFailed')),
  })
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<button type="button" className={settingsButtonClassName} />}>
        <Plus aria-hidden="true" />
        {t('listAdd')}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('listAddTitle')}</DialogTitle>
          <DialogDescription>{t('listLinksDescription')}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (!imdb) add.mutate()
          }}
        >
          <div className="grid gap-2">
            <label htmlFor="settings-list-url" className="text-sm">
              {t('listUrl')}
            </label>
            <Input
              id="settings-list-url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://letterboxd.com/…/list/…"
              inputMode="url"
              required
              aria-describedby="settings-list-url-hint"
            />
            <p
              id="settings-list-url-hint"
              role={imdb ? 'status' : undefined}
              className={cn('text-[13px]', imdb ? 'text-ink' : 'text-ink-3')}
            >
              {imdb ? t('listImdbViaMdblist') : t('listImdbHint')}
            </p>
          </div>
          <ListChoices frequency={frequency} policy={policy} onFrequency={setFrequency} onPolicy={setPolicy} />
          <DialogFooter>
            <Button type="submit" disabled={!url.trim() || imdb || add.isPending}>
              {add.isPending ? <LoaderCircle className="animate-spin" /> : null}
              {t('listAdd')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function ImportListRow({ list }: { list: ImportListSummary }) {
  const { t } = useTranslation()
  const status = list.lastError
    ? null
    : list.lastSyncedAt
      ? [
          t(`listFrequency_${list.frequency}`),
          t('listInLibrary', { count: list.inLibraryCount }),
          ...(list.lastResult?.remaining ? [t('importStillToCome', { count: list.lastResult.remaining })] : []),
          ...(list.lastResult?.pending ? [t('importMatching', { count: list.lastResult.pending })] : []),
        ].join(' · ')
      : t('listSyncing')
  return (
    <Row title={`${PROVIDER_NAMES[list.provider]} · ${list.title}`} actions={<ListSettingsDialog list={list} />}>
      {status ?? <span className="text-danger">{list.lastError}</span>}
      {' · '}
      <span className="text-ink-2">{t('listPolicyStatus', { policy: t(policyKey(list.policy)) })}</span>
    </Row>
  )
}

function syncFinished(status: ConnectorSyncJobStatus | undefined) {
  return status === 'completed' || status === 'failed'
}

function ListSettingsDialog({ list }: { list: ImportListSummary }) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [frequency, setFrequency] = useState(list.frequency)
  const [policy, setPolicy] = useState(list.policy)
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.importLists })

  useEffect(() => {
    if (!open) return
    setFrequency(list.frequency)
    setPolicy(list.policy)
  }, [list.frequency, list.policy, open])

  const save = useMutation({
    mutationFn: () => updateImportList(list.id, { frequency, policy }),
    onSuccess: async () => {
      await refresh()
      setOpen(false)
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('listUpdateFailed')),
  })
  const sync = useMutation({
    mutationFn: () => syncImportList(list.id),
    onSuccess: () => toast.success(t('connectorSyncQueued')),
    onError: (error) => toast.error(error instanceof Error ? error.message : t('listUpdateFailed')),
  })
  const syncId = sync.data?.id
  const syncStatus = useQuery({
    queryKey: queryKeys.importListSync(list.id, syncId),
    queryFn: syncId ? () => getImportListSync(list.id, syncId) : skipToken,
    refetchInterval: (query) => (syncId && !syncFinished(query.state.data?.status) ? LIST_SYNC_POLL_MS : false),
  })
  const finished = syncFinished(syncStatus.data?.status)
  const syncing = sync.isPending || Boolean(syncId && !finished)
  useEffect(() => {
    if (finished) void queryClient.invalidateQueries({ queryKey: queryKeys.importLists })
  }, [finished, queryClient])
  const remove = useMutation({
    mutationFn: () => deleteImportList(list.id),
    onSuccess: async () => {
      await Promise.all([
        refresh(),
        queryClient.invalidateQueries({ queryKey: queryKeys.requests.root }),
        queryClient.invalidateQueries({ queryKey: queryKeys.availability.root }),
      ])
      setConfirming(false)
      setOpen(false)
      toast.success(t('listRemoved'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('listUpdateFailed')),
  })
  const busy = save.isPending || remove.isPending

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          if (!next) setConfirming(false)
        }}
      >
        <DialogTrigger render={<button type="button" className={settingsButtonClassName} />}>
          {t('listSettings')}
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{list.title}</DialogTitle>
            <DialogDescription>
              <a href={list.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline">
                {t('listOpen', { site: PROVIDER_NAMES[list.provider] })}
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </a>
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              save.mutate()
            }}
          >
            <ListChoices frequency={frequency} policy={policy} onFrequency={setFrequency} onPolicy={setPolicy} />
            <DialogFooter className="gap-2 sm:justify-between">
              <div className="flex gap-2">
                <Button type="button" variant="ghost" onClick={() => setConfirming(true)} disabled={busy}>
                  {remove.isPending ? <LoaderCircle className="animate-spin" /> : null}
                  {t('listRemove')}
                </Button>
                <Button type="button" variant="secondary" onClick={() => sync.mutate()} disabled={busy || syncing}>
                  {syncing ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
                  {t('importSyncNow')}
                </Button>
              </div>
              <Button type="submit" disabled={busy}>
                {save.isPending ? <LoaderCircle className="animate-spin" /> : null}
                {t('save')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={confirming} onOpenChange={(next) => (remove.isPending ? null : setConfirming(next))}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('listRemoveTitle', { title: list.title })}</DialogTitle>
            <DialogDescription>{t('listRemoveBody')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="secondary" disabled={remove.isPending} onClick={() => setConfirming(false)}>
              {t('cancel')}
            </Button>
            <Button type="button" variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>
              {remove.isPending ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : null}
              {t('listRemove')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
