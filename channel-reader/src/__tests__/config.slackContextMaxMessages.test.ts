import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * PR11 X3 (C6 S9, row R13). `CLERUM_SLACK_CONTEXT_MAX_MESSAGES` is N, the read
 * bound of a Slack context read. Unset gives 1000; any set value that is not a
 * plain positive decimal safe integer, the empty string included, or a value
 * above 1000, throws at module load naming the key. Config is evaluated at
 * module load, so every row loads a fresh module.
 */

const KEY = 'CLERUM_SLACK_CONTEXT_MAX_MESSAGES'
const originalEnv = { ...process.env }

beforeEach(() => {
  vi.resetModules()
  process.env = {
    ...originalEnv,
    CLERUM_DEV_MODE: 'false',
    CLERUM_HOST_REF: 'my-host',
  }
  delete process.env[KEY]
})

afterEach(() => {
  process.env = originalEnv
})

type Row = { label: string; value: string | undefined; expected: number | 'throws' }

const ROWS: Row[] = [
  { label: 'unset', value: undefined, expected: 1000 },
  { label: '500', value: '500', expected: 500 },
  { label: 'the upper bound 1000', value: '1000', expected: 1000 },
  { label: '0', value: '0', expected: 'throws' },
  { label: '-1', value: '-1', expected: 'throws' },
  { label: '1e3', value: '1e3', expected: 'throws' },
  { label: 'the empty string', value: '', expected: 'throws' },
  { label: 'abc', value: 'abc', expected: 'throws' },
  { label: 'an unsafe integer', value: '9007199254740993', expected: 'throws' },
  { label: '1001, above the bound', value: '1001', expected: 'throws' },
  { label: '10000, the old bound', value: '10000', expected: 'throws' },
]

describe('X3 · CLERUM_SLACK_CONTEXT_MAX_MESSAGES', () => {
  it.each(ROWS)('$label', async ({ value, expected }) => {
    if (value !== undefined) process.env[KEY] = value
    if (expected === 'throws') {
      let thrown: unknown = null
      try {
        await import('../config')
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeInstanceOf(Error)
      // Witness: the module load failed on this key, not on another one.
      expect(String((thrown as Error).message)).toContain(KEY)
      return
    }
    const { config } = await import('../config')
    expect(config.slackContextMaxMessages).toBe(expected)
  })
})
