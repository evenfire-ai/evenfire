import { createHash } from 'node:crypto'

/**
 * GFS mutation audit helpers shared by the grant, share and resource routes and
 * by services that revoke GFS access outside a request. This module imports no
 * route, middleware or service code, so a service can use it without loading
 * the HTTP layer.
 */

/** The query surface {@link auditMutation} needs; a pg client or pool satisfies it. */
export interface GfsAuditDb {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>
}

export type GfsAuditMutationParams = {
  actorKey: string
  targetKey: string
  op: string
  drive: string
  resourceId: string
  outcome: 'allowed' | 'denied'
  requestId?: string
  sourceIp?: string
  actorOnBehalfOf?: string | null
  desktopUserId?: string
  authoritySource?: 'user-session' | 'linked-admin'
}

/**
 * Append one INSERT-only audit row. Mirrors gfsc DbAuditSink content hashing;
 * the full prev_hash→row_hash chaining is completed in P4-S02, so prev_hash is
 * left null here (each row still carries a tamper-evident content row_hash).
 */
export async function auditMutation(
  db: GfsAuditDb,
  params: GfsAuditMutationParams
): Promise<string | null> {
  const gfsUri = `gfs://${params.drive}/${params.resourceId}`
  const rowHash = createHash('sha256')
    .update(
      [
        params.targetKey,
        params.op,
        gfsUri,
        params.outcome,
        params.actorOnBehalfOf === undefined ? params.actorKey : (params.actorOnBehalfOf ?? ''),
        params.desktopUserId ?? '',
        params.authoritySource ?? '',
        params.requestId ?? '',
      ].join(' ')
    )
    .digest('hex')
  const result = await db.query(
    `INSERT INTO gfs_audit
       (subject, actor_on_behalf_of, op, gfs_uri, outcome, source_ip, request_id,
        row_hash, desktop_user_id, authority_source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::uuid, $10)
     RETURNING sequence_no::text AS id`,
    [
      params.targetKey,
      params.actorOnBehalfOf === undefined ? params.actorKey : params.actorOnBehalfOf,
      params.op,
      gfsUri,
      params.outcome,
      params.sourceIp ?? null,
      params.requestId ?? null,
      rowHash,
      params.desktopUserId ?? null,
      params.authoritySource ?? null,
    ]
  )
  const row = result.rows[0] as { id?: unknown } | undefined
  return row?.id === null || row?.id === undefined ? null : String(row.id)
}

/** The `detail_ref` a GFS permission event carries for a set of permission bits. */
export function permissionsDetailRef(permissions: readonly string[]): string {
  return `gfs_permissions/${[...new Set(permissions)].sort().join('.')}`
}
