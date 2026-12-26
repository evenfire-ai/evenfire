import { defineConfig } from 'vitest/config'
import { BaseSequencer } from 'vitest/node'
import path from 'node:path'
import { durationShardSequencer } from '../scripts/testing/durationShardSequencer'

export default defineConfig({
  server: {
    fs: {
      // The loopback setup file below lives at the repository root, outside
      // this package. The `ui/**` suites are served through Vite's module
      // server, which refuses an out-of-root file unless it is allowed here.
      allow: [path.resolve(__dirname, '..')],
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'ui/src'),
      '@components': path.resolve(__dirname, 'ui/src/components'),
      '@constants': path.resolve(__dirname, 'ui/src/constants'),
      '@contexts': path.resolve(__dirname, 'ui/src/contexts'),
      '@hooks': path.resolve(__dirname, 'ui/src/hooks'),
      '@lib': path.resolve(__dirname, 'ui/src/lib'),
      '@pages': path.resolve(__dirname, 'ui/src/pages'),
      '@styles': path.resolve(__dirname, 'ui/src/styles'),
      '@types': path.resolve(__dirname, 'ui/src/types'),
    },
  },
  test: {
    // 30s is enough for one file alone. The pre-gate run executes all 494
    // files in one process, and a UI test that polls through several waits
    // then crosses 30s (App GFS watch T-CB30).
    testTimeout: 60_000,
    // Absolute, because the ui/** suites run through Vite's module server,
    // which serves an out-of-root setup file under `/@fs/` and cannot resolve
    // it from a path relative to this package.
    setupFiles: [
      // First: with DESKTOP_TEST_SCHEDULER_STALL_MS set, it must wrap
      // setImmediate before anything imports React DOM. Unset, it does nothing.
      path.resolve(__dirname, 'testSupport/schedulerStall.ts'),
      path.resolve(__dirname, '../scripts/testing/bind-loopback-in-tests.mjs'),
      // Keeps every AppService that a test builds from opening a real GFS watch.
      path.resolve(__dirname, 'testSupport/gfsWatch/inertWatchTransport.ts'),
      path.resolve(__dirname, 'testSupport/testingLibraryAsyncTimeout.ts'),
      // Renderer tests write through a real ChatStore; this drops its disk flush.
      path.resolve(__dirname, 'testSupport/rendererStoreDurability.ts'),
    ],
    // Owns the temporary root of the renderer chat fixture's real ChatStore
    // directories and removes it once every test file has finished.
    globalSetup: ['ui/src/hooks/domain/__tests__/__fixtures__/mockClerumStoreRoot.ts'],
    fileParallelism: false,
    // Splits `--shard=k/n` by measured duration instead of Vitest's path hash.
    sequence: {
      sequencer: durationShardSequencer(BaseSequencer, {
        timingsPath: path.resolve(__dirname, 'testSupport/shard-timings.json'),
        firstShardExtraSeconds: 44,
      }),
    },
    teardownTimeout: 60_000,
    include: [
      'src/**/*.test.ts',
      'src/**/__tests__/**/*.ts',
      'test/**/*.test.ts',
      'ui/src/**/*.test.ts',
      'ui/src/**/*.test.tsx',
      'ui/src/**/__tests__/**/*.ts',
      'ui/src/**/__tests__/**/*.tsx',
    ],
    exclude: [
      'dist/**',
      'node_modules/**',
      'test/e2e/**',
      'test/e2e-playwright/**',
      '**/__fixtures__/**',
    ],
  },
})
