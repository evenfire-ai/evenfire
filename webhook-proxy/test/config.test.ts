import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../src/config'

/** Every variable that `loadConfig` reads through `intFromEnv`. */
const INTEGER_VARIABLES = [
  'WEBHOOK_PROXY_HTTP_PORT',
  'WEBHOOK_PROXY_METRICS_PORT',
  'WEBHOOK_PROXY_REGISTRY_CACHE_TTL_MS',
  'WEBHOOK_PROXY_UPSTREAM_TIMEOUT_MS',
  'WEBHOOK_PROXY_MAX_BODY_BYTES_CEILING',
  'WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE',
  'WEBHOOK_PROXY_TARGET_RATE_LIMIT_PER_MINUTE',
  'WEBHOOK_PROXY_READER_MAX_CONCURRENT_PER_ADDRESS',
]

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('loadConfig integer variables', () => {
  for (const fraction of ['0.5', '600.5']) {
    it.each(INTEGER_VARIABLES)(`refuses the fraction ${fraction} in %s`, name => {
      vi.stubEnv(name, fraction)
      expect(() => loadConfig()).toThrow(
        `${name} must be a positive integer; got ${JSON.stringify(fraction)}`
      )
    })
  }

  it.each(['600', '1e3', '0x10', ' 600 ', '600.0'])(
    'still accepts the integer spelling %j',
    value => {
      vi.stubEnv('WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE', value)
      expect(loadConfig().rateLimitPerMinute).toBe(Number(value))
    }
  )

  it.each(['0', '-1', 'abc', 'Infinity'])('still refuses %j', value => {
    vi.stubEnv('WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE', value)
    expect(() => loadConfig()).toThrow(
      `WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE must be a positive integer; got ${JSON.stringify(value)}`
    )
  })
})
