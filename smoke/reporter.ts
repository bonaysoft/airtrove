import { stripVTControlCharacters } from 'node:util'
import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter'

export default class SmokeReporter implements Reporter {
  printsToStdio() {
    return true
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const failure = result.errors
      .map(({ message, value }) =>
        stripVTControlCharacters(message ?? value ?? '')
          .replace(/\s+/gu, ' ')
          .trim(),
      )
      .filter(Boolean)
      .join(' | ')
    const status = result.status === 'passed' ? 'PASS' : 'FAIL'
    console.log(`${status} ${test.title} (${(result.duration / 1_000).toFixed(1)}s)${failure ? ` · ${failure}` : ''}`)
  }
}
