import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'src/**/__tests__/**/*.ts', 'test/**/*.test.ts'],
    // Fixture modules under __tests__/fixtures hold data, not tests.
    exclude: ['dist/**', 'node_modules/**', 'src/**/__tests__/fixtures/**'],
    // Required at config load (src/config.ts); the deployed ConfigMap values.
    env: {
      CLERUM_CONVERSATION_QUEUE_MAX_DEPTH: '64',
      CLERUM_CONVERSATION_QUEUE_MAX_TOTAL: '256',
    },
  },
})
