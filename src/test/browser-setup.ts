import '@testing-library/jest-dom/vitest'
import '@/styles/globals.css'
import { cleanup } from '@testing-library/react'
import { afterAll, afterEach, beforeAll } from 'vitest'
import i18n from '@/app/i18n'
import { worker } from './msw-browser'

beforeAll(async () => {
  await worker.start({
    quiet: true,
    onUnhandledRequest(request, print) {
      const { pathname } = new URL(request.url)
      if (pathname.startsWith('/api/') || pathname.startsWith('/auth/')) print.error()
    },
  })
})
afterEach(async () => {
  cleanup()
  worker.resetHandlers()
  window.localStorage.clear()
  if (i18n.language !== 'en-US') await i18n.changeLanguage('en-US')
})
afterAll(() => worker.stop())
