const unit = process.env.MUTATE_UNIT
const reportName = ['stryker', unit?.replaceAll('/', '-')].filter(Boolean).join('-')

export default {
  plugins: ['@stryker-mutator/vitest-runner'],
  testRunner: 'vitest',
  vitest: { configFile: 'vitest.mutation.config.ts' },
  mutate: [
    `${unit ?? '{server,shared}'}/**/*.ts`,
    '!**/*.{test,d}.ts',
    '!server/*.ts',
    '!server/{api-tests,db,durable-objects,openapi,test-support}/**',
    '!server/modules/*/{repos,http}/**',
  ],
  testFiles: [`${unit ?? '{server,shared}'}/**/*.test.ts`],
  coverageAnalysis: 'perTest',
  disableBail: true,
  timeoutFactor: 3,
  reporters: ['json', 'clear-text', 'progress'],
  jsonReporter: { fileName: `reports/mutation/${reportName}.json` },
  tempDirName: '.stryker-tmp',
  cleanTempDir: 'always',
}
