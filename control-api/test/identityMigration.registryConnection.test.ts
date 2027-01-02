import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import jwt from 'jsonwebtoken'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { deriveOAuthEncryptionKey, encryptOAuthSecret } from '../src/oauth/encryption.js'
import {
  RegistryStatusError,
  readRegistryStatus,
} from '../src/services/identityMigration/registryConnection.js'
import { bindingCorroborationSchema } from '../src/services/identityMigration/registryEvidence.js'
import { __resetRegistryConnectionCacheForTests } from '../src/services/registryConnectionDb.js'
import { invalidateRegistryIdentityCaches } from '../src/services/registryIdentityCache.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'

const DEPLOYMENT = 'd0000000-0000-4000-8000-000000000001'
const KEY = 'e0000000-0000-4000-8000-000000000001'
const REGISTRY = 'https://registry.example.test'
const NOW = new Date('2026-12-29T12:00:00.000Z')

const { cfg, database } = vi.hoisted(() => ({
  cfg: {} as Record<string, unknown>,
  database: {
    row: undefined as Record<string, unknown> | undefined,
    statements: [] as string[],
    before: (_sql: string) => {},
  },
}))
vi.mock('../src/config.js', () => ({ config: cfg }))
// One row for both readers of the table: the one with column names and the one with aliases.
vi.mock('../src/db.js', () => ({
  pool: {
    query: async (sql: string) => {
      database.statements.push(sql)
      database.before(sql)
      if (sql.includes('clock_timestamp()')) return { rows: [{ now: NOW }] }
      const row = database.row
      return {
        rows: row
          ? [
              {
                ...row,
                deploymentId: row.deployment_id,
                keyId: row.key_id,
                connectionStatus: row.status,
              },
            ]
          : [],
      }
    },
  },
  withTransaction: async () => {
    throw new Error('nothing may be written')
  },
}))

const pair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

const answer = (body: unknown, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const APPROVED = { status: 'approved', suspended: false, claimed: true }

describe('the status of a self-hosted connection', () => {
  const fetched = vi.fn<typeof fetch>()

  beforeEach(() => {
    __resetRegistryConnectionCacheForTests()
    Object.assign(cfg, {
      registryConnectionMode: 'self-hosted',
      registryUrl: REGISTRY,
      registryVoucherPrivateKey: '',
      registryVoucherKid: '',
      oauthEncryptionKey: randomBytes(32).toString('hex'),
    })
    database.statements = []
    database.before = () => {}
    database.row = {
      deployment_id: DEPLOYMENT,
      key_id: KEY,
      public_key_pem: pair.publicKey,
      private_key_encrypted: encryptOAuthSecret(
        deriveOAuthEncryptionKey(cfg.oauthEncryptionKey as string),
        pair.privateKey
      ),
      client_id: null,
      client_secret_encrypted: null,
      status: 'connected',
    }
    fetched.mockReset().mockResolvedValue(answer(APPROVED))
    vi.stubGlobal('fetch', fetched)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const refusal = async () => {
    const error: unknown = await readRegistryStatus().then(
      () => null,
      (reason: unknown) => reason
    )
    expect(error).toBeInstanceOf(RegistryStatusError)
    return (error as RegistryStatusError).code
  }

  it('is exactly what the evidence takes as its second source, with the time of the database', async () => {
    const later = new Date(NOW.getTime() + 3_600_000)
    vi.useFakeTimers({ now: later, toFake: ['Date'] })
    try {
      const status = await readRegistryStatus()
      expect(status).toEqual({
        source: 'self_hosted_status',
        deploymentId: DEPLOYMENT,
        status: 'approved',
        designatedSub: null,
        observedAt: NOW.toISOString(),
      })
      expect(bindingCorroborationSchema.parse(status)).toEqual(status)
    } finally {
      vi.useRealTimers()
    }
  })

  it('is one read with a proof that names nobody, and no voucher', async () => {
    await readRegistryStatus()
    expect(fetched).toHaveBeenCalledTimes(1)
    const [url, options] = fetched.mock.calls[0]!
    expect(url).toBe(`${REGISTRY}/api/v1/deployments/${DEPLOYMENT}/status`)
    expect(options?.method ?? 'GET').toBe('GET')
    expect(options?.body).toBeUndefined()
    expect(options?.redirect).toBe('error')
    expect(options?.signal).toBeInstanceOf(AbortSignal)
    const headers = options?.headers as Record<string, string>
    expect(Object.keys(headers)).toEqual(['DPoP'])
    const proof = jwt.verify(headers.DPoP!, pair.publicKey, { complete: true })
    expect(proof.header.kid).toBe(KEY)
    expect(proof.payload).toMatchObject({ sub: 'status-check', aud: 'registry-api' })
    expect(database.statements.length).toBeGreaterThan(0)
    for (const statement of database.statements) expect(statement).toMatch(/^\s*SELECT/)
  })

  it('is suspended whatever else the Registry says', async () => {
    fetched.mockResolvedValue(answer({ ...APPROVED, suspended: true }))
    expect((await readRegistryStatus()).status).toBe('suspended')
  })

  it.each(['pending', 'rejected'])('is %s if the Registry says so', async status => {
    fetched.mockResolvedValue(answer({ ...APPROVED, status }))
    expect((await readRegistryStatus()).status).toBe(status)
  })

  it.each<[string, () => unknown]>([
    ['there is no connection', () => (database.row = undefined)],
    [
      'the configuration holds the key',
      () => Object.assign(cfg, { registryConnectionMode: 'managed', registryVoucherKid: KEY }),
    ],
  ])('is refused if %s', async (_title, change) => {
    change()
    expect(await refusal()).toBe('not_self_hosted')
    expect(fetched).not.toHaveBeenCalled()
  })

  it('is refused without an address or a usable key', async () => {
    cfg.registryUrl = ''
    expect(await refusal()).toBe('registry_url_not_configured')
    cfg.registryUrl = REGISTRY
    database.row!.private_key_encrypted = encryptOAuthSecret(
      deriveOAuthEncryptionKey(cfg.oauthEncryptionKey as string),
      'not a key'
    )
    __resetRegistryConnectionCacheForTests()
    expect(await refusal()).toBe('registry_signing_material_unavailable')
    expect(fetched).not.toHaveBeenCalled()
  })

  it.each([
    ['of another encryption key', () => (cfg.oauthEncryptionKey = randomBytes(32).toString('hex'))],
    ['that is damaged', () => (database.row!.private_key_encrypted = 'fixture')],
  ])('is refused with a stored key %s', async (_title, change) => {
    change()
    const output = capturePinoOutput()
    try {
      expect(await refusal()).toBe('registry_signing_material_unavailable')
      expect(output.records()).toMatchObject([
        { event: 'identity_migration_registry_status_failed', reason: 'key_not_readable' },
      ])
      expect(output.lines.join()).not.toMatch(/fixture|registry\.example/)
    } finally {
      output.restore()
    }
    expect(fetched).not.toHaveBeenCalled()
  })

  /** The first read has no key in it, and the second one does. */
  const isWithKey = (sql: string) => sql.includes('private_key_encrypted')
  const expectNoKeyBlamed = async (error: unknown) => {
    const output = capturePinoOutput()
    try {
      await expect(readRegistryStatus()).rejects.toBe(error)
      expect(output.lines.join()).not.toContain('key_not_readable')
    } finally {
      output.restore()
    }
    expect(database.statements.filter(isWithKey).length).toBeGreaterThan(0)
    expect(fetched).not.toHaveBeenCalled()
  }

  it('does not blame the key when the database fails', async () => {
    const lost = new Error('fixture: connection terminated')
    database.before = sql => {
      if (isWithKey(sql)) throw lost
    }
    await expectNoKeyBlamed(lost)
  })

  it('does not blame the key when the database fails after the connection was replaced', async () => {
    const lost = new Error('fixture: connection terminated')
    database.before = sql => {
      if (!isWithKey(sql)) return
      if (database.statements.filter(isWithKey).length > 1) throw lost
      invalidateRegistryIdentityCaches()
    }
    await expectNoKeyBlamed(lost)
    expect(database.statements.filter(isWithKey)).toHaveLength(2)
  })

  it('does not blame the key when the connection is being replaced', async () => {
    database.before = sql => {
      if (isWithKey(sql)) invalidateRegistryIdentityCaches()
    }
    const output = capturePinoOutput()
    try {
      expect(await refusal()).toBe('identity_migration_busy')
      expect(output.records()).toMatchObject([
        { event: 'identity_migration_registry_status_failed', reason: 'connection_replaced' },
      ])
    } finally {
      output.restore()
    }
    expect(database.statements.filter(isWithKey)).toHaveLength(2)
    expect(fetched).not.toHaveBeenCalled()
  })

  it.each([
    ['timeout exceeded when trying to connect', 'no_connection'],
    ['Connection terminated unexpectedly', 'connection_lost'],
  ])('is busy when a read ends with "%s"', async (message, reason) => {
    const isClock = (sql: string) => sql.includes('clock_timestamp()')
    const isFirst = (sql: string) => !isWithKey(sql) && !isClock(sql)
    for (const isLost of [isFirst, isWithKey, isClock]) {
      __resetRegistryConnectionCacheForTests()
      database.statements = []
      database.before = sql => {
        if (isLost(sql)) throw new Error(message)
      }
      const output = capturePinoOutput()
      try {
        expect(await refusal()).toBe('identity_migration_busy')
        expect(output.records()).toMatchObject([{ reason }])
      } finally {
        output.restore()
      }
      expect(database.statements.filter(isLost).length).toBeGreaterThan(0)
    }
    expect(fetched).not.toHaveBeenCalled()
  })

  it('reads 64 KB of an answer and no more', async () => {
    const padded = (size: number) => {
      const empty = JSON.stringify({ ...APPROVED, padding: '' }).length
      return JSON.stringify({ ...APPROVED, padding: 'x'.repeat(size - empty) })
    }
    fetched.mockResolvedValue(answer(padded(64 * 1024)))
    expect((await readRegistryStatus()).status).toBe('approved')

    // One that never ends, and is larger with every part.
    let sent = 0
    const cancelled = vi.fn()
    const endless = new ReadableStream<Uint8Array>({
      pull: controller => {
        sent += 1
        controller.enqueue(new Uint8Array(16 * 1024).fill(32))
      },
      cancel: cancelled,
    })
    for (const body of [padded(64 * 1024 + 1), endless]) {
      fetched.mockResolvedValue(new Response(body))
      const output = capturePinoOutput()
      try {
        expect(await refusal()).toBe('registry_status_unavailable')
        expect(output.records()).toMatchObject([{ reason: 'answer_too_large' }])
      } finally {
        output.restore()
      }
    }
    expect(cancelled).toHaveBeenCalled()
    expect(sent).toBeLessThan(8)
  }, 5_000)

  it.each<[string, () => Promise<Response>, string]>([
    ['no answer', () => Promise.reject(new TypeError(`fixture ${REGISTRY}`)), 'no_answer'],
    ['another HTTP status', async () => answer(APPROVED, 404), 'http_404'],
    ['no JSON', async () => answer('fixture <html>'), 'malformed_answer'],
    ['no status', async () => answer({ suspended: false }), 'malformed_answer'],
    [
      'a status that nobody knows',
      async () => answer({ ...APPROVED, status: 'fixture <b>' }),
      'malformed_answer',
    ],
    ['nothing about a suspension', async () => answer({ status: 'approved' }), 'malformed_answer'],
    [
      'an unclear suspension',
      async () => answer({ ...APPROVED, suspended: 'fixture' }),
      'malformed_answer',
    ],
  ])('is no status if the Registry gives %s', async (_title, reply, reason) => {
    fetched.mockImplementation(reply)
    const output = capturePinoOutput()
    try {
      expect(await refusal()).toBe('registry_status_unavailable')
      expect(output.records()).toMatchObject([
        { event: 'identity_migration_registry_status_failed', reason },
      ])
      expect(output.lines.join()).not.toMatch(/fixture|registry\.example/)
    } finally {
      output.restore()
    }
  })
})
