import {
  AUDIOBOOK_FORMATS,
  type AudiobookFormat,
  EBOOK_FORMATS,
  type EbookFormat,
  type FulfilmentRules,
  MUSIC_FORMATS,
  type MusicFormat,
  RETRY_INTERVALS,
  SUBTITLE_PREFERENCES,
  type UpgradeCeilings,
  VIDEO_TIERS,
  type VideoTier,
} from '@shared/fulfilment-rules'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Check, CircleAlert, LoaderCircle, Plus, X } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { adminButtonLightClass } from '@/features/admin/admin-ui'
import { useProGate } from '@/features/license/pro-gate'
import { getFulfilmentRules, saveFulfilmentRules } from '@/shared/api'
import { fulfilmentRulesKey } from '@/shared/lib/hooks/use-fulfilment-rules'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import { Input } from '@/shared/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/shared/ui/select'
import { Skeleton } from '@/shared/ui/skeleton'
import { Switch } from '@/shared/ui/switch'

type Translate = (key: string, options?: Record<string, unknown>) => string
type RulesKind = 'video' | 'music' | 'book'

const rulesKey = fulfilmentRulesKey
const SEEDERS = [0, 1, 3, 5, 10, 20, 50]
const SIZES = [4, 8, 15, 30, 60, null] as const
const MAX_VIDEO_TIERS = 3
const MAX_MUSIC_FORMATS = 2
const MAX_EBOOK_FORMATS = 2

export function RulesTab() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const saved = useQuery({ queryKey: rulesKey, queryFn: getFulfilmentRules })
  const [draft, setDraft] = useState<FulfilmentRules | null>(null)
  const [infoKind, setInfoKind] = useState<RulesKind | null>(null)
  const gate = useProGate()
  const save = useMutation({
    mutationFn: saveFulfilmentRules,
    onSuccess: (next) => {
      queryClient.setQueryData(rulesKey, next)
      setDraft(next)
      toast.success(t('rulesSaved'))
    },
    onError: (error) => {
      if (gate.explains(error)) setDraft(saved.data ?? null)
      else toast.error(error instanceof Error ? error.message : t('rulesSaveFailed'))
    },
  })

  useEffect(() => {
    if (saved.data && !draft) setDraft(saved.data)
  }, [saved.data, draft])

  if (saved.error) {
    return (
      <main className="mx-auto w-full max-w-[1180px] px-4 pt-4 sm:px-6 lg:px-8">
        <p role="alert" className="text-danger">
          {saved.error instanceof Error ? saved.error.message : t('rulesLoadFailed')}
        </p>
      </main>
    )
  }
  if (!draft) {
    return (
      <main className="mx-auto grid w-full max-w-[1180px] gap-4 px-4 pt-4 sm:px-6 lg:px-8">
        <Skeleton className="h-52 rounded-2xl" />
        <Skeleton className="h-40 rounded-2xl" />
      </main>
    )
  }

  const dirty = Boolean(saved.data) && JSON.stringify(draft) !== JSON.stringify(saved.data)
  const video = draft.video
  const setVideo = (patch: Partial<FulfilmentRules['video']>) => setDraft({ ...draft, video: { ...video, ...patch } })
  const setMusic = (patch: Partial<FulfilmentRules['music']>) =>
    setDraft({ ...draft, music: { ...draft.music, ...patch } })
  const setBook = (patch: Partial<FulfilmentRules['book']>) => setDraft({ ...draft, book: { ...draft.book, ...patch } })
  const setAutomation = (patch: Partial<FulfilmentRules['automation']>) =>
    setDraft({ ...draft, automation: { ...draft.automation, ...patch } })

  return (
    <main className="mx-auto flex w-full min-w-0 max-w-[1180px] flex-col gap-9 px-4 pt-5 pb-24 sm:px-6 lg:px-8">
      {gate.dialog}

      <section aria-label={t('rulesGroupGeneral')} className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="font-bold text-[19px] text-ink tracking-[-0.01em]">{t('rulesGroupGeneral')}</h3>
          <p className="text-[13px] text-ink-3">{t('rulesGeneralHint')}</p>
        </div>
        <div className="rounded-2xl border border-line bg-ground-raise/70 p-4 sm:p-5">
          <div className="grid gap-x-10 gap-y-5 lg:grid-cols-2 lg:items-start">
            <RulesColumn>
              <RulesGroup title={t('rulesGroupRetry')}>
                <SettingRow label={t('rulesTokenRetry')}>
                  <SelectRow
                    label={t('rulesTokenRetry')}
                    value={draft.automation.retryEvery}
                    options={RETRY_INTERVALS.map((value) => ({ value, label: t(`rulesRetry_${value}`) }))}
                    onChange={(value) =>
                      setAutomation({ retryEvery: value as FulfilmentRules['automation']['retryEvery'] })
                    }
                  />
                </SettingRow>
              </RulesGroup>
            </RulesColumn>
            <RulesColumn>
              <RulesGroup title={t('rulesGroupLibrary')}>
                <SettingRow label={t('rulesTokenUpgrade')} hint={t('rulesUpgradeHint')}>
                  <Switch
                    aria-label={t('rulesTokenUpgrade')}
                    checked={draft.automation.upgrade}
                    onCheckedChange={(next) => {
                      if (next && !gate.allowsFeature('autoUpgrade')) return
                      setAutomation({ upgrade: next })
                    }}
                  />
                </SettingRow>
              </RulesGroup>
            </RulesColumn>
          </div>
        </div>
      </section>

      <RulesSection
        title={t('rulesVideo')}
        hint={t('rulesVideoHint')}
        action={
          <InfoButton label={t('rulesInfoOf', { section: t('rulesVideo') })} onClick={() => setInfoKind('video')} />
        }
      >
        <RulesColumn>
          <RulesGroup title={t('rulesGroupQuality')}>
            <SettingRow label={t('rulesPriorityLabel')} hint={t('rulesPriorityHint')}>
              <PriorityList
                labels={[t('rulesTokenTier0'), t('rulesTokenTier1'), t('rulesTokenTier2')]}
                value={videoTiers(video)}
                options={VIDEO_TIERS.map((tier) => ({ value: tier, label: t(`rulesTier_${tier}`) }))}
                max={MAX_VIDEO_TIERS}
                addLabel={t('rulesPriorityAdd')}
                onChange={(tiers) => setVideo({ tiers: tiers as FulfilmentRules['video']['tiers'] })}
              />
            </SettingRow>
            <SettingRow label={t('rulesTokenPlayable')}>
              <SelectRow
                label={t('rulesTokenPlayable')}
                value={video.preferBrowserPlayable ? 'yes' : 'no'}
                options={[
                  { value: 'yes', label: t('rulesPlayableFirst') },
                  { value: 'no', label: t('rulesPlayableAny') },
                ]}
                onChange={(value) => setVideo({ preferBrowserPlayable: value === 'yes' })}
              />
            </SettingRow>
          </RulesGroup>
          <RulesGroup title={t('rulesGroupFilters')}>
            <SettingRow label={t('rulesTokenSeeders')}>
              <SelectRow
                label={t('rulesTokenSeeders')}
                value={String(video.minSeeders)}
                options={SEEDERS.map((value) => ({ value: String(value), label: t('rulesSeeders', { count: value }) }))}
                onChange={(value) => setVideo({ minSeeders: Number(value) })}
              />
            </SettingRow>
            <SettingRow label={t('rulesTokenSize')}>
              <SelectRow
                label={t('rulesTokenSize')}
                value={video.maxSizeGb === null ? 'any' : String(video.maxSizeGb)}
                options={SIZES.map((value) => ({
                  value: value === null ? 'any' : String(value),
                  label: value === null ? t('rulesSizeAny') : `${value} GB`,
                }))}
                onChange={(value) => setVideo({ maxSizeGb: value === 'any' ? null : Number(value) })}
              />
            </SettingRow>
            <SettingRow label={t('rulesTokenExcluded')} hint={t('rulesExcludedHint')}>
              <ExcludedWordsInput
                label={t('rulesTokenExcluded')}
                words={video.excludedWords}
                separator={t('rulesWordSeparator')}
                onChange={(excludedWords) => setVideo({ excludedWords })}
              />
            </SettingRow>
          </RulesGroup>
        </RulesColumn>

        <RulesColumn>
          <RulesGroup title={t('rulesGroupLanguage')}>
            <SettingRow label={t('rulesTokenAudio')}>
              <SelectRow
                label={t('rulesTokenAudio')}
                value={video.audio}
                options={[
                  { value: 'original', label: t('rulesAudioOriginal') },
                  { value: 'any', label: t('rulesAudioAny') },
                ]}
                onChange={(value) => setVideo({ audio: value as FulfilmentRules['video']['audio'] })}
              />
            </SettingRow>
            <SettingRow label={t('rulesTokenSubtitles')}>
              <SelectRow
                label={t('rulesTokenSubtitles')}
                value={video.subtitles}
                options={SUBTITLE_PREFERENCES.map((value) => ({ value, label: t(`rulesSubtitles_${value}`) }))}
                onChange={(value) => setVideo({ subtitles: value as FulfilmentRules['video']['subtitles'] })}
              />
            </SettingRow>
          </RulesGroup>
          <RulesGroup title={t('rulesGroupLibrary')}>
            <CeilingSettings
              kind="video"
              rules={draft}
              t={t}
              onChange={(upgradeCeiling) => setAutomation({ upgradeCeiling })}
            />
          </RulesGroup>
        </RulesColumn>
      </RulesSection>

      <RulesSection
        title={t('rulesMusic')}
        hint={t('rulesMusicHint')}
        action={
          <InfoButton label={t('rulesInfoOf', { section: t('rulesMusic') })} onClick={() => setInfoKind('music')} />
        }
      >
        <RulesColumn>
          <RulesGroup title={t('rulesGroupFormats')}>
            <SettingRow label={t('rulesPriorityLabel')} hint={t('rulesPriorityHint')}>
              <PriorityList
                labels={[t('rulesTokenFormat0'), t('rulesTokenFormat1')]}
                value={musicFormats(draft.music)}
                options={MUSIC_FORMATS.map((format) => ({ value: format, label: t(`rulesMusic_${format}`) }))}
                max={MAX_MUSIC_FORMATS}
                addLabel={t('rulesPriorityAdd')}
                onChange={(formats) => setMusic({ formats: formats as FulfilmentRules['music']['formats'] })}
              />
            </SettingRow>
          </RulesGroup>
        </RulesColumn>
        <RulesColumn>
          <RulesGroup title={t('rulesGroupFilters')}>
            <SettingRow label={t('rulesTokenSeeders')}>
              <SelectRow
                label={t('rulesTokenSeeders')}
                value={String(draft.music.minSeeders)}
                options={SEEDERS.map((value) => ({ value: String(value), label: t('rulesSeeders', { count: value }) }))}
                onChange={(value) => setMusic({ minSeeders: Number(value) })}
              />
            </SettingRow>
          </RulesGroup>
          <RulesGroup title={t('rulesGroupLibrary')}>
            <CeilingSettings
              kind="music"
              rules={draft}
              t={t}
              onChange={(upgradeCeiling) => setAutomation({ upgradeCeiling })}
            />
          </RulesGroup>
        </RulesColumn>
      </RulesSection>

      <RulesSection
        title={t('rulesBooks')}
        hint={t('rulesBookHint')}
        action={
          <InfoButton label={t('rulesInfoOf', { section: t('rulesBooks') })} onClick={() => setInfoKind('book')} />
        }
      >
        <RulesColumn>
          <RulesGroup title={t('rulesGroupFormats')}>
            <SettingRow label={t('rulesPriorityLabel')} hint={t('rulesPriorityHint')}>
              <PriorityList
                labels={[t('rulesTokenEbook0'), t('rulesTokenEbook1')]}
                value={ebookFormats(draft.book)}
                options={EBOOK_FORMATS.map((format) => ({ value: format, label: format.toUpperCase() }))}
                max={MAX_EBOOK_FORMATS}
                addLabel={t('rulesPriorityAdd')}
                onChange={(formats) => setBook({ ebookFormats: formats as FulfilmentRules['book']['ebookFormats'] })}
              />
            </SettingRow>
          </RulesGroup>
        </RulesColumn>
        <RulesColumn>
          <RulesGroup title={t('rulesGroupAudiobook')}>
            <SettingRow label={t('rulesTokenAudiobook')}>
              <SelectRow
                label={t('rulesTokenAudiobook')}
                value={draft.book.audiobookFormat}
                options={AUDIOBOOK_FORMATS.map((format) => ({ value: format, label: t(`rulesAudiobook_${format}`) }))}
                onChange={(value) => setBook({ audiobookFormat: value as AudiobookFormat })}
              />
            </SettingRow>
          </RulesGroup>
          <RulesGroup title={t('rulesGroupLibrary')}>
            <CeilingSettings
              kind="book"
              rules={draft}
              t={t}
              onChange={(upgradeCeiling) => setAutomation({ upgradeCeiling })}
            />
          </RulesGroup>
        </RulesColumn>
      </RulesSection>

      {infoKind ? (
        <Dialog open onOpenChange={() => setInfoKind(null)}>
          <DialogContent className="sm:max-w-[520px]">
            <DialogHeader>
              <DialogTitle>
                {infoKind === 'video'
                  ? t('rulesInfoTitle')
                  : t('rulesSentenceTitle', { section: sectionTitle(infoKind, t) })}
              </DialogTitle>
              <DialogDescription>
                {infoKind === 'video' ? t('rulesInfoHint') : t('rulesSentenceHint')}
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <h4 className="font-semibold text-[12.5px] text-ink-2">{t('rulesSummaryLabel')}</h4>
                <p className="text-[13px] text-ink-2 leading-relaxed">
                  <RuleSummary text={t(summaryKey(infoKind))} values={summaryValues(infoKind, draft, t)} />
                </p>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}

      {dirty ? (
        <div className="sticky bottom-[calc(1.25rem+var(--tab-bar))] z-20 mx-auto flex w-fit items-center gap-2.5 rounded-full border border-line bg-ground/95 py-2 pr-2 pl-4 shadow-[0_10px_30px_color-mix(in_srgb,var(--shadow)_18%,transparent)] backdrop-blur-xl">
          <span className="size-2 shrink-0 rounded-full bg-in-flight" aria-hidden="true" />
          <span className="text-[13px] text-ink-2">{t('rulesDirtyHint')}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={save.isPending}
            onClick={() => setDraft(saved.data ?? null)}
          >
            {t('rulesDiscard')}
          </Button>
          <button
            type="button"
            className={adminButtonLightClass}
            disabled={save.isPending}
            onClick={() => save.mutate(draft)}
          >
            {save.isPending ? <LoaderCircle className="animate-spin" /> : <Check />}
            {t('rulesSave')}
          </button>
        </div>
      ) : null}
    </main>
  )
}

function CeilingSettings({
  kind,
  rules,
  t,
  onChange,
}: {
  kind: RulesKind
  rules: FulfilmentRules
  t: Translate
  onChange: (ceilings: UpgradeCeilings) => void
}) {
  const ceilings = rules.automation.upgradeCeiling
  const disabled = !rules.automation.upgrade

  if (kind === 'video') {
    return (
      <SettingRow label={t('rulesTokenCeiling')}>
        <SelectRow
          label={t('rulesTokenCeiling')}
          value={ceilings.video}
          disabled={disabled}
          options={VIDEO_TIERS.map((tier) => ({ value: tier, label: t(`rulesTier_${tier}`) }))}
          onChange={(value) => onChange({ ...ceilings, video: value as VideoTier })}
        />
      </SettingRow>
    )
  }

  if (kind === 'music') {
    return (
      <SettingRow label={t('rulesCeilingMusic')}>
        <SelectRow
          label={t('rulesCeilingMusic')}
          value={ceilings.music}
          disabled={disabled}
          options={MUSIC_FORMATS.map((format) => ({ value: format, label: t(`rulesMusic_${format}`) }))}
          onChange={(value) => onChange({ ...ceilings, music: value as MusicFormat })}
        />
      </SettingRow>
    )
  }

  return (
    <>
      <SettingRow label={t('rulesCeilingEbook')}>
        <SelectRow
          label={t('rulesCeilingEbook')}
          value={ceilings.ebook}
          disabled={disabled}
          options={EBOOK_FORMATS.map((format) => ({ value: format, label: format.toUpperCase() }))}
          onChange={(value) => onChange({ ...ceilings, ebook: value as EbookFormat })}
        />
      </SettingRow>
      <SettingRow label={t('rulesCeilingAudiobook')}>
        <SelectRow
          label={t('rulesCeilingAudiobook')}
          value={ceilings.audiobook}
          disabled={disabled}
          options={AUDIOBOOK_FORMATS.map((format) => ({ value: format, label: t(`rulesAudiobook_${format}`) }))}
          onChange={(value) => onChange({ ...ceilings, audiobook: value as AudiobookFormat })}
        />
      </SettingRow>
    </>
  )
}

function RulesSection({
  title,
  hint,
  action,
  children,
}: {
  title: string
  hint: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="font-bold text-[19px] text-ink tracking-[-0.01em]">{title}</h3>
          <p className="text-[13px] text-ink-3">{hint}</p>
        </div>
        {action}
      </div>
      <div className="rounded-2xl border border-line bg-ground-raise/70 p-4 sm:p-5">
        <div className="grid gap-x-10 gap-y-5 lg:grid-cols-2 lg:items-start">{children}</div>
      </div>
    </section>
  )
}

function InfoButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="grid size-8 shrink-0 place-items-center rounded-full border border-line bg-ground text-ink-3 transition-colors hover:bg-glass-hover hover:text-ink"
    >
      <CircleAlert className="size-4" aria-hidden="true" />
    </button>
  )
}

function RulesGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-2 border-line/60 border-t pt-4 first:border-t-0 first:pt-0">
      <h4 className="font-semibold text-[12.5px] text-ink-2">{title}</h4>
      {children}
    </div>
  )
}

function RulesColumn({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-5">{children}</div>
}

function SettingRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5 sm:grid-cols-[72px_minmax(0,1fr)] sm:items-start sm:gap-4">
      <span className="pt-2 font-medium text-[13px] text-ink-3">{label}</span>
      <div className="min-w-0">
        {children}
        {hint ? <p className="mt-1 text-[12px] text-ink-3">{hint}</p> : null}
      </div>
    </div>
  )
}

function SelectRow({
  label,
  value,
  options,
  disabled,
  width = 'w-[200px]',
  onChange,
}: {
  label: string
  value: string
  options: Array<{ value: string; label: string }>
  disabled?: boolean
  width?: string
  onChange: (value: string) => void
}) {
  return (
    <Select items={options} value={value} onValueChange={(next) => onChange(next ?? value)} disabled={disabled}>
      <SelectTrigger aria-label={label} className={cn('h-9', width)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false}>
        <SelectGroup>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}

function PriorityList<T extends string>({
  labels,
  value,
  options,
  max,
  addLabel,
  onChange,
}: {
  labels: string[]
  value: readonly T[]
  options: Array<{ value: T; label: string }>
  max: number
  addLabel: string
  onChange: (value: T[]) => void
}) {
  const { t } = useTranslation()
  const remaining = options.filter((option) => !value.includes(option.value))

  function move(from: number, to: number) {
    if (to < 0 || to >= value.length) return
    const next = [...value]
    const [item] = next.splice(from, 1)
    next.splice(to, 0, item as T)
    onChange(next)
  }

  function replaceAt(index: number, next: T) {
    const previous = value[index]
    const other = value.indexOf(next)
    const list = [...value]
    list[index] = next
    if (other >= 0 && other !== index && previous) list[other] = previous
    onChange(list)
  }

  return (
    <div className="flex flex-col gap-1.5">
      {value.map((item, index) => (
        <div key={item} className="flex items-center gap-1.5">
          <span className="grid size-6 shrink-0 place-items-center rounded-[7px] bg-ground font-semibold text-[11.5px] text-ink-3 tabular-nums ring-1 ring-line">
            {index + 1}
          </span>
          <div className="w-[160px] shrink-0">
            <SelectRow
              label={labels[index] ?? `${index + 1}`}
              value={item}
              width="w-full"
              options={options.map((option) => ({ value: option.value, label: option.label }))}
              onChange={(next) => replaceAt(index, next as T)}
            />
          </div>
          <span className="ml-1.5 flex items-center gap-0.5">
            <IconButton
              label={t('rulesMoveUp')}
              disabled={index === 0}
              onClick={() => move(index, index - 1)}
              icon={<ArrowUp />}
            />
            <IconButton
              label={t('rulesMoveDown')}
              disabled={index === value.length - 1}
              onClick={() => move(index, index + 1)}
              icon={<ArrowDown />}
            />
            <IconButton
              label={t('rulesRemove')}
              disabled={value.length <= 1}
              onClick={() => onChange(value.filter((_, position) => position !== index))}
              icon={<X />}
            />
          </span>
        </div>
      ))}
      {value.length < max && remaining.length > 0 ? (
        <button
          type="button"
          onClick={() => onChange([...value, remaining[0].value])}
          className="mt-0.5 ml-7 inline-flex w-fit items-center gap-1.5 rounded-[8px] px-2 py-1 font-medium text-[12.5px] text-ink-2 transition-colors hover:bg-glass-hover hover:text-ink"
        >
          <Plus className="size-3.5" aria-hidden="true" />
          {addLabel}
        </button>
      ) : null}
    </div>
  )
}

function IconButton({
  label,
  disabled,
  onClick,
  icon,
}: {
  label: string
  disabled?: boolean
  onClick: () => void
  icon: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="grid size-[26px] place-items-center rounded-[7px] text-ink-3 transition-colors hover:bg-glass-hover hover:text-ink disabled:pointer-events-none disabled:opacity-25 [&_svg]:size-3.5"
    >
      {icon}
    </button>
  )
}

function ExcludedWordsInput({
  label,
  words,
  separator,
  onChange,
}: {
  label: string
  words: string[]
  separator: string
  onChange: (words: string[]) => void
}) {
  const [draft, setDraft] = useState(words.join(separator))
  useEffect(() => setDraft(words.join(separator)), [words, separator])
  function commit() {
    const next = draft
      .split(/[,，、\s]+/)
      .map((word) => word.trim())
      .filter(Boolean)
    if (next.join('|') !== words.join('|')) onChange(next)
  }
  return (
    <Input
      aria-label={label}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') commit()
      }}
      className="h-9 w-[160px] max-w-full"
    />
  )
}

function RuleSummary({ text, values }: { text: string; values: Record<string, string> }) {
  const parts = text.split(/\[(\w+)\]/)
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: sentence parts are positional
          <b key={index} className="font-semibold text-ink">
            {values[part] ?? part}
          </b>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: sentence parts are positional
          <span key={index}>{part}</span>
        ),
      )}
    </>
  )
}

function sectionTitle(kind: RulesKind, t: Translate): string {
  if (kind === 'video') return t('rulesVideo')
  if (kind === 'music') return t('rulesMusic')
  return t('rulesBooks')
}

function summaryKey(kind: RulesKind) {
  if (kind === 'video') return 'rulesVideoSentence'
  if (kind === 'music') return 'rulesMusicSentence'
  return 'rulesBookSentence'
}

function summaryValues(kind: RulesKind, rules: FulfilmentRules, t: Translate): Record<string, string> {
  if (kind === 'video') return videoSummaryValues(rules.video, rules.automation, t)
  if (kind === 'music') return musicSummaryValues(rules.music, t)
  return bookSummaryValues(rules.book, t)
}

function videoTiers(video: FulfilmentRules['video']): VideoTier[] {
  return video.tiers.filter((tier): tier is VideoTier => Boolean(tier))
}

function musicFormats(music: FulfilmentRules['music']): MusicFormat[] {
  return music.formats.filter((format): format is MusicFormat => Boolean(format))
}

function ebookFormats(book: FulfilmentRules['book']): EbookFormat[] {
  return book.ebookFormats.filter((format): format is EbookFormat => Boolean(format))
}

function videoSummaryValues(
  video: FulfilmentRules['video'],
  automation: FulfilmentRules['automation'],
  t: Translate,
): Record<string, string> {
  const tiers = videoTiers(video)
  const tierLabel = (index: number) => (tiers[index] ? t(`rulesTier_${tiers[index]}`) : t('rulesTierNone'))
  return {
    tier0: tierLabel(0),
    tier1: tierLabel(1),
    tier2: tierLabel(2),
    playable: video.preferBrowserPlayable ? t('rulesPlayableFirst') : t('rulesPlayableAny'),
    seeders: t('rulesSeeders', { count: video.minSeeders }),
    size: video.maxSizeGb === null ? t('rulesSizeAny') : `${video.maxSizeGb} GB`,
    audio: video.audio === 'original' ? t('rulesAudioOriginal') : t('rulesAudioAny'),
    subtitles: t(`rulesSubtitles_${video.subtitles}`),
    excluded: video.excludedWords.join(t('rulesWordSeparator')) || t('rulesTierNone'),
    upgrade: automation.upgrade ? t('rulesUpgradeReplace') : t('rulesUpgradeNever'),
    ceiling: t(`rulesTier_${automation.upgradeCeiling.video}`),
    retry: t(`rulesRetry_${automation.retryEvery}`),
  }
}

function musicSummaryValues(music: FulfilmentRules['music'], t: Translate): Record<string, string> {
  const formats = musicFormats(music)
  return {
    format0: t(`rulesMusic_${formats[0]}`),
    format1: formats[1] ? t(`rulesMusic_${formats[1]}`) : t('rulesTierNone'),
    seeders: t('rulesSeeders', { count: music.minSeeders }),
  }
}

function bookSummaryValues(book: FulfilmentRules['book'], t: Translate): Record<string, string> {
  const formats = ebookFormats(book)
  return {
    ebook0: formats[0].toUpperCase(),
    ebook1: formats[1] ? formats[1].toUpperCase() : t('rulesTierNone'),
    audiobook: t(`rulesAudiobook_${book.audiobookFormat}`),
  }
}
