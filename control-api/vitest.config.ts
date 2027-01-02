import { defineConfig } from 'vitest/config'
import { BaseSequencer } from 'vitest/node'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { durationShardSequencer } from '../scripts/testing/durationShardSequencer'

const require = createRequire(import.meta.url)

// The Real-Postgres shards split by measured duration. The unit shards keep
// Vitest's own split: the timings cover only the Real-Postgres suites.
const realPostgresSequencer =
  process.env.CONTROL_API_REAL_PG_REQUIRED === '1'
    ? {
        sequencer: durationShardSequencer(BaseSequencer, {
          timingsPath: fileURLToPath(
            new URL('./test/real-postgres-shard-timings.json', import.meta.url)
          ),
          firstShardExtraSeconds: 18,
        }),
      }
    : {}

export default defineConfig({
  // Ordinary runs skip PostgreSQL files and replace their timings with zeros.
  // Keep the durations used by the T1 progress reporter between runs.
  cacheDir: process.env.CONTROL_API_REAL_PG_REQUIRED === '1' ? 'node_modules/.vite-t1' : undefined,
  resolve: {
    // The image authorization integration imports the real Host and proxy
    // sources. CI installs this package alone; resolve their shared runtime
    // imports from Control API's declared dependencies, without requiring
    // unrelated sibling node_modules or replacing the implementation. The
    // session catalog differential suite runs the Host's control-api models
    // the same way.
    alias: Object.fromEntries(
      [
        '@clerum/grok-provider-attempt-contract',
        '@clerum/llm-provider-attempt-contract',
        '@clerum/llm-providers',
        '@clerum/session-catalog-contract',
        'pino',
      ].map(name => [name, require.resolve(name)])
    ),
  },
  test: {
    environment: 'node',
    globalSetup: ['test/setupRunJwtTestKeys.ts'],
    setupFiles: [
      '../scripts/testing/bind-loopback-in-tests.mjs',
      'test/setupUnitJwtTestKeys.ts',
      'test/realPostgres.requirement.ts',
    ],
    // Control API route suites mock shared modules, env-backed config, and
    // Supertest apps. Running files in parallel can leak those process-level
    // fixtures across workers and produce nondeterministic HTTP parse failures.
    fileParallelism: false,
    maxWorkers: 1,
    pool: 'threads',
    // Deterministic failures must remain visible in ordinary and Real-Postgres
    // lanes. Retrying can also overlap abandoned database work after a timeout.
    retry: 0,
    // A single retry-free pass can spend more than ten seconds inside a
    // Supertest request while this 5k-test suite is under full worker load.
    // Give the request its execution budget without rerunning assertions or
    // hiding deterministic failures behind retry state.
    testTimeout: 30_000,
    // Real-Postgres beforeAll runs initDb across the full migration list.
    // A bounded extra allowance prevents a slow CREATE
    // DATABASE into skipped tests with an empty JSON reporter message.
    hookTimeout: process.env.CONTROL_API_REAL_PG_ADMIN_URL ? 60_000 : 30_000,
    sequence: {
      hooks: 'list',
      ...realPostgresSequencer,
    },
    include: ['test/**/*.test.ts', 'src/**/__tests__/**/*.test.ts'],
  },
})
