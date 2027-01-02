import { defineConfig } from 'vitest/config'
import { BaseSequencer } from 'vitest/node'
import { fileURLToPath } from 'node:url'
import { durationShardSequencer } from '../scripts/testing/durationShardSequencer'

export default defineConfig({
  test: {
    globalSetup: ['./test/setupRunControlApiJwtTestKeys.ts'],
    setupFiles: [
      '../scripts/testing/bind-loopback-in-tests.mjs',
      './test/setupHostEdgeAssertionKey.ts',
    ],
    // Client construction in unit tests uses a fixture, never a live context.
    env: {
      KUBECONFIG: fileURLToPath(new URL('./test/fixtures/kubernetes-unit.yaml', import.meta.url)),
    },
    // Splits `--shard=k/n` by measured duration instead of Vitest's path hash.
    sequence: {
      sequencer: durationShardSequencer(BaseSequencer, {
        timingsPath: fileURLToPath(new URL('./test/shard-timings.json', import.meta.url)),
        firstShardExtraSeconds: 35,
      }),
    },
    // Keep package tests independent of sibling packages.
    include: ['src/**/*.test.ts', 'src/**/__tests__/**/*.test.ts'],
    exclude: ['dist/**', 'node_modules/**'],
  },
})
