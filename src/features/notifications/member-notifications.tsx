import {
  MEMBER_NOTIFICATION_EVENTS,
  type MemberNotificationEvent,
  type MemberNotificationSettings,
  type NotificationChannelConfig,
  type NotificationChannelKind,
} from '@shared/types/notifications'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Bell, LoaderCircle } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useAuth } from '@/app/providers/auth'
import { Row, SettingsCard } from '@/features/account/account-settings'
import {
  deleteMemberNotifications,
  getMemberNotifications,
  getMemberNotificationWebhookSecret,
  setMemberNotifications,
  testMemberNotifications,
} from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import {
  CHANNEL_KINDS,
  ChannelFields,
  ChannelStatus,
  channelComplete,
  channelTarget,
  editableConfig,
  KindPicker,
  notificationLanguage,
  useKindName,
  useTestChannel,
  WebhookSecret,
} from './channel-form'

const quietButton =
  'inline-flex h-[30px] items-center gap-1.5 whitespace-nowrap rounded-[7px] bg-glass-hover px-2.5 font-semibold text-[13px] text-ink transition-colors hover:bg-ink/20 disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-3.5'

export function NotificationSettings() {
  const { t } = useTranslation()
  const kindName = useKindName()
  const queryClient = useQueryClient()
  const settings = useQuery({ queryKey: queryKeys.notifications.mine, queryFn: getMemberNotifications })
  const [dialog, setDialog] = useState<'bind' | 'events' | null>(null)
  const test = useTestChannel(testMemberNotifications, queryKeys.notifications.mine)
  const unbind = useMutation({
    mutationFn: deleteMemberNotifications,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.notifications.mine })
      toast.success(t('notifyUnbound'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('notifySaveFailed')),
  })
  const channel = settings.data?.channel ?? null
  const events = settings.data?.events ?? []

  return (
    <SettingsCard>
      {settings.isPending ? (
        <Row icon={<Bell />} title={t('loading')} />
      ) : channel ? (
        <>
          <Row
            icon={CHANNEL_KINDS[channel.kind].icon}
            title={kindName(channel.kind)}
            actions={
              <>
                <button type="button" className={quietButton} disabled={test.isPending} onClick={() => test.mutate()}>
                  {test.isPending ? <LoaderCircle className="animate-spin" /> : null}
                  {t('notifySendTest')}
                </button>
                <button type="button" className={quietButton} onClick={() => setDialog('bind')}>
                  {t('edit')}
                </button>
                <button
                  type="button"
                  className={quietButton}
                  disabled={unbind.isPending}
                  onClick={() => unbind.mutate()}
                >
                  {t('notifyUnbind')}
                </button>
              </>
            }
          >
            <span className="inline-flex flex-wrap items-center gap-x-2">
              <span>{t('notifyBoundTo', { target: channelTarget(channel) })}</span>
              {channel.lastError || channel.lastSentAt ? <ChannelStatus channel={channel} /> : null}
            </span>
          </Row>
          <Row
            title={t('notifyTellMe')}
            actions={
              <button type="button" className={quietButton} onClick={() => setDialog('events')}>
                {t('notifyChoose')}
              </button>
            }
          >
            {events.length ? events.map((event) => t(`notifyEvent_${event}`)).join(' · ') : t('notifyNothing')}
          </Row>
        </>
      ) : (
        <Row
          icon={<Bell />}
          title={t('notifyNotBound')}
          actions={
            <button type="button" className={quietButton} onClick={() => setDialog('bind')}>
              {t('notifyBind')}
            </button>
          }
        >
          {t('notifyNotBoundLead')}
        </Row>
      )}
      {dialog === 'bind' && settings.data ? (
        <BindDialog settings={settings.data} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'events' && settings.data?.channel ? (
        <EventsDialog settings={settings.data} onClose={() => setDialog(null)} />
      ) : null}
    </SettingsCard>
  )
}

function useSaveMine(onDone: () => void) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: setMemberNotifications,
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.notifications.mine, next)
      toast.success(t('notifyChannelSaved'))
      onDone()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('notifySaveFailed')),
  })
}

function BindDialog({ settings, onClose }: { settings: MemberNotificationSettings; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const { user } = useAuth()
  const kindName = useKindName()
  const current = settings.channel
  const [kind, setKind] = useState<NotificationChannelKind | null>(current?.kind ?? null)
  const [config, setConfig] = useState<NotificationChannelConfig>(
    current ? editableConfig(current.kind, current.config) : {},
  )
  const stored = current && current.kind === kind ? current.config : undefined
  const save = useSaveMine(onClose)

  function pick(next: NotificationChannelKind) {
    setKind(next)
    setConfig(next === 'email' && user.email ? { email: user.email } : {})
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!kind) return
    save.mutate({ kind, config, language: notificationLanguage(i18n.language), events: settings.events })
  }

  return (
    <Dialog open onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent className="sm:max-w-lg">
        {kind ? (
          <form noValidate onSubmit={submit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>{t('notifyBindKind', { kind: kindName(kind) })}</DialogTitle>
              <DialogDescription>{t(`notifyKindLead_${kind}`)}</DialogDescription>
            </DialogHeader>
            <ChannelFields kind={kind} config={config} stored={stored} onChange={setConfig} idPrefix="my-channel" />
            {kind === 'webhook' && stored?.secret ? (
              <WebhookSecret hint={stored.secret} reveal={getMemberNotificationWebhookSecret} />
            ) : null}
            <DialogFooter className="gap-2 sm:justify-between">
              <Button type="button" variant="ghost" onClick={() => setKind(null)}>
                {t('notifyOtherKind')}
              </Button>
              <Button type="submit" disabled={save.isPending || !channelComplete(kind, config, stored)}>
                {save.isPending ? <LoaderCircle className="animate-spin" data-icon="inline-start" /> : null}
                {t('notifyBind')}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{t('notifyBind')}</DialogTitle>
              <DialogDescription>{t('notifyChooseKind')}</DialogDescription>
            </DialogHeader>
            <KindPicker onPick={pick} />
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function EventsDialog({ settings, onClose }: { settings: MemberNotificationSettings; onClose: () => void }) {
  const { t } = useTranslation()
  const [chosen, setChosen] = useState<MemberNotificationEvent[]>(settings.events)
  const save = useSaveMine(onClose)
  const channel = settings.channel
  if (!channel) return null

  return (
    <Dialog open onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent className="sm:max-w-md">
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            save.mutate({ kind: channel.kind, config: {}, language: channel.language, events: chosen })
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('notifyTellMe')}</DialogTitle>
            <DialogDescription>{t('notifyTellMeLead')}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-1">
            {MEMBER_NOTIFICATION_EVENTS.map((event) => {
              const on = chosen.includes(event)
              return (
                <label
                  key={event}
                  className={cn(
                    'flex cursor-pointer items-center gap-3 rounded-[10px] px-3 py-2.5 text-[15px] text-ink transition-colors hover:bg-glass',
                    on && 'bg-glass',
                  )}
                >
                  <input
                    type="checkbox"
                    className="size-4 accent-brand"
                    checked={on}
                    onChange={() => setChosen(on ? chosen.filter((item) => item !== event) : [...chosen, event])}
                  />
                  {t(`notifyEvent_${event}`)}
                </label>
              )
            })}
          </div>
          <DialogFooter>
            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? <LoaderCircle className="animate-spin" data-icon="inline-start" /> : null}
              {t('save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
