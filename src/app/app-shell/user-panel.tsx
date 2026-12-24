import { LogOut, Settings, ShieldCheck, SlidersHorizontal, SunMoon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { getTmdbLanguage, supportedLanguages } from '@/app/i18n'
import { isAdminUser, useAuth } from '@/app/providers/auth'
import { useInterfaceLanguageChoice } from '@/shared/lib/hooks/use-interface-language'
import { signOut } from '@/shared/lib/identity'
import { type ThemePreference, useThemePreference } from '@/shared/lib/theme'
import { Avatar, AvatarFallback } from '@/shared/ui/avatar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'

const THEME_CHOICES = [
  { value: 'system', label: 'appearanceSystem' },
  { value: 'light', label: 'appearanceLight' },
  { value: 'dark', label: 'appearanceDark' },
] as const satisfies readonly { value: ThemePreference; label: string }[]

export function UserPanel({ placement = 'sidebar' }: { placement?: 'sidebar' | 'mobile-menu' }) {
  const navigate = useNavigate()
  const { i18n, t } = useTranslation()
  const { user } = useAuth()
  const currentLanguage = getTmdbLanguage(i18n.language)
  const currentLanguageLabel =
    supportedLanguages.find((language) => language.value === currentLanguage)?.label ?? currentLanguage

  const [, chooseLanguage] = useInterfaceLanguageChoice()
  const [themePreference, setThemePreference] = useThemePreference()
  const currentThemeLabel = t(
    THEME_CHOICES.find((choice) => choice.value === themePreference)?.label ?? 'appearanceSystem',
  )

  async function handleSignOut() {
    await signOut()
    window.location.assign('/login')
  }

  const initials =
    user.name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join('')
      .slice(0, 2) ||
    user.email?.[0]?.toUpperCase() ||
    'U'

  const isMobileMenu = placement === 'mobile-menu'

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="flex w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left text-ink transition-colors hover:bg-glass focus-visible:outline-2 focus-visible:outline-brand"
          />
        }
      >
        <Avatar className="size-[30px] rounded-full">
          <AvatarFallback className="rounded-full bg-glass-hover font-bold text-[13px] text-ink">
            {initials}
          </AvatarFallback>
        </Avatar>
        <span className="min-w-0 flex-1 truncate font-semibold text-[14px]">{user.name}</span>
        <Settings className="size-[17px] shrink-0 text-ink-3" strokeWidth={1.8} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={isMobileMenu ? 'top' : 'right'}
        align={isMobileMenu ? 'start' : 'end'}
        sideOffset={8}
        className="w-56 max-w-[calc(100vw-2rem)]"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>{user.email ?? user.name}</DropdownMenuLabel>
          <DropdownMenuItem>
            <ShieldCheck />
            <span>{isAdminUser(user) ? t('administrator') : t('standardUser')}</span>
            <span className="ml-auto size-2 rounded-full bg-ready" aria-hidden />
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => navigate('/settings')}>
            <SlidersHorizontal />
            <span>{t('settings')}</span>
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Settings />
              <span>{t('language')}</span>
              <span className="ml-auto text-muted-foreground text-xs">{currentLanguageLabel}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent side={isMobileMenu ? 'top' : 'right'} align={isMobileMenu ? 'start' : 'start'}>
              <DropdownMenuRadioGroup
                value={currentLanguage}
                onValueChange={(value) => chooseLanguage(value as (typeof supportedLanguages)[number]['value'])}
              >
                {supportedLanguages.map((language) => (
                  <DropdownMenuRadioItem key={language.value} value={language.value}>
                    {language.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <SunMoon />
              <span>{t('appearanceTitle')}</span>
              <span className="ml-auto text-muted-foreground text-xs">{currentThemeLabel}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent side={isMobileMenu ? 'top' : 'right'} align="start">
              <DropdownMenuRadioGroup
                value={themePreference}
                onValueChange={(value) => setThemePreference(value as ThemePreference)}
              >
                {THEME_CHOICES.map((choice) => (
                  <DropdownMenuRadioItem key={choice.value} value={choice.value}>
                    {t(choice.label)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem onClick={() => void handleSignOut()}>
            <LogOut />
            <span>{t('signOut')}</span>
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
