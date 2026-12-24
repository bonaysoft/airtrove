import type { InterfaceLanguage } from '@shared/types/identity'
import i18n, { browserLanguage, storedLanguage, storeLanguage } from '@/app/i18n'
import { setInterfaceLanguage } from '@/shared/api/account'

export type InterfaceLanguageChoice = InterfaceLanguage | 'browser'

export function applyAccountLanguage(chosen: InterfaceLanguage | null, persist = true): InterfaceLanguage | null {
  if (chosen) {
    storeLanguage(chosen)
    void i18n.changeLanguage(chosen)
    return chosen
  }
  const stored = storedLanguage()
  if (stored) {
    if (persist) void setInterfaceLanguage({ language: stored }).catch(() => undefined)
    void i18n.changeLanguage(stored)
    return stored
  }
  void i18n.changeLanguage(browserLanguage())
  return null
}

export async function chooseSignedOutLanguage(language: InterfaceLanguage) {
  storeLanguage(language)
  await i18n.changeLanguage(language)
}

export async function chooseAccountLanguage(choice: InterfaceLanguageChoice): Promise<InterfaceLanguage | null> {
  const language = choice === 'browser' ? null : choice
  await setInterfaceLanguage({ language })
  storeLanguage(language)
  await i18n.changeLanguage(language ?? browserLanguage())
  return language
}
