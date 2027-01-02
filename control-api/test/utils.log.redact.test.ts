import { describe, expect, it } from 'vitest'
import { Writable } from 'node:stream'
import pino from 'pino'
import { REQUIRED_REDACT_PATHS, TOKEN_LEAK_REDACT_PATHS } from '../src/utils/log/redact.js'

describe('token-leak redaction', () => {
  it('every required path is registered in the active redact list', () => {
    for (const required of REQUIRED_REDACT_PATHS) {
      expect(TOKEN_LEAK_REDACT_PATHS).toContain(required)
    }
  })

  it('redact list covers Authorization headers in both request and response shapes', () => {
    expect(TOKEN_LEAK_REDACT_PATHS).toContain('req.headers.authorization')
    expect(TOKEN_LEAK_REDACT_PATHS).toContain('headers.authorization')
  })

  it('redact list covers cross-service token header used by requireInternalToken', () => {
    expect(TOKEN_LEAK_REDACT_PATHS).toContain("req.headers['x-service-token']")
  })

  it('redacts the token of the user that rpc-proxy relays', () => {
    expect(REQUIRED_REDACT_PATHS).toContain("req.headers['x-rpc-access-token']")
    expect(REQUIRED_REDACT_PATHS).toContain("headers['x-rpc-access-token']")
    const lines: string[] = []
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk))
        done()
      },
    })
    const logger = pino({ redact: { paths: [...TOKEN_LEAK_REDACT_PATHS], remove: true } }, sink)
    const headers = { 'x-rpc-access-token': 'user-token-fixture', accept: 'application/json' }
    logger.info({ req: { headers }, headers }, 'relayed call')
    expect(lines).toHaveLength(1)
    const { req, headers: outbound } = JSON.parse(lines[0]!)
    expect([req.headers, outbound]).toEqual(Array(2).fill({ accept: 'application/json' }))
  })

  it('redacts the workflow action delegation at request and outbound header sinks', () => {
    for (const path of [
      "req.headers['x-evenfire-action-delegation']",
      "headers['x-evenfire-action-delegation']",
    ]) {
      expect(TOKEN_LEAK_REDACT_PATHS).toContain(path)
      expect(REQUIRED_REDACT_PATHS).toContain(path)
    }
  })

  it('redact list covers JWT pair fields used by approval issuance', () => {
    expect(TOKEN_LEAK_REDACT_PATHS).toContain('accessToken')
    expect(TOKEN_LEAK_REDACT_PATHS).toContain('refreshToken')
  })

  it('redacts ChatGPT account identifiers', () => {
    expect(TOKEN_LEAK_REDACT_PATHS).toContain('chatgptAccountId')
    expect(TOKEN_LEAK_REDACT_PATHS).toContain('accountId')
    expect(REQUIRED_REDACT_PATHS).toContain('chatgptAccountId')
    expect(REQUIRED_REDACT_PATHS).toContain('accountId')
  })

  it('redacts the registry voucher field (defense-in-depth)', () => {
    expect(TOKEN_LEAK_REDACT_PATHS).toContain('voucher')
  })

  it('redacts registry connect claim tokens and client secrets', () => {
    for (const p of ['claim_token', 'claimToken', 'client_secret', 'clientSecret']) {
      expect(TOKEN_LEAK_REDACT_PATHS).toContain(p)
      expect(REQUIRED_REDACT_PATHS).toContain(p)
    }
  })

  it('redacts the RFC 7592 DCR registration_access_token in both snake and camel case', () => {
    for (const p of ['registration_access_token', 'registrationAccessToken']) {
      expect(TOKEN_LEAK_REDACT_PATHS).toContain(p)
      expect(REQUIRED_REDACT_PATHS).toContain(p)
    }
  })

  it('redacts the PKCE code_verifier (U2) in both snake and camel case', () => {
    for (const p of ['code_verifier', 'codeVerifier']) {
      expect(TOKEN_LEAK_REDACT_PATHS).toContain(p)
      expect(REQUIRED_REDACT_PATHS).toContain(p)
    }
  })

  it('redacts Grok device-code and nested token fields', () => {
    for (const p of [
      'deviceCode',
      'device_code',
      'userCode',
      'user_code',
      'accountSubject',
      'account_subject',
      'access_token',
      '*.access_token',
      '*.refresh_token',
      '*.id_token',
    ]) {
      expect(TOKEN_LEAK_REDACT_PATHS).toContain(p)
      expect(REQUIRED_REDACT_PATHS).toContain(p)
    }
  })

  it('removes the Host edge assertion from logged connections, checkpoint results and headers', () => {
    const lines: string[] = []
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk))
        done()
      },
    })
    const logger = pino({ redact: { paths: [...TOKEN_LEAK_REDACT_PATHS], remove: true } }, sink)
    const assertion = 'eyJhbGciOiJSUzI1NiJ9.fixture-edge-assertion.signature'

    logger.info({ edgeAssertion: assertion, hostRef: 'chatllm' }, 'connection')
    logger.info({ connection: { url: 'host-url', edgeAssertion: assertion } }, 'nested connection')
    logger.info({ result: { status: 'allowed', hostEdgeAssertion: assertion } }, 'checkpoint')
    logger.info({ req: { headers: { 'x-clerum-edge-assertion': assertion } } }, 'request')
    logger.info({ headers: { 'x-clerum-edge-assertion': assertion } }, 'outbound')

    // Witness: every record was written, with its non-secret fields intact.
    expect(lines).toHaveLength(5)
    expect(lines[0]).toContain('"hostRef":"chatllm"')
    expect(lines[2]).toContain('"status":"allowed"')
    for (const line of lines) expect(line).not.toContain(assertion)
  })

  it('removes the invitation link token from a logged field, a nested object and a request body', () => {
    for (const path of ['invitationToken', '*.invitationToken', 'body.invitationToken']) {
      expect(TOKEN_LEAK_REDACT_PATHS).toContain(path)
      expect(REQUIRED_REDACT_PATHS).toContain(path)
    }
    const lines: string[] = []
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk))
        done()
      },
    })
    const logger = pino({ redact: { paths: [...TOKEN_LEAK_REDACT_PATHS], remove: true } }, sink)
    const invitationToken = 'fixture-invitation-flow-token.Zq8~'

    logger.info({ invitationToken, attempt: 'plain' }, 'field')
    logger.info({ start: { invitationToken, issuer: 'fixture-issuer' } }, 'nested')
    logger.info({ body: { invitationToken, browserBinding: 'fixture-binding' } }, 'body')

    // Witness: every record was written, with its non-secret fields intact.
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('"attempt":"plain"')
    expect(lines[1]).toContain('"issuer":"fixture-issuer"')
    expect(lines[2]).toContain('"browserBinding":"fixture-binding"')
    for (const line of lines) {
      expect(line).not.toContain(invitationToken)
      expect(line).not.toContain('invitationToken')
    }
  })

  it("removes the invitation link token from a logged request's body, two levels down", () => {
    expect(TOKEN_LEAK_REDACT_PATHS).toContain('req.body.invitationToken')
    expect(REQUIRED_REDACT_PATHS).toContain('req.body.invitationToken')
    const lines: string[] = []
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk))
        done()
      },
    })
    const logger = pino({ redact: { paths: [...TOKEN_LEAK_REDACT_PATHS], remove: true } }, sink)
    const invitationToken = 'fixture-invitation-flow-token.Zq8~'

    logger.info(
      { req: { method: 'POST', body: { invitationToken, browserBinding: 'fixture-binding' } } },
      'request'
    )

    // Witness: the record was written, with the request's other fields intact.
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"method":"POST"')
    expect(lines[0]).toContain('"browserBinding":"fixture-binding"')
    expect(lines[0]).not.toContain(invitationToken)
    expect(lines[0]).not.toContain('invitationToken')
  })

  it('removes the invitation link token the invitation routes read as `token` from a body, a request body and request params', () => {
    for (const path of ['body.token', 'req.body.token', 'req.params.token']) {
      expect(TOKEN_LEAK_REDACT_PATHS).toContain(path)
      expect(REQUIRED_REDACT_PATHS).toContain(path)
    }
    const lines: string[] = []
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk))
        done()
      },
    })
    const logger = pino({ redact: { paths: [...TOKEN_LEAK_REDACT_PATHS], remove: true } }, sink)
    const token = 'fixture-invitation-link-token.Kp3~'

    logger.info({ body: { token, invitationId: 'fixture-invitation-id' } }, 'body')
    logger.info(
      { req: { method: 'POST', body: { token, email: 'invitee@example.test' } } },
      'request body'
    )
    logger.info({ req: { method: 'GET', params: { token } } }, 'request params')

    // Witness: every record was written, with its non-secret fields intact.
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('"invitationId":"fixture-invitation-id"')
    expect(lines[1]).toContain('"method":"POST"')
    expect(lines[2]).toContain('"method":"GET"')
    for (const line of lines) expect(line).not.toContain(token)
  })

  // The email link reads a provider mailbox field; a logged object that carries
  // it keeps no address.
  it('removes email addresses at the top level, one level down and under profile', () => {
    const paths = [
      'email',
      '*.email',
      'providerEmail',
      '*.providerEmail',
      'profile.email',
      '*.profile.email',
    ]
    for (const path of paths) {
      expect(TOKEN_LEAK_REDACT_PATHS).toContain(path)
      expect(REQUIRED_REDACT_PATHS).toContain(path)
    }
    const lines: string[] = []
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk))
        done()
      },
    })
    const logger = pino({ redact: { paths: [...TOKEN_LEAK_REDACT_PATHS], remove: true } }, sink)
    logger.info(
      {
        email: 'top-level@example.test',
        providerEmail: 'provider@example.test',
        profile: { email: 'profile@example.test', realName: 'Fixture Person' },
        user: { email: 'nested@example.test', id: 'U0FIXTURE' },
        lookup: { providerEmail: 'nested-provider@example.test' },
        response: { profile: { email: 'nested-profile@example.test' } },
      },
      'email lookup'
    )

    // Witness: the record was written with its non-email fields intact.
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"realName":"Fixture Person"')
    expect(lines[0]).toContain('"id":"U0FIXTURE"')
    expect(lines[0]).not.toContain('@example.test')
  })

  it('a nested users.info body does not leak the email', () => {
    expect(TOKEN_LEAK_REDACT_PATHS).toContain('*.user.profile.email')
    expect(REQUIRED_REDACT_PATHS).toContain('*.user.profile.email')
    const lines: string[] = []
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk))
        done()
      },
    })
    // The redaction options of the control-api root logger.
    const logger = pino({ redact: { paths: [...TOKEN_LEAK_REDACT_PATHS], remove: true } }, sink)
    logger.info(
      {
        body: {
          ok: true,
          user: {
            id: 'U0USERSINFO',
            team_id: 'T0USERSINFO',
            profile: { email: 'users-info@example.test' },
          },
        },
      },
      'slack users.info answer'
    )

    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain('users-info@example.test')
    // Witness: the record kept the user object, with only the email removed.
    expect(JSON.parse(lines[0]!).body).toEqual({
      ok: true,
      user: { id: 'U0USERSINFO', team_id: 'T0USERSINFO', profile: {} },
    })
  })
})
