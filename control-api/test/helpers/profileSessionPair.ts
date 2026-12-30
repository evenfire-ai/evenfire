import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { type RequestListener, type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import { type EdgeReply, startExternalEdge } from './externalEdge.js'
import {
  type SessionUser,
  createUserSessionV2World,
  userSessionV2Database,
} from './userSessionV2World.js'

// The edge in front of control-api as a browser on Profile UI uses them: the session travels in the
// cookie, and an invitation link is validated by a registration service, the only part that is not
// real.

export async function serve(listener: RequestListener) {
  const server: Server = createServer(listener).listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

/** Nobody listens there. */
export const UNREACHABLE = 'http://127.0.0.1:9/api/v1'

/** The cookie an answer leaves: `undefined` as it was, `null` deleted. */
export function cookieLeftBy(reply: EdgeReply): string | null | undefined {
  const header = reply.headers.getSetCookie().find(value => value.startsWith('profile_session='))
  if (!header) return undefined
  return decodeURIComponent(header.split(';')[0]!.split('=')[1]!) || null
}

type Cleanups = Array<() => Promise<unknown>>

/** Runs them all, the last one first, whatever happens to the others. */
async function cleanUp(cleanups: Cleanups): Promise<void> {
  const errors: unknown[] = []
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(error => errors.push(error))
  }
  if (errors.length > 0) throw new AggregateError(errors, 'the pair was not fully cleaned up')
}

/** Leaves nothing behind when it fails: a forgotten database breaks the suites that drop roles. */
export async function createProfileSessionPair(adminUrl: string) {
  const cleanups: Cleanups = []
  try {
    return await buildPair(adminUrl, cleanups)
  } catch (error) {
    await cleanUp(cleanups).catch(left => {
      throw new AggregateError([error, left], 'the pair failed to start and was not cleaned up')
    })
    throw error
  }
}

async function createWorld(adminUrl: string, database: string) {
  try {
    return await createUserSessionV2World(adminUrl, database)
  } catch (error) {
    const { pool, rateLimitPool } = await import('../../src/db.js')
    await Promise.allSettled([pool.end(), rateLimitPool.end()])
    throw error
  }
}

async function buildPair(adminUrl: string, cleanups: Cleanups) {
  const database = userSessionV2Database()
  const adminPool = new Pool({ connectionString: adminUrl })
  cleanups.push(() => adminPool.end())
  await adminPool.query(`CREATE DATABASE "${database}"`)
  cleanups.push(() => adminPool.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`))
  const links = new Map<string, { email: string; invitationUuid: string }>()
  const registration = { up: true }
  const hub = await serve(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const link = links.get(String(JSON.parse(text).token))
    const status = !registration.up ? 503 : link ? 200 : 400
    res
      .writeHead(status, { 'content-type': 'application/json' })
      .end(JSON.stringify(link ? { valid: true, ...link } : { error: 'invalid_token' }))
  })
  cleanups.push(hub.close)
  const w = await createWorld(adminUrl, database)
  cleanups.push(w.close)
  const { config } = await import('../../src/config.js')
  Object.assign(config, {
    memberRegistrationMode: 'remote',
    memberRegistrationServiceBaseUrl: hub.url,
    memberRegistrationServiceHmacSecret: 'fixture-member-registration-secret-of-this-suite',
    memberRegistrationServiceHmacKid: 'fixture-kid',
    memberRegistrationTenantId: 'fixture-tenant',
  })
  const edge = await startExternalEdge(w.base, w.serviceToken)
  cleanups.push(edge.close)
  let sent = 0

  return {
    w,
    edge,
    config,
    registration,

    /** Each request comes from its own address: the limits per address are not under test. */
    send(
      method: string,
      path: string,
      cookie: string | null,
      body?: unknown,
      headers: Record<string, string> = {}
    ): Promise<EdgeReply> {
      sent += 1
      return edge.send(method, path, {
        ...(method === 'GET' ? {} : { body: body ?? {} }),
        headers: {
          origin: edge.browserOrigin,
          'x-evenfire-session-contract': 'v2',
          'x-forwarded-for': `10.${(sent >> 16) & 255}.${(sent >> 8) & 255}.${sent & 255}`,
          ...(cookie === null ? {} : { cookie: `profile_session=${cookie}` }),
          ...headers,
        },
      })
    },

    /** Lets the next password be verified now: the whole service paces them. */
    async openPasswordPace() {
      await w.side.query('DELETE FROM password_verification_pace')
    },

    /** The token as if it had been issued `ago` seconds before, signed again. */
    issuedBefore: (token: string, ago: number) => w.sign(w.claimsOf(token), { ago }),

    /** A pending invitation or recovery link; `link` is what arrives in the email. */
    async invite(
      email: string,
      purpose: 'member_invitation' | 'password_reset',
      over: { id?: string; link?: string; teamId?: string; expiresAt?: string } = {}
    ) {
      const id = over.id ?? randomUUID()
      const link = over.link ?? `fixture-link-${randomUUID()}`
      const { rows } = await w.side.query(
        `INSERT INTO invitations(id, team_id, email, role, token, status, purpose, expires_at)
         VALUES ($1, $2, $3, 'member', $4, 'pending', $5, COALESCE($6, NOW() + INTERVAL '7 days'))
         RETURNING token::text AS uuid`,
        [
          id,
          over.teamId ?? null,
          email,
          `fixture-row-${randomUUID()}`,
          purpose,
          over.expiresAt ?? null,
        ]
      )
      if (over.teamId) {
        await w.side.query(
          `INSERT INTO invitation_teams(invitation_id, team_id, role) VALUES ($1, $2, 'member')`,
          [id, over.teamId]
        )
      }
      links.set(link, { email, invitationUuid: rows[0].uuid })
      return { id, link }
    },

    /** "Sign out everywhere", from another device. */
    endSessions: (user: SessionUser) =>
      w.sessions.revokeAllUserSessions(user.userId, 'logout_all' as never),

    close: () => cleanUp(cleanups),
  }
}

export type ProfileSessionPair = Awaited<ReturnType<typeof createProfileSessionPair>>
