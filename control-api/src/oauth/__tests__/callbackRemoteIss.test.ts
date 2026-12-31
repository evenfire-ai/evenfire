import { describe, expect, it, vi } from 'vitest'
// State is derived from the REAL producer (T1): the authorize-URL mint, reading the
// same subject the callback reads. Never hand-write the signed claims.
import { mintMcpState } from '../../../test/fixtures/mcpOAuthState.js'
import { transactionOfActiveAccount } from '../../../test/helpers/personalGrantConsent.js'
import type { PinnedRawResponse, PinnedTransport } from '../../http/pinnedFetch.js'
import type { DnsResolver } from '../../http/validateMcpServerSpec.js'
import {
  type CallbackDeps,
  type CallbackInput,
  type McpServerOAuthSubject,
  handleOAuthCallback,
} from '../callback.js'

/**
 * RFC 9207 issuer validation on the remote OAuth lane (H-1).
 *
 * The remote AS issuer is discovered and pinned on the McpServer CR
 * (`spec.oauth.issForCallback`), surfaced as `subject.decl.remote.issForCallback`.
 * The callback must read the authorization-response `iss` (`input.iss`) and require
 * an exact match BEFORE the single-use auth-code is exchanged — the AS mix-up
 * defence. The remote callback is SHARED across every remote subject, so it FAILS
 * CLOSED (R3-H2): a remote subject with no pinned issuer is rejected outright
 * (`issuer_binding_required`) rather than skipping the check, because a malicious
 * installed AS that omitted `iss` at discovery could otherwise relay the code from
 * an honest AS. These tests pin the observable outcome (T4): a mismatched, absent,
 * or unpinned issuer short-circuits BEFORE exchange with no exchange and no
 * persist; only a pinned issuer matched by `input.iss` exchanges normally.
 */

const STATE_SECRET = 'test-state-secret-0123456789abcdef' // ≥ 32 chars
const ENCRYPTION_KEY = Buffer.alloc(32, 7) // AES-256-GCM key

const OAUTH_CLIENT_ID = 'remote-client'
const MCP_SERVER_NAME = 'remote-gdrive'
const USER_ID = 'user-42'
const ADVERTISED_ISS = 'https://as.example.test'
const TOKEN_ENDPOINT = 'https://as.example.test/token'
const AUTHORIZE_ENDPOINT = 'https://as.example.test/authorize'

/** A REMOTE (discovery-derived) OAuth subject. `public` secretSource ⇒ no Secret read. */
function remoteSubject(
  overrides: {
    issForCallback?: string
  } = {}
): McpServerOAuthSubject {
  return {
    namespace: 'mcp-servers',
    grantScope: 'user',
    crUid: 'uid-remote-gdrive',
    decl: {
      id: OAUTH_CLIENT_ID,
      provider: 'remote',
      remote: {
        authorizationEndpoint: AUTHORIZE_ENDPOINT,
        tokenEndpoint: TOKEN_ENDPOINT,
        clientMode: 'public',
        bearerInBody: false,
        supportsRefresh: true,
        // Present iff advertised; `undefined` models an AS that did not carry `iss`.
        ...('issForCallback' in overrides ? { issForCallback: overrides.issForCallback } : {}),
      },
      secretSource: { kind: 'public' },
    },
  }
}

async function input(
  deps: CallbackDeps,
  overrides: Partial<CallbackInput> = {}
): Promise<CallbackInput> {
  return {
    // Shared remote callback: the URL carries no client id, the real one rides the
    // signed state.
    target: { kind: 'remote-shared', origin: 'https://callback.example.test' },
    code: 'auth-code-single-use',
    state: await mintMcpState(deps, STATE_SECRET, {
      mcpServerName: MCP_SERVER_NAME,
      userId: USER_ID,
      oauthClientId: OAUTH_CLIENT_ID,
    }),
    ...overrides,
  }
}

/** A pinned transport that returns a valid token response if the exchange is reached. */
function okPinnedTransport(): PinnedTransport {
  return vi.fn(
    async (): Promise<PinnedRawResponse> => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      bodyText: JSON.stringify({
        access_token: 'at',
        refresh_token: 'rt',
        expires_in: 3600,
        token_type: 'Bearer',
      }),
    })
  )
}

/** Fixed public IPv4 so the token endpoint host passes the SSRF kernel. */
function publicResolveDns(): DnsResolver {
  return vi.fn(async () => ['93.184.216.34'])
}

function buildDeps(
  opts: {
    subject?: McpServerOAuthSubject
    pinnedTransport?: PinnedTransport
    resolveDns?: DnsResolver
    db?: CallbackDeps['db']
  } = {}
): CallbackDeps {
  const db =
    opts.db ??
    ({
      query: vi.fn(async () => ({ rowCount: 1, rows: [{ id: 'grant-1' }] })),
    } as unknown as CallbackDeps['db'])
  return {
    db,
    runInTransaction: transactionOfActiveAccount(db),
    recipeReader: { read: vi.fn(async () => null) },
    secretReader: {
      // Public client ⇒ never read; a call here would be a regression.
      read: vi.fn(async () => ({}) as Record<string, string>),
    } as unknown as CallbackDeps['secretReader'],
    mcpServerReader: { read: vi.fn(async () => opts.subject ?? remoteSubject()) },
    // Per-user remote subjects: a Context of the user enables the server.
    userServerAccessReader: vi.fn(async () => true),
    // Remote lane never touches globalThis fetch (DEC-17); a call is a regression.
    fetchFn: vi.fn() as unknown as typeof fetch,
    stateSecret: STATE_SECRET,
    encryptionKey: ENCRYPTION_KEY,
    resolveDns: opts.resolveDns ?? publicResolveDns(),
    pinnedTransport: opts.pinnedTransport ?? okPinnedTransport(),
  }
}

describe('handleOAuthCallback — remote lane RFC 9207 iss validation (H-1)', () => {
  it('rejects a mismatched iss WITHOUT exchanging the auth-code or persisting', async () => {
    const pinnedTransport = okPinnedTransport()
    const deps = buildDeps({
      subject: remoteSubject({ issForCallback: ADVERTISED_ISS }),
      pinnedTransport,
    })

    const result = await handleOAuthCallback(
      await input(deps, { iss: 'https://evil.example.test' }),
      deps
    )

    // Observable outcome (T4).
    expect(result.kind).toBe('issuer_mismatch')
    // The single-use code is NOT burned and nothing is persisted.
    expect(pinnedTransport).not.toHaveBeenCalled()
    expect(deps.db.query as ReturnType<typeof vi.fn>).not.toHaveBeenCalled()
  })

  it('rejects an absent iss when an issuer was advertised (fail closed)', async () => {
    const pinnedTransport = okPinnedTransport()
    const deps = buildDeps({
      subject: remoteSubject({ issForCallback: ADVERTISED_ISS }),
      pinnedTransport,
    })

    const result = await handleOAuthCallback(await input(deps, { iss: undefined }), deps)

    expect(result.kind).toBe('issuer_mismatch')
    expect(pinnedTransport).not.toHaveBeenCalled()
    expect(deps.db.query as ReturnType<typeof vi.fn>).not.toHaveBeenCalled()
  })

  it('accepts a matching iss: exchange runs once and the grant is persisted', async () => {
    const pinnedTransport = okPinnedTransport()
    const deps = buildDeps({
      subject: remoteSubject({ issForCallback: ADVERTISED_ISS }),
      pinnedTransport,
    })

    const result = await handleOAuthCallback(await input(deps, { iss: ADVERTISED_ISS }), deps)

    expect(result.kind).toBe('ok')
    expect(pinnedTransport).toHaveBeenCalledTimes(1)
    const query = deps.db.query as ReturnType<typeof vi.fn>
    expect(query).toHaveBeenCalledTimes(1)
    expect(String(query.mock.calls[0][0])).toContain('INSERT INTO oauth_grants')
  })

  // R3-H2: FAIL CLOSED. A remote subject that pinned no issuer at install can never
  // satisfy the mix-up defence, so the shared remote callback must reject it rather
  // than skip the check (the pre-fix behaviour was `ok` + exchange + persist).
  it('rejects a remote subject with no pinned issuer WITHOUT exchange or persist', async () => {
    const pinnedTransport = okPinnedTransport()
    // Subject WITHOUT issForCallback (AS did not advertise `iss` at discovery).
    const deps = buildDeps({
      subject: remoteSubject(),
      pinnedTransport,
    })

    const result = await handleOAuthCallback(await input(deps, { iss: undefined }), deps)

    expect(result.kind).toBe('issuer_binding_required')
    expect(pinnedTransport).not.toHaveBeenCalled()
    expect(deps.db.query as ReturnType<typeof vi.fn>).not.toHaveBeenCalled()
  })

  // R3-H2 (relay case): the malicious server omitted `iss` at install, then relays
  // the user through an HONEST AS that DOES emit `iss`. A present, well-formed
  // callback `iss` must NOT rescue an unpinned remote subject — the skip was
  // governed by the malicious server's own (missing) metadata. Fail closed.
  it('rejects an unpinned remote subject even when a relayed iss is present', async () => {
    const pinnedTransport = okPinnedTransport()
    const deps = buildDeps({
      subject: remoteSubject(),
      pinnedTransport,
    })

    const result = await handleOAuthCallback(await input(deps, { iss: ADVERTISED_ISS }), deps)

    expect(result.kind).toBe('issuer_binding_required')
    expect(pinnedTransport).not.toHaveBeenCalled()
    expect(deps.db.query as ReturnType<typeof vi.fn>).not.toHaveBeenCalled()
  })
})
