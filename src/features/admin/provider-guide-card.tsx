import { Copy, ExternalLink } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { getStoragePreset, type StoragePresetId } from './storage-presets'

const guideConfig: Partial<
  Record<
    StoragePresetId,
    {
      titleKey: string
      consoleLabelKey?: string
      secondaryLabelKey?: string
      steps: readonly string[]
    }
  >
> = {
  '115': {
    titleKey: 'storageWizard115GuideTitle',
    consoleLabelKey: 'storageWizard115ConsoleLink',
    steps: ['storageWizard115GuideStep1', 'storageWizard115GuideStep2', 'storageWizard115GuideStep3'],
  },
  baidu: {
    titleKey: 'storageWizardBaiduGuideTitle',
    consoleLabelKey: 'storageWizardBaiduConsoleLink',
    steps: ['storageWizardBaiduGuideStep1', 'storageWizardBaiduGuideStep2', 'storageWizardBaiduGuideStep3'],
    secondaryLabelKey: 'storageWizardBaiduDocsLink',
  },
  '123pan': {
    titleKey: 'storageWizard123GuideTitle',
    consoleLabelKey: 'storageWizard123ConsoleLink',
    steps: ['storageWizard123GuideStep1', 'storageWizard123GuideStep2', 'storageWizard123GuideStep3'],
  },
  guangya: {
    titleKey: 'storageWizardGuangyaGuideTitle',
    consoleLabelKey: 'storageWizardGuangyaConsoleLink',
    steps: ['storageWizardGuangyaGuideStep1', 'storageWizardGuangyaGuideStep2', 'storageWizardGuangyaGuideStep3'],
  },
  mobile: {
    titleKey: 'storageWizardMobileGuideTitle',
    consoleLabelKey: 'storageWizardMobileConsoleLink',
    steps: ['storageWizardMobileGuideStep1', 'storageWizardMobileGuideStep2', 'storageWizardMobileGuideStep3'],
    secondaryLabelKey: 'storageWizardMobileDocsLink',
  },
  pikpak: {
    titleKey: 'storageWizardPikPakGuideTitle',
    consoleLabelKey: 'storageWizardPikPakAccountLink',
    secondaryLabelKey: 'storageWizardPikPakConsoleLink',
    steps: ['storageWizardPikPakGuideStep1', 'storageWizardPikPakGuideStep2', 'storageWizardPikPakGuideStep3'],
  },
  quark: {
    titleKey: 'storageWizardQuarkGuideTitle',
    consoleLabelKey: 'storageWizardQuarkConsoleLink',
    steps: ['storageWizardCookieCloudStep1', 'storageWizardCookieCloudStep2', 'storageWizardCookieCloudStep3'],
  },
  uc: {
    titleKey: 'storageWizardUcGuideTitle',
    consoleLabelKey: 'storageWizardUcConsoleLink',
    steps: ['storageWizardCookieCloudStep1', 'storageWizardCookieCloudStep2', 'storageWizardCookieCloudStep3'],
  },
  tianyi: {
    titleKey: 'storageWizardTianyiGuideTitle',
    consoleLabelKey: 'storageWizardTianyiConsoleLink',
    steps: ['storageWizardCookieCloudStep1', 'storageWizardCookieCloudStep2', 'storageWizardCookieCloudStep3'],
  },
  zpan: {
    titleKey: 'storageWizardZpanGuideTitle',
    consoleLabelKey: 'storageWizardZpanConsoleLink',
    steps: ['storageWizardZpanGuideStep1', 'storageWizardZpanGuideStep2', 'storageWizardZpanGuideStep3'],
  },
  google_drive: {
    titleKey: 'storageWizardGdriveGuideTitle',
    consoleLabelKey: 'storageWizardGdriveConsoleLink',
    secondaryLabelKey: 'storageWizardGdriveApiLink',
    steps: ['storageWizardGdriveGuideStep1', 'storageWizardGdriveGuideStep2', 'storageWizardGdriveGuideStep3'],
  },
  onedrive: {
    titleKey: 'storageWizardOneDriveGuideTitle',
    consoleLabelKey: 'storageWizardOneDriveConsoleLink',
    steps: ['storageWizardOneDriveGuideStep1', 'storageWizardOneDriveGuideStep2', 'storageWizardOneDriveGuideStep3'],
  },
  aliyundrive: {
    titleKey: 'storageWizardAliyunDriveGuideTitle',
    consoleLabelKey: 'storageWizardAliyunDriveConsoleLink',
    steps: [
      'storageWizardAliyunDriveGuideStep1',
      'storageWizardAliyunDriveGuideStep2',
      'storageWizardAliyunDriveGuideStep3',
    ],
  },
  s3_r2: {
    titleKey: 'storageWizardR2GuideTitle',
    consoleLabelKey: 'storageWizardR2ConsoleLink',
    secondaryLabelKey: 'storageWizardR2TokenLink',
    steps: ['storageWizardR2GuideStep1', 'storageWizardR2GuideStep2', 'storageWizardR2GuideStep3'],
  },
  s3_b2: {
    titleKey: 'storageWizardB2GuideTitle',
    consoleLabelKey: 'storageWizardB2ConsoleLink',
    secondaryLabelKey: 'storageWizardB2KeyLink',
    steps: ['storageWizardB2GuideStep1', 'storageWizardB2GuideStep2', 'storageWizardB2GuideStep3'],
  },
  s3_aws: {
    titleKey: 'storageWizardAwsGuideTitle',
    consoleLabelKey: 'storageWizardAwsConsoleLink',
    secondaryLabelKey: 'storageWizardAwsIamLink',
    steps: ['storageWizardAwsGuideStep1', 'storageWizardAwsGuideStep2', 'storageWizardAwsGuideStep3'],
  },
  s3_oss: {
    titleKey: 'storageWizardOssGuideTitle',
    consoleLabelKey: 'storageWizardOssConsoleLink',
    secondaryLabelKey: 'storageWizardOssRamLink',
    steps: ['storageWizardOssGuideStep1', 'storageWizardOssGuideStep2', 'storageWizardOssGuideStep3'],
  },
  s3_cos: {
    titleKey: 'storageWizardCosGuideTitle',
    consoleLabelKey: 'storageWizardCosConsoleLink',
    secondaryLabelKey: 'storageWizardCosCamLink',
    steps: ['storageWizardCosGuideStep1', 'storageWizardCosGuideStep2', 'storageWizardCosGuideStep3'],
  },
  s3_minio: {
    titleKey: 'storageWizardMinioGuideTitle',
    consoleLabelKey: 'storageWizardMinioDocsLink',
    steps: ['storageWizardMinioGuideStep1', 'storageWizardMinioGuideStep2', 'storageWizardMinioGuideStep3'],
  },
  s3_other: {
    titleKey: 'storageWizardS3OtherGuideTitle',
    steps: ['storageWizardS3OtherGuideStep1', 'storageWizardS3OtherGuideStep2'],
  },
}

export function ProviderGuideCard({ id }: { id: StoragePresetId }) {
  const { t, i18n } = useTranslation()
  const config = guideConfig[id]
  if (!config) return null
  const preset = getStoragePreset(id)
  const { consoleUrl } = preset
  const secondaryUrl =
    id === 'pikpak' && i18n.language.startsWith('en')
      ? preset.secondaryConsoleUrl?.replace('/zh-CN/', '/en-US/')
      : preset.secondaryConsoleUrl
  const path =
    id === 'mobile'
      ? '/admin/storages'
      : ['google_drive', 'onedrive', 'aliyundrive'].includes(id)
        ? `/api/storages/${id === 'google_drive' ? 'google-drive' : id}/callback`
        : null
  const oauthCallbackUrl = path ? `${typeof window === 'undefined' ? '' : window.location.origin}${path}` : null

  return (
    <div className="rounded-xl border border-line bg-glass p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-[13px] text-ink">{t(config.titleKey)}</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {consoleUrl && config.consoleLabelKey ? (
            <a
              href={consoleUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md bg-glass-hover px-2.5 py-1 font-semibold text-[11px] text-ink hover:bg-ink/20"
            >
              {t(config.consoleLabelKey)}
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          ) : null}
          {secondaryUrl && config.secondaryLabelKey ? (
            <a
              href={secondaryUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md bg-glass-hover px-2.5 py-1 font-semibold text-[11px] text-ink hover:bg-ink/20"
            >
              {t(config.secondaryLabelKey)}
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          ) : null}
        </div>
      </div>

      <ol className="mt-2.5 list-decimal space-y-1 pl-4 text-[12px] text-ink-2 leading-relaxed">
        {config.steps.map((stepKey) => (
          <li key={stepKey}>{t(stepKey)}</li>
        ))}
      </ol>

      {oauthCallbackUrl ? (
        <div className="mt-3 border-line border-t pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[12px] text-ink-2">{t('storageWizardCallbackUrl')}</span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(oauthCallbackUrl)
                toast.success(t('storageWizardCopied'))
              }}
              className="inline-flex items-center gap-1 rounded-md bg-glass-hover px-2 py-1 font-semibold text-[11px] text-ink hover:bg-ink/20"
            >
              <Copy className="size-3" aria-hidden="true" />
              {t('storageWizardCopy')}
            </button>
          </div>
          <code className="mt-1.5 block truncate rounded-md bg-ground px-2.5 py-1.5 font-mono text-[11px] text-ink-2">
            {oauthCallbackUrl}
          </code>
        </div>
      ) : null}
    </div>
  )
}
