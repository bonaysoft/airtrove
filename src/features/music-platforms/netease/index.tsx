import type { ConnectorSummary, MusicProfileSummary } from '@shared/types/subscriptions'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Info, LoaderCircle, Music2, Search, Settings2, UserRound } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  findMusicProfiles,
  linkMusicProfile,
  listConnectorPlaylists,
  saveConnectorPlaylistSelection,
} from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'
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
import { Switch } from '@/shared/ui/switch'

const PLATFORM = 'netease'

export function NeteaseConnectorDialog({
  connector,
  onChanged,
  triggerClassName,
}: {
  connector: ConnectorSummary | null
  onChanged: () => Promise<unknown>
  triggerClassName?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [changingProfile, setChangingProfile] = useState(false)
  const [busy, setBusy] = useState(false)

  function changeOpen(nextOpen: boolean) {
    if (!nextOpen && busy) return
    setOpen(nextOpen)
    setChangingProfile(false)
  }

  const linking = !connector || changingProfile
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger
        render={
          triggerClassName ? (
            <button type="button" className={triggerClassName} />
          ) : (
            <Button variant={connector ? 'outline' : 'default'} />
          )
        }
      >
        {triggerClassName ? null : <Settings2 />}
        {connector ? t('managePlaylists') : t('connect')}
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('neteaseMusic')}</DialogTitle>
          <DialogDescription>
            {linking ? t('neteaseProfileDescription') : t('playlistSelectionDescription')}
          </DialogDescription>
        </DialogHeader>
        {linking ? (
          <ProfileLink
            onLinked={async () => {
              await onChanged()
              setChangingProfile(false)
              toast.success(t('neteaseConnected'))
            }}
            onCancel={connector ? () => setChangingProfile(false) : undefined}
            onBusy={setBusy}
          />
        ) : (
          <>
            <LinkedProfile connector={connector} onChange={() => setChangingProfile(true)} />
            <PlaylistSelection connector={connector} onBusy={setBusy} onDone={() => changeOpen(false)} />
          </>
        )}
        <p className="flex gap-2 text-muted-foreground text-xs">
          <Info className="mt-px size-3.5 shrink-0" aria-hidden="true" />
          {t('neteasePrivatePlaylistHint')}
        </p>
      </DialogContent>
    </Dialog>
  )
}

function ProfileLink({
  onLinked,
  onCancel,
  onBusy,
}: {
  onLinked: () => Promise<void>
  onCancel?: () => void
  onBusy: (busy: boolean) => void
}) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const search = useMutation({ mutationFn: async (q: string) => (await findMusicProfiles(PLATFORM, q)).items })
  const link = useMutation({
    mutationFn: (profile: MusicProfileSummary) => linkMusicProfile({ kind: PLATFORM, profileId: profile.profileId }),
    onSuccess: onLinked,
    onError: (error) => toast.error(error instanceof Error ? error.message : t('neteaseProfileLinkFailed')),
  })
  useEffect(() => onBusy(link.isPending), [link.isPending, onBusy])

  return (
    <div className="grid gap-4">
      <form
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (query.trim()) search.mutate(query.trim())
        }}
      >
        <label htmlFor="netease-profile-query" className="font-medium text-sm">
          {t('neteaseProfileQuery')}
        </label>
        <div className="flex gap-2">
          <Input
            id="netease-profile-query"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('neteaseProfilePlaceholder')}
            autoComplete="off"
          />
          <Button type="submit" variant="outline" disabled={!query.trim() || search.isPending}>
            {search.isPending ? (
              <LoaderCircle data-icon="inline-start" className="animate-spin" />
            ) : (
              <Search data-icon="inline-start" />
            )}
            {t('neteaseProfileFind')}
          </Button>
        </div>
      </form>
      {search.isError ? <p className="text-danger text-sm">{t('neteaseProfileSearchFailed')}</p> : null}
      {search.data?.length === 0 ? <p className="text-muted-foreground text-sm">{t('neteaseProfileNoMatch')}</p> : null}
      {search.data?.length ? (
        <ul className="grid max-h-[45vh] gap-2 overflow-y-auto pr-1" aria-label={t('neteaseProfileResults')}>
          {search.data.map((profile) => (
            <li key={profile.profileId} className="flex items-center gap-3 rounded-lg border p-3">
              <ProfilePicture profile={profile} />
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-sm">{profile.displayName}</div>
                <div className="text-muted-foreground text-xs">{t('neteaseProfileId', { id: profile.profileId })}</div>
              </div>
              <Button
                type="button"
                size="sm"
                disabled={link.isPending}
                onClick={() => link.mutate(profile)}
                aria-label={t('neteaseProfileLinkAs', { name: profile.displayName })}
              >
                {link.isPending && link.variables?.profileId === profile.profileId ? (
                  <LoaderCircle data-icon="inline-start" className="animate-spin" />
                ) : null}
                {t('neteaseProfileThisIsMe')}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {onCancel ? (
        <DialogFooter>
          <Button type="button" variant="outline" disabled={link.isPending} onClick={onCancel}>
            {t('cancel')}
          </Button>
        </DialogFooter>
      ) : null}
    </div>
  )
}

function LinkedProfile({ connector, onChange }: { connector: ConnectorSummary; onChange: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center gap-3 rounded-lg bg-muted/50 p-3">
      <ProfilePicture profile={{ displayName: connector.displayName, avatarUrl: connector.avatarUrl }} />
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium text-sm">{connector.displayName}</div>
        <div className="text-muted-foreground text-xs">
          {t('neteaseProfileId', { id: connector.externalAccountId })}
        </div>
      </div>
      <Button type="button" variant="outline" size="sm" onClick={onChange}>
        {t('neteaseProfileChange')}
      </Button>
    </div>
  )
}

function ProfilePicture({ profile }: { profile: Pick<MusicProfileSummary, 'displayName' | 'avatarUrl'> }) {
  return profile.avatarUrl ? (
    <img src={profile.avatarUrl} alt={profile.displayName} className="size-10 shrink-0 rounded-full object-cover" />
  ) : (
    <div className="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted">
      <UserRound className="size-5" aria-hidden="true" />
    </div>
  )
}

function PlaylistSelection({
  connector,
  onBusy,
  onDone,
}: {
  connector: ConnectorSummary
  onBusy: (busy: boolean) => void
  onDone: () => void
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [selectedPlaylistIds, setSelectedPlaylistIds] = useState<Set<string> | null>(null)
  const playlists = useQuery({
    queryKey: queryKeys.connectors.playlists(connector.id),
    queryFn: () => listConnectorPlaylists(connector.id),
    refetchInterval: (query) => (query.state.data?.length ? false : 3000),
  })
  const save = useMutation({
    mutationFn: () => saveConnectorPlaylistSelection(connector.id, [...(selectedPlaylistIds ?? new Set<string>())]),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.connectors.playlists(connector.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.music.library('playlist') }),
      ])
      onDone()
      toast.success(t('playlistSelectionSaved'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('playlistSelectionFailed')),
  })
  useEffect(() => onBusy(save.isPending), [save.isPending, onBusy])

  useEffect(() => {
    if (!playlists.data || selectedPlaylistIds) return
    setSelectedPlaylistIds(
      new Set(playlists.data.filter((playlist) => playlist.libraryAddedAt).map((playlist) => playlist.id)),
    )
  }, [playlists.data, selectedPlaylistIds])

  function changePlaylistSelection(playlistId: string, selected: boolean) {
    setSelectedPlaylistIds((current) => {
      const next = new Set(current)
      if (selected) next.add(playlistId)
      else next.delete(playlistId)
      return next
    })
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        save.mutate()
      }}
    >
      <div className="max-h-[45vh] space-y-2 overflow-y-auto pr-1">
        {playlists.isLoading ? <div className="text-muted-foreground text-sm">{t('loading')}</div> : null}
        {playlists.data?.length === 0 ? (
          <div className="text-muted-foreground text-sm">{t('neteasePlaylistsPending')}</div>
        ) : null}
        {playlists.data?.map((playlist) => (
          <div key={playlist.id} className="flex items-center gap-3 rounded-lg border p-3">
            {playlist.coverUrl ? (
              <img src={playlist.coverUrl} alt="" className="size-12 rounded-md object-cover" />
            ) : (
              <div className="flex size-12 items-center justify-center rounded-md bg-muted">
                <Music2 />
              </div>
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium text-sm">{playlist.title}</div>
              <div className="text-muted-foreground text-xs">{t('trackCount', { count: playlist.trackCount })}</div>
            </div>
            <Switch
              checked={selectedPlaylistIds?.has(playlist.id) ?? Boolean(playlist.libraryAddedAt)}
              disabled={save.isPending}
              onCheckedChange={(selected) => changePlaylistSelection(playlist.id, selected)}
              aria-label={t('syncPlaylistNamed', { name: playlist.title })}
            />
          </div>
        ))}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={save.isPending} onClick={onDone}>
          {t('cancel')}
        </Button>
        <Button type="submit" disabled={!selectedPlaylistIds || save.isPending}>
          {save.isPending ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : null}
          {t('save')}
        </Button>
      </DialogFooter>
    </form>
  )
}
