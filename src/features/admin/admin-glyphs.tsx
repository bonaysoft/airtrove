import type { StorageKind } from '@shared/types/storage'
import drive115Logo from '@/assets/drives/115.png'
import pan123Logo from '@/assets/drives/123pan.png'
import aliyundriveLogo from '@/assets/drives/aliyundrive.png'
import baiduLogo from '@/assets/drives/baidu.png'
import googleDriveLogo from '@/assets/drives/google_drive.png'
import guangyaLogo from '@/assets/drives/guangya.png'
import mobileLogo from '@/assets/drives/mobile.png'
import onedriveLogo from '@/assets/drives/onedrive.png'
import pikpakLogo from '@/assets/drives/pikpak.png'
import quarkLogo from '@/assets/drives/quark.png'
import tianyiLogo from '@/assets/drives/tianyi.png'
import ucLogo from '@/assets/drives/uc.png'
import zpanLogo from '@/assets/zpan-logo.svg'
import { cn } from '@/shared/lib/utils'

const BRAND_LOGOS = {
  gdrive: googleDriveLogo,
  onedrive: onedriveLogo,
  aliyundrive: aliyundriveLogo,
  quark: quarkLogo,
  uc: ucLogo,
  '115': drive115Logo,
  baidu: baiduLogo,
  '123pan': pan123Logo,
  tianyi: tianyiLogo,
  mobile: mobileLogo,
  pikpak: pikpakLogo,
  guangya: guangyaLogo,
} as const

type BrandLogoName = keyof typeof BRAND_LOGOS

function isBrandLogo(name: AdminGlyphName): name is BrandLogoName {
  return name in BRAND_LOGOS
}

const GLYPHS = {
  db: (
    <>
      <ellipse cx="12" cy="5" rx="9" ry="3" />
      <path d="M3 5v14c0 1.7 4 3 9 3s9-1.3 9-3V5M3 12c0 1.7 4 3 9 3s9-1.3 9-3" />
    </>
  ),
  bucket: (
    <>
      <path d="M4 6h16l-2 14H6z" />
      <ellipse cx="12" cy="6" rx="8" ry="2.5" />
    </>
  ),
  zpan: <image href={zpanLogo} width="24" height="24" />,
  box: (
    <>
      <path d="M21 8 12 3 3 8v8l9 5 9-5z" />
      <path d="m3 8 9 5 9-5M12 13v8" />
    </>
  ),
  file: (
    <>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </>
  ),
  server: (
    <>
      <rect x="2" y="3" width="20" height="8" rx="2" />
      <rect x="2" y="13" width="20" height="8" rx="2" />
      <path d="M6 7h.01M6 17h.01" />
    </>
  ),
  cloud: <path d="M7 18a5 5 0 1 1 .9-9.9A6 6 0 0 1 19 9a4.5 4.5 0 0 1-.5 9z" />,
  copy: (
    <>
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </>
  ),
  direct: (
    <>
      <circle cx="4.5" cy="12" r="2.5" />
      <path d="M7 12h14M17 8l4 4-4 4" />
    </>
  ),
  relay: (
    <>
      <circle cx="4.5" cy="17.5" r="2.5" />
      <circle cx="12" cy="6.5" r="3" />
      <path d="m6 15.4 4.3-6.4M13.7 9l6.8 9M20.7 13v5.2h-5.2" />
    </>
  ),
  chevd: <path d="m6 9 6 6 6-6" />,
  play: (
    <path
      fill="currentColor"
      stroke="none"
      d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z"
    />
  ),
  chev: <path d="m9 18 6-6-6-6" />,
  back: <path d="m15 18-6-6 6-6" />,
  more: (
    <>
      <circle cx="5" cy="12" r="1" />
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
    </>
  ),
  refresh: (
    <>
      <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
      <path d="M21 3v5h-5" />
    </>
  ),
  alert: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v4M12 16h.01" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  check: <path d="M20 6 9 17l-5-5" />,
  edit: (
    <>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.3-4.3" />
    </>
  ),
  key: (
    <>
      <circle cx="7.5" cy="15.5" r="5.5" />
      <path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3" />
    </>
  ),
} as const

export type AdminGlyphName = keyof typeof GLYPHS | BrandLogoName

export function AdminGlyph({ name, className }: { name: AdminGlyphName; className?: string }) {
  if (isBrandLogo(name)) {
    return (
      <img
        src={BRAND_LOGOS[name]}
        alt=""
        aria-hidden="true"
        className={cn('size-4 shrink-0 rounded-[5px] object-cover', className)}
      />
    )
  }
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-4 shrink-0', className)}
    >
      {GLYPHS[name]}
    </svg>
  )
}

export const STORAGE_GLYPHS: Record<StorageKind, AdminGlyphName> = {
  google_drive: 'gdrive',
  onedrive: 'onedrive',
  aliyundrive: 'aliyundrive',
  quark: 'quark',
  uc: 'uc',
  '115': '115',
  baidu: 'baidu',
  '123pan': '123pan',
  tianyi: 'tianyi',
  mobile: 'mobile',
  pikpak: 'pikpak',
  guangya: 'guangya',
  s3: 'bucket',
  zpan: 'zpan',
}

export function GlyphTile({ name }: { name: AdminGlyphName }) {
  return (
    <span className="grid size-11 flex-none place-items-center rounded-xl bg-glass-hover">
      <AdminGlyph name={name} className={isBrandLogo(name) ? 'size-7 rounded-[7px]' : 'size-[22px]'} />
    </span>
  )
}
