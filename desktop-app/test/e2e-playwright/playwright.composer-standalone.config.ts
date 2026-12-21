import { defineConfig } from '@playwright/test'
import path from 'node:path'

const rendererHost = process.env.COMPOSER_STANDALONE_RENDERER_HOST ?? '127.0.0.1'
const rendererPort = Number(process.env.COMPOSER_STANDALONE_RENDERER_PORT ?? 5173)
if (rendererHost !== '127.0.0.1' && rendererHost !== 'localhost') {
  throw new Error('COMPOSER_STANDALONE_RENDERER_HOST must name the local renderer')
}
if (!Number.isInteger(rendererPort) || rendererPort < 1 || rendererPort > 65535) {
  throw new Error('COMPOSER_STANDALONE_RENDERER_PORT must be a valid TCP port')
}
const rendererBaseURL = new URL(`http://${rendererHost}:${rendererPort}/`).toString()

/** Standalone trusted-renderer coverage; this lane has no backend or cluster setup. */
export default defineConfig({
  testDir: '.',
  testMatch: '**/composer-blank-handoff-trusted-input.spec.ts',
  timeout: 120_000,
  retries: 0,
  workers: 1,
  reporter: 'list',
  outputDir: path.resolve(__dirname, 'test-results/composer-standalone'),
  use: {
    baseURL: rendererBaseURL,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `npm run dev:renderer -- --host ${rendererHost} --port ${rendererPort}`,
    url: rendererBaseURL,
    reuseExistingServer: false,
    timeout: 30_000,
  },
})
