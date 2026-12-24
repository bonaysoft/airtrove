import {
  NOTIFICATION_EVENTS,
  NOTIFICATION_REQUESTER_TARGET,
  type NotificationChannel,
  type NotificationChannelConfig,
  type NotificationChannelKind,
  type NotificationEvent,
  type NotificationRoutes,
} from '@shared/types/notifications'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { LoaderCircle, Pencil, Plus } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { AdminBar, AdminMain, AdminSection, adminButtonClass, adminCardClass } from '@/features/admin/admin-ui'
import { useProGate } from '@/features/license/pro-gate'
import {
  CHANNEL_KINDS,
  ChannelFields,
  ChannelStatus,
  channelComplete,
  channelTarget,
  editableConfig,
  isMemberEventKey,
  KindPicker,
  MatrixCheck,
  notificationLanguage,
  useKindName,
  useTestChannel,
  WebhookSecret,
} from '@/features/notifications/channel-form'
import {
  createNotificationChannel,
  deleteNotificationChannel,
  getNotificationRoutes,
  getNotificationWebhookSecret,
  listNotificationChannels,
  setNotificationRoute,
  testNotificationChannel,
  updateNotificationChannel,
} from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'
import { Button } from '@/shared/ui/button'
import { ConfirmDeleteButton } from '@/shared/ui/confirm-delete-button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import { Field, FieldLabel } from '@/shared/ui/field'
import { Input } from '@/shared/ui/input'

export function AdminNotificationsPage() {
  const { t } = useTranslation()
  const channels = useQuery({ queryKey: queryKeys.notifications.channels, queryFn: listNotificationChannels })
  const routes = useQuery({ queryKey: queryKeys.notifications.routes, queryFn: getNotificationRoutes })
  const [editing, setEditing] = useState<NotificationChannel | 'new' | null>(null)
  const gate = useProGate()
  const addChannel = () => (gate.allowsMore('notificationChannels') ? setEditing('new') : null)
  const items = channels.data?.items ?? []

  return (
    <>
      <AdminBar title={t('navAdminNotifications')} />
      <AdminMain>
        <AdminSection
          title={t('notifyChannels')}
          actions={
            <button type="button" className={adminButtonClass} onClick={addChannel}>
              <Plus />
              {t('notifyAddChannel')}
            </button>
          }
        >
          {channels.isPending ? (
            <LoaderCircle className="size-5 animate-spin text-ink-3" aria-label={t('loading')} />
          ) : (
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
              {items.map((channel) => (
                <ChannelCard key={channel.id} channel={channel} onEdit={() => setEditing(channel)} />
              ))}
              <button
                type="button"
                onClick={addChannel}
                className="flex min-h-[140px] flex-col items-center justify-center gap-1.5 rounded-2xl border border-line border-dashed p-[18px] font-semibold text-[15px] text-ink-2 transition-colors hover:border-ink-3 hover:text-ink [&_svg]:size-4"
              >
                <span className="inline-flex items-center gap-2">
                  <Plus />
                  {t('notifyAddChannel')}
                </span>
                <small className="font-medium text-[13px] text-ink-3">
                  Telegram · Bark · {t('notifyKindWecom')} · {t('notifyKindEmail')} · ntfy · Discord · Webhook
                </small>
              </button>
            </div>
          )}
        </AdminSection>

        <AdminSection title={t('notifyWhen')}>
          <Matrix channels={items} routes={routes.data} />
        </AdminSection>
      </AdminMain>
      {editing ? (
        <ChannelDialog
          channel={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onProRequired={gate.explains}
        />
      ) : null}
      {gate.dialog}
    </>
  )
}

function ChannelCard({ channel, onEdit }: { channel: NotificationChannel; onEdit: () => void }) {
  const { t } = useTranslation()
  const kindName = useKindName()
  const test = useTestChannel(() => testNotificationChannel(channel.id), queryKeys.notifications.channels)
  const target = channelTarget(channel)
  return (
    <div className={`${adminCardClass} flex flex-col gap-2.5 p-[18px]`}>
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="grid size-10 flex-none place-items-center rounded-[10px] bg-glass-hover text-ink [&_svg]:size-[18px]">
          {CHANNEL_KINDS[channel.kind].icon}
        </span>
        <div className="min-w-0">
          <b className="block truncate font-semibold text-[16px] text-ink">{channel.label}</b>
          <small className="block truncate text-[13px] text-ink-3">
            {kindName(channel.kind)}
            {target ? ` · ${target}` : ''}
            {channel.kind === 'webhook' ? ` · ${t('notifySigned')}` : ''}
          </small>
        </div>
      </div>
      <ChannelStatus channel={channel} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={adminButtonClass} disabled={test.isPending} onClick={() => test.mutate()}>
          {test.isPending ? <LoaderCircle className="animate-spin" /> : null}
          {t('notifySendTest')}
        </button>
        <button type="button" className={adminButtonClass} onClick={onEdit}>
          <Pencil />
          {t('edit')}
        </button>
      </div>
    </div>
  )
}

function Matrix({ channels, routes }: { channels: NotificationChannel[]; routes: NotificationRoutes | undefined }) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const toggle = useMutation({
    mutationFn: ({ event, target, enabled }: { event: NotificationEvent; target: string; enabled: boolean }) =>
      setNotificationRoute(event, target, enabled),
    onSuccess: (next) => queryClient.setQueryData(queryKeys.notifications.routes, next),
    onError: (error) => toast.error(error instanceof Error ? error.message : t('notifySaveFailed')),
  })
  const targets = (event: NotificationEvent) => routes?.routes.find((route) => route.event === event)?.targets ?? []
  const columns = [
    ...channels.map((channel) => ({ id: channel.id, label: channel.label })),
    { id: NOTIFICATION_REQUESTER_TARGET, label: t('notifyRequesterColumn') },
  ]

  return (
    // [spec: notifications/matrix-fits-a-phone]
    <div className="relative overflow-x-auto rounded-2xl border border-line bg-ground-raise">
      <table className="w-full min-w-[520px] border-collapse text-[14px]">
        <thead>
          <tr>
            <th className="border-line border-b px-3.5 py-3 text-left font-semibold text-[12px] text-ink-3">
              {t('notifyEvent')}
            </th>
            {columns.map((column) => (
              <th
                key={column.id}
                className="border-line border-b px-3.5 py-3 text-center font-semibold text-[12px] text-ink-3"
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {NOTIFICATION_EVENTS.map((event) => (
            <tr key={event}>
              <td className="border-line border-t px-3.5 py-3 text-left text-ink">
                {t(`notifyEvent_${event}`)}
                {t(`notifyEventNote_${event}`, { defaultValue: '' }) ? (
                  <small className="mt-0.5 block text-[12px] text-ink-3">{t(`notifyEventNote_${event}`)}</small>
                ) : null}
              </td>
              {columns.map((column) => {
                const applicable = column.id !== NOTIFICATION_REQUESTER_TARGET || isMemberEventKey(event)
                const checked = targets(event).includes(column.id)
                return (
                  <td key={column.id} className="border-line border-t px-3.5 py-3 text-center">
                    {applicable ? (
                      <MatrixCheck
                        checked={checked}
                        disabled={!routes || toggle.isPending}
                        label={t('notifyCellLabel', { event: t(`notifyEvent_${event}`), target: column.label })}
                        onToggle={() => toggle.mutate({ event, target: column.id, enabled: !checked })}
                      />
                    ) : (
                      <span className="text-ink-3" title={t('notifyAdminOnly')}>
                        –
                      </span>
                    )}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function ChannelDialog({
  channel,
  onClose,
  onProRequired,
}: {
  channel: NotificationChannel | null
  onClose: () => void
  onProRequired: (error: unknown) => boolean
}) {
  const { t, i18n } = useTranslation()
  const kindName = useKindName()
  const queryClient = useQueryClient()
  const [kind, setKind] = useState<NotificationChannelKind | null>(channel?.kind ?? null)
  const [label, setLabel] = useState(channel?.label ?? '')
  const [config, setConfig] = useState<NotificationChannelConfig>(
    channel ? editableConfig(channel.kind, channel.config) : {},
  )
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.notifications.channels }),
      queryClient.invalidateQueries({ queryKey: queryKeys.notifications.routes }),
    ])

  const save = useMutation({
    mutationFn: async () => {
      if (!kind) throw new Error(t('notifyChooseKind'))
      const name = label.trim() || kindName(kind)
      if (channel) return updateNotificationChannel(channel.id, { label: name, config })
      return createNotificationChannel({ kind, label: name, config, language: notificationLanguage(i18n.language) })
    },
    onSuccess: async () => {
      await refresh()
      toast.success(channel ? t('notifyChannelSaved') : t('notifyChannelAdded'))
      onClose()
    },
    onError: (error) => {
      if (onProRequired(error)) onClose()
      else toast.error(error instanceof Error ? error.message : t('notifySaveFailed'))
    },
  })

  function submit(event: FormEvent) {
    event.preventDefault()
    save.mutate()
  }

  return (
    <Dialog open onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent className="sm:max-w-lg">
        {kind ? (
          <form noValidate onSubmit={submit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>
                {channel ? t('notifyEditChannel') : t('notifyAddKind', { kind: kindName(kind) })}
              </DialogTitle>
              <DialogDescription>{t(`notifyKindLead_${kind}`)}</DialogDescription>
            </DialogHeader>
            <Field>
              <FieldLabel htmlFor="channel-label">{t('notifyChannelName')}</FieldLabel>
              <Input
                id="channel-label"
                value={label}
                placeholder={t('notifyChannelNamePlaceholder')}
                onChange={(event) => setLabel(event.target.value)}
              />
            </Field>
            <ChannelFields
              kind={kind}
              config={config}
              stored={channel?.config}
              onChange={setConfig}
              idPrefix="channel"
            />
            {channel?.config.secret ? (
              <WebhookSecret hint={channel.config.secret} reveal={() => getNotificationWebhookSecret(channel.id)} />
            ) : null}
            {kind === 'webhook' && !channel ? (
              <p className="text-[13px] text-ink-3">{t('notifyWebhookSecretLater')}</p>
            ) : null}
            <DialogFooter className="gap-2 sm:justify-between">
              {channel ? (
                <ConfirmDeleteButton
                  label={t('notifyRemoveChannel')}
                  title={t('notifyRemoveChannelTitle', { name: channel.label })}
                  description={t('notifyRemoveChannelLead')}
                  onConfirm={async () => {
                    await deleteNotificationChannel(channel.id)
                    await refresh()
                    onClose()
                  }}
                />
              ) : (
                <Button type="button" variant="ghost" onClick={() => setKind(null)}>
                  {t('back')}
                </Button>
              )}
              <Button type="submit" disabled={save.isPending || !channelComplete(kind, config, channel?.config)}>
                {save.isPending ? <LoaderCircle className="animate-spin" data-icon="inline-start" /> : null}
                {channel ? t('save') : t('notifyAddChannel')}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{t('notifyAddChannel')}</DialogTitle>
              <DialogDescription>{t('notifyChooseKind')}</DialogDescription>
            </DialogHeader>
            <KindPicker onPick={setKind} />
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
