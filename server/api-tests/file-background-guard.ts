import { afterAll, beforeAll, expect } from 'vitest'
import { beginApiTestFile, endApiTestFile, installApiTestBackgroundGuard } from './background-work'

installApiTestBackgroundGuard()

beforeAll(() => {
  beginApiTestFile(expect.getState().testPath ?? null)
})

afterAll(endApiTestFile)
