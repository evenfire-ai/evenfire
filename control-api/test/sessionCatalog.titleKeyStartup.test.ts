import { afterEach, describe, expect, it } from 'vitest'
import { rootLogger } from '../src/observability/logger.js'
import {
  sessionCatalogTitleCryptoConfig,
  warnIfSessionCatalogTitlesUnavailable,
} from '../src/services/sessionCatalog/titleCrypto.js'
import { type PinoOutputCapture, capturePinoOutput } from './helpers/pinoOutputCapture.js'

// Synthetic keys: 64 hex characters is a usable key, 63 is not.
const FIXTURE_KEY = 'ab'.repeat(32)
const FIXTURE_SHORT_KEY = FIXTURE_KEY.slice(1)

describe('session catalog title key: startup warning', () => {
  let capture: PinoOutputCapture | undefined

  afterEach(() => {
    capture?.restore()
    capture = undefined
  })

  function warnFor(env: NodeJS.ProcessEnv) {
    capture = capturePinoOutput('warn')
    warnIfSessionCatalogTitlesUnavailable(rootLogger.child({ module: 'session-catalog' }), env)
    return capture.records()
  }

  it.each([
    ['key_absent', {}],
    ['key_absent', { SESSION_CATALOG_TITLE_ENCRYPTION_KEY: '  ' }],
    ['key_malformed', { SESSION_CATALOG_TITLE_ENCRYPTION_KEY: FIXTURE_SHORT_KEY }],
    [
      'key_version_malformed',
      {
        SESSION_CATALOG_TITLE_ENCRYPTION_KEY: FIXTURE_KEY,
        SESSION_CATALOG_TITLE_KEY_VERSION: 'v 1',
      },
    ],
  ] as const)('warns once with reason %s when titles are unavailable', (reason, env) => {
    expect(sessionCatalogTitleCryptoConfig(env)).toEqual({ available: false })
    const records = warnFor(env)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      level: 40,
      module: 'session-catalog',
      event: 'session_catalog_titles_unavailable',
      reason,
    })
    // The key, even a malformed one, never reaches the log.
    expect(capture!.lines.join('')).not.toContain(FIXTURE_SHORT_KEY)
  })

  it('stays silent with a usable key', () => {
    const env = { SESSION_CATALOG_TITLE_ENCRYPTION_KEY: FIXTURE_KEY }
    expect(sessionCatalogTitleCryptoConfig(env)).toMatchObject({
      available: true,
      keyVersion: 'v1',
    })
    expect(warnFor(env)).toEqual([])
  })
})
