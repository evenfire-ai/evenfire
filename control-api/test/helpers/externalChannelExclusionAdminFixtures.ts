import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { initDb } from '../../src/db.js'
import type { K8sGateway } from '../../src/k8s.js'
import type { UiAuthedRequest } from '../../src/middleware/controlUIAuth.js'
import { createAdminUsersRouter } from '../../src/routes/admin/users.js'
import type { ExternalChannelExclusionScope } from '../../src/services/externalChannelExclusions.js'
import { endPoolAndWaitForClients } from './realPostgresTeardown.js'

// The administrator routes that exclude a member from the External channels, on
// a database of their own, with the links written directly.

export const ADMIN = 'admin-fixture-1'
export const OTHER_ADMIN = 'admin-fixture-2'
export const WORKSPACE = 'T0FIXTURE1'
export const OTHER_WORKSPACE = 'T0FIXTURE2'
export const TENANT = '3f0c1e52-7a4b-4c1d-9e8f-0a1b2c3d4e5f'

export type EndReason = 'user_unlink' | 'admin_removal' | 'retire' | 'email_revalidation'
export type Medium = 'slack' | 'teams'
export type Key = { medium: Medium; providerScopeId: string; providerAccountId: string }

export type StoredExclusion = {
  id: string
  scope: ExternalChannelExclusionScope
  createdBy: string | null
  revertedBy: string | null
  active: boolean
}

export function newKey(medium: Medium, providerScopeId: string): Key {
  return { medium, providerScopeId, providerAccountId: `account-${randomUUID()}` }
}

/** The administrator router. `session` is null for a request without one. */
export function adminApp(session: string | null = ADMIN) {
  const app = express()
  app.use(express.json())
  app.use((req: UiAuthedRequest, _res, next) => {
    if (session) req.adminAuth = { sub: session } as UiAuthedRequest['adminAuth']
    next()
  })
  app.use(createAdminUsersRouter({} as K8sGateway))
  return app
}

export async function createExclusionDatabase(adminUrl: string, prefix: string) {
  const adminPool = new Pool({ connectionString: adminUrl })
  const database = `${prefix}_${randomBytes(6).toString('hex')}`
  await adminPool.query(`CREATE DATABASE "${database}"`)
  const url = new URL(adminUrl)
  url.pathname = `/${database}`
  const pool = new Pool({ connectionString: url.toString() })
  await initDb({ connect: () => pool.connect() })

  async function drop(): Promise<void> {
    try {
      await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool.end()
    }
  }

  async function member(): Promise<string> {
    const id = randomUUID()
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'exclusion fixture')`, [
      id,
      `${id}@example.test`,
    ])
    return id
  }

  async function identity(
    userId: string,
    key: Key,
    ended?: { reason: EndReason; at: string }
  ): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin,
          created_at, disabled_at, disabled_reason)
       VALUES ($1, $2, $3, $4, 'code', '2025-12-01T00:00:00Z', $5, $6)
       RETURNING id`,
      [
        userId,
        key.medium,
        key.providerScopeId,
        key.providerAccountId,
        ended?.at ?? null,
        ended?.reason ?? null,
      ]
    )
    return rows[0]!.id
  }

  /** An active account row in a conversation of its own. */
  async function account(
    userId: string,
    row: {
      medium: string
      providerUserId: string
      directoryUserId?: string
      workspaceId?: string
      disabled?: boolean
    }
  ): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
          provider_channel_id, communication_channel_ref, verified_at, disabled_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'channels/fixture', now(),
               CASE WHEN $7::boolean THEN now() END)
       RETURNING id`,
      [
        userId,
        row.medium,
        row.providerUserId,
        row.directoryUserId ?? null,
        row.workspaceId ?? null,
        `conversation-${randomUUID()}`,
        row.disabled === true,
      ]
    )
    return rows[0]!.id
  }

  /** The account row that stands for a Slack or Teams key. */
  function accountOf(userId: string, key: Key): Promise<string> {
    return account(userId, {
      medium: key.medium,
      providerUserId:
        key.medium === 'slack' ? key.providerAccountId : `29:${key.providerAccountId}`,
      directoryUserId: key.medium === 'teams' ? key.providerAccountId : undefined,
      workspaceId: key.providerScopeId,
    })
  }

  /** An active identity of the key with its account row. */
  async function link(userId: string, key: Key) {
    return {
      key,
      identityId: await identity(userId, key),
      accountId: await accountOf(userId, key),
    }
  }

  /** `active`, or the reason the identity ended with. */
  async function identityState(id: string): Promise<string> {
    const { rows } = await pool.query<{ state: string }>(
      `SELECT CASE WHEN disabled_at IS NULL THEN 'active' ELSE disabled_reason END AS state
         FROM external_channel_identities WHERE id = $1`,
      [id]
    )
    return rows[0]!.state
  }

  async function activeAccounts(ids: string[]): Promise<string[]> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM workflow_approval_medium_accounts
        WHERE id = ANY($1::uuid[]) AND disabled_at IS NULL`,
      [ids]
    )
    const active = new Set(rows.map(row => row.id))
    return ids.filter(id => active.has(id))
  }

  /** The member's stored exclusions, oldest first. */
  async function exclusionsOf(userId: string): Promise<StoredExclusion[]> {
    const { rows } = await pool.query(
      `SELECT id, scope_kind, provider_scope_id, created_by, reverted_by,
              reverted_at IS NULL AS active
         FROM external_channel_exclusions WHERE user_id = $1 ORDER BY created_at, id`,
      [userId]
    )
    return rows.map(row => ({
      id: row.id,
      scope:
        row.provider_scope_id === null
          ? { kind: row.scope_kind }
          : { kind: row.scope_kind, providerScopeId: row.provider_scope_id },
      createdBy: row.created_by,
      revertedBy: row.reverted_by,
      active: row.active,
    }))
  }

  async function begin(): Promise<PoolClient> {
    const client = await pool.connect()
    await client.query('BEGIN')
    return client
  }

  /** Waits until this many backends of the database wait for a lock. */
  async function waitForBlocked(count: number): Promise<void> {
    const deadline = Date.now() + 10_000
    for (;;) {
      const { rows } = await pool.query<{ blocked: number }>(
        `SELECT count(*)::int AS blocked FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
      )
      if (rows[0]!.blocked === count) return
      if (Date.now() > deadline) {
        throw new Error(`expected ${count} blocked backends, saw ${rows[0]!.blocked}`)
      }
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }

  return {
    pool,
    drop,
    member,
    identity,
    account,
    accountOf,
    link,
    identityState,
    activeAccounts,
    exclusionsOf,
    begin,
    waitForBlocked,
  }
}

export type ExclusionDatabase = Awaited<ReturnType<typeof createExclusionDatabase>>
