/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest'
import source from './main.tsx?raw'

describe('app entry', () => {
  it('loads the global stylesheet before anything else, so Tailwind sets its layer order', () => {
    expect(source.match(/^import .+$/m)?.[0]).toBe("import '@/styles/globals.css'")
  })
})
