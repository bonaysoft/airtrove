const USES = {
  platform: [],
  identity: ['platform'],
  notifications: ['platform', 'identity'],
  metadata: ['platform', 'identity'],
  storage: ['platform'],
  library: ['platform', 'identity', 'notifications', 'metadata', 'storage'],
  shelf: ['platform', 'identity', 'metadata', 'library'],
  acquisition: ['platform', 'identity', 'notifications', 'metadata', 'storage', 'library', 'shelf'],
  requests: ['platform', 'identity', 'notifications', 'metadata', 'library', 'shelf', 'acquisition'],
  subscriptions: [
    'platform',
    'identity',
    'notifications',
    'metadata',
    'library',
    'shelf',
    'acquisition',
    'requests',
  ],
  views: [
    'platform',
    'identity',
    'notifications',
    'metadata',
    'storage',
    'library',
    'shelf',
    'acquisition',
    'requests',
    'subscriptions',
  ],
}
const MODULES = Object.keys(USES)


assertNoCycle(USES)

function assertNoCycle(uses) {
  const done = new Set()
  const visit = (name, path) => {
    if (path.includes(name)) throw new Error(`The module uses form a cycle: ${[...path, name].join(' → ')}`)
    if (done.has(name)) return
    for (const used of uses[name]) {
      if (!(used in uses)) throw new Error(`${name} uses ${used}, which is not a module.`)
      visit(used, [...path, name])
    }
    done.add(name)
  }
  for (const name of Object.keys(uses)) visit(name, [])
}

const OUTSIDE_MODULES = [
  '^server/kernel/',
  '^server/db/',
  '^server/observability/',
  '^server/durable-objects/',
  '^server/openapi/',
  '^server/api-tests/',
  '^server/test-support/',
  '^server/(env|config|composition|app|worker|job-handlers|background-task-actions|jellyfin|jellyfin-web-notice|plugins)\\.ts$',
  '^server/worker-configuration\\.d\\.ts$',
]

const ENTRY =
  '^server/(composition|app|worker|job-handlers|background-task-actions|jellyfin|jellyfin-web-notice)\\.ts$|^server/(durable-objects|openapi|api-tests|test-support)/'

const moduleUsesRules = MODULES.flatMap((name) => {
  const forbidden = MODULES.filter((other) => other !== name && !USES[name].includes(other))
  return forbidden.length
    ? [
        {
          name: `module-${name}-uses-only-its-modules`,
          comment: `modules/${name} may import only the modules it uses in ADR 0025's table: ${USES[name].join(', ') || 'none'}.`,
          severity: 'error',
          from: { path: `^server/modules/${name}/` },
          to: { path: `^server/modules/(${forbidden.join('|')})/` },
        },
      ]
    : []
})

const sharedTypesUsesRules = MODULES.flatMap((name) => {
  const forbidden = MODULES.filter((other) => other !== name && !USES[name].includes(other))
  return forbidden.length
    ? [
        {
          name: `shared-types-${name}-uses-only-its-modules`,
          comment: `shared/types/${name}.ts may import only the types of the modules ${name} uses in ADR 0025's table: ${USES[name].join(', ') || 'none'}, plus shared/types/common.ts.`,
          severity: 'error',
          from: { path: `^shared/types/${name}\\.ts$` },
          to: { path: `^shared/types/(${forbidden.join('|')})\\.ts$` },
        },
      ]
    : []
})

module.exports = {
  forbidden: [
    {
      name: 'modules-only-through-index',
      comment: 'The entry reaches a module only through its index.ts (wiring.ts has its own rule).',
      severity: 'error',
      from: { pathNot: '^server/modules/' },
      to: { path: '^server/modules/[^/]+/', pathNot: '^server/modules/[^/]+/(index|wiring)\\.ts$' },
    },
    {
      name: 'module-wiring-only-from-composition',
      comment:
        'wiring.ts builds a module over D1 and loads its repos. Only composition.ts and the API tests import it; index.ts must not, or every use case that imports a module loads drizzle and Better Auth.',
      severity: 'error',
      from: { pathNot: '^server/(composition\\.ts$|api-tests/)' },
      to: { path: '^server/modules/[^/]+/wiring\\.ts$' },
    },
    {
      name: 'modules-meet-only-through-index',
      comment: 'A module reaches another module only through that module\'s index.ts.',
      severity: 'error',
      from: { path: '^server/modules/([^/]+)/' },
      to: { path: '^server/modules/[^/]+/', pathNot: ['^server/modules/$1/', '^server/modules/[^/]+/index\\.ts$'] },
    },
    ...moduleUsesRules,
    ...sharedTypesUsesRules,
    {
      name: 'server-code-in-modules',
      comment:
        'Business code lives in a module (ADR 0024). Outside the modules, server/ holds only what OUTSIDE_MODULES names.',
      severity: 'error',
      from: { path: '^server/', pathNot: ['^server/modules/', ...OUTSIDE_MODULES] },
      to: {},
    },
    {
      name: 'nothing-outside-modules-is-imported',
      comment: 'A file in server/ outside the modules and OUTSIDE_MODULES is business code out of place, even when it imports nothing.',
      severity: 'error',
      from: {},
      to: { path: '^server/', pathNot: ['^server/modules/', ...OUTSIDE_MODULES] },
    },
    {
      name: 'modules-not-into-entry',
      comment: 'A module stands on the kernel and earlier modules; it never reaches the entry that assembles and mounts it.',
      severity: 'error',
      from: { path: '^server/modules/' },
      to: { path: ENTRY },
    },
    {
      name: 'views-keeps-no-tables',
      comment: 'views composes every module and keeps nothing of its own: no repos, no schema, no drizzle.',
      severity: 'error',
      from: { path: '^server/modules/views/' },
      to: { path: '^server/db/|^server/modules/views/repos/|node_modules/drizzle-orm' },
    },
    {
      name: 'kernel-is-below-everything',
      comment: 'kernel/ is what every module stands on; it imports only itself, the environment, tracing and shared/.',
      severity: 'error',
      from: { path: '^server/kernel/' },
      to: { path: '^server/', pathNot: '^server/kernel/|^server/(env|config)\\.ts$|^server/observability/' },
    },
    {
      name: 'kernel-domain-stays-pure',
      comment: 'kernel/domain/ holds the pure rules several modules share; it imports only itself and shared/.',
      severity: 'error',
      from: { path: '^server/kernel/domain/' },
      to: { pathNot: '^server/kernel/domain/|^shared' },
    },
    {
      name: 'module-domain-stays-pure',
      comment: 'A module\'s domain/ imports only its own domain, the kernel\'s and shared/. No frameworks, no I/O.',
      severity: 'error',
      from: { path: '^server/modules/([^/]+)/domain/' },
      to: { pathNot: '^server/modules/$1/domain/|^server/kernel/domain/|^shared' },
    },
    {
      name: 'module-usecases-no-infrastructure',
      comment:
        'A module\'s usecases/ work over its ports; they never reach its repos, its gateways and providers, its routes or the database.',
      severity: 'error',
      from: { path: '^server/modules/[^/]+/usecases/' },
      to: {
        path: '^server/modules/[^/]+/(repos|gateways|providers|http)/|^server/db/|node_modules/(hono|drizzle-orm|zod)',
      },
    },
    {
      name: 'module-repos-not-into-delivery',
      comment: 'A module\'s repos/, gateways/ and providers/ implement its ports; they never know about its routes.',
      severity: 'error',
      from: { path: '^server/modules/[^/]+/(repos|gateways|providers)/' },
      to: { path: '^server/modules/[^/]+/http/' },
    },
    {
      name: 'module-http-not-into-repos',
      comment: 'A module\'s routes get their dependencies from context; they never construct repositories or gateways.',
      severity: 'error',
      from: { path: '^server/modules/[^/]+/http/' },
      to: { path: '^server/modules/[^/]+/(repos|gateways|providers)/' },
    },
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'netease-platform-ui-is-isolated',
      comment: 'A music platform UI may not import another platform UI or the platform UI registry.',
      severity: 'error',
      from: { path: '^src/features/music-platforms/netease' },
      to: { path: '^src/features/music-platforms/(?!netease(?:/|$))' },
    },
    {
      name: 'drizzle-only-in-repos',
      comment: 'Persistence is confined to a module\'s repos/ and db/.',
      severity: 'error',
      from: { path: '^server', pathNot: '^server/db|^server/modules/[^/]+/repos/' },
      to: { path: 'node_modules/drizzle-orm|^server/db/schema' },
    },
    {
      name: 'shared-is-a-leaf',
      comment: 'shared/ is the contract; it imports nothing from server/ or src/.',
      severity: 'error',
      from: { path: '^shared' },
      to: { path: '^server|^src' },
    },
    {
      name: 'frontend-not-into-server',
      comment: 'The SPA talks to the server over HTTP only.',
      severity: 'error',
      from: { path: '^src' },
      to: { path: '^server' },
    },
    {
      name: 'server-not-into-frontend',
      comment: 'The server never reaches into the SPA; the two halves meet only through shared/.',
      severity: 'error',
      from: { path: '^server' },
      to: { path: '^src' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: ['\\.(test|spec)\\.[jt]sx?$', '\\.gen\\.[jt]s$'] },
    tsConfig: { fileName: 'tsconfig.depcruise.json' },
    tsPreCompilationDeps: true,
  },
}
