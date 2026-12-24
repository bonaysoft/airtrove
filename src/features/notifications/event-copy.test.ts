import { NOTIFICATION_EVENTS } from '@shared/types/notifications'
import { describe, expect, it } from 'vitest'
import i18n, { supportedLanguages } from '@/app/i18n'

describe('the notification matrix', () => {
  it('names every event in every interface language', () => {
    for (const { value } of supportedLanguages) {
      for (const event of NOTIFICATION_EVENTS) {
        expect(i18n.exists(`notifyEvent_${event}`, { lng: value, fallbackLng: false }), `${value} ${event}`).toBe(true)
      }
    }
  })
})
