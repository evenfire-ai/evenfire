import { config } from '../config.js'
import {
  type DbClient,
  type DbTransactionClient,
  assertCarrierTransactionAlive,
  boundCarrierTransactionIdleTimeout,
  pool,
  withTransaction,
} from '../db.js'
import type { K8sGateway } from '../k8s.js'
import type {
  CommunicationChannelAccessIssue,
  CommunicationChannelGrant,
} from './communicationChannelAccessSave.js'
import { grantAgentAdditively } from './directory/index.js'
import type { ActingAdmin } from './identity/adminActor.js'
import { writeInWaitingTransaction } from './identity/adminEffect.js'
import { K8sNotFoundError } from './resourceService.js'

/** A grant whose agent exists and whose listed subjects can receive it. */
export type PreparedCommunicationChannelGrant = CommunicationChannelGrant & {
  contextRef: string | null
  operatorSub: ActingAdmin
}

export type CommunicationChannelGrantPreparation =
  | { kind: 'ready'; grant: PreparedCommunicationChannelGrant }
  | { kind: 'host_missing'; errors: CommunicationChannelAccessIssue[] }
  | { kind: 'subject_not_found'; userIds: string[]; teamIds: string[] }

/** Kubernetes accepted a channel write and dropped `field`, which its CRD does not declare. */
export class CommunicationChannelFieldDroppedError extends Error {
  constructor(readonly field: string) {
    super(`CommunicationChannel ${field} was not persisted by Kubernetes`)
    this.name = 'CommunicationChannelFieldDroppedError'
  }
}

/**
 * PostgreSQL accepts other spellings of a uuid, but a channel list is compared
 * as text with the stored ids, so another spelling would never admit anybody.
 */
const CANONICAL_UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

async function withoutRow(db: DbClient, sql: string, ids: string[]): Promise<string[]> {
  const candidates = ids.filter(id => CANONICAL_UUID.test(id))
  const found = candidates.length > 0 ? (await db.query(sql, [candidates])).rows : []
  const existing = new Set(found.map(row => (row as { id: string }).id))
  return ids.filter(id => !existing.has(id))
}

/** `null` when the Host does not exist; `contextRef` is null when it names no Context. */
async function readHostContextRef(
  gateway: K8sGateway,
  agentName: string
): Promise<{ contextRef: string | null } | null> {
  if (!agentName) return null
  try {
    const host = (await gateway.getResource('hosts', agentName, config.hostsNamespace)) as {
      spec?: { contextRef?: unknown }
    }
    const contextRef = host.spec?.contextRef
    return {
      contextRef: typeof contextRef === 'string' && contextRef.trim() ? contextRef : null,
    }
  } catch (err) {
    if (err instanceof K8sNotFoundError) return null
    throw err
  }
}

/** Reads what a grant needs, before anything is written. */
export async function prepareCommunicationChannelGrant(params: {
  gateway: K8sGateway
  grant: CommunicationChannelGrant
  operatorSub: ActingAdmin
}): Promise<CommunicationChannelGrantPreparation> {
  const { gateway, grant, operatorSub } = params
  const host = await readHostContextRef(gateway, grant.agentName)
  if (!host) {
    return {
      kind: 'host_missing',
      errors: [{ field: 'spec.hostRef', message: `agent "${grant.agentName}" does not exist` }],
    }
  }
  if (grant.subjects.kind === 'listed') {
    const userIds = await withoutRow(
      pool,
      `SELECT id::text AS id FROM users WHERE id = ANY($1::uuid[]) AND lifecycle_state = 'active'`,
      grant.subjects.userIds
    )
    const teamIds = await withoutRow(
      pool,
      `SELECT id::text AS id FROM teams WHERE id = ANY($1::uuid[])`,
      grant.subjects.teamIds
    )
    if (userIds.length + teamIds.length > 0) return { kind: 'subject_not_found', userIds, teamIds }
  }
  return { kind: 'ready', grant: { ...grant, contextRef: host.contextRef, operatorSub } }
}

/**
 * Writes a channel and, when the save grants, the grants with it. The grants
 * commit only after Kubernetes accepted the channel with every field, so nobody
 * is granted for a channel that was refused. A save without a grant opens no
 * transaction, and `write` checks its administrator itself.
 *
 * The two stores have no common commit. `undoWrite` takes the channel write
 * back when Kubernetes dropped a field, and also when the commit fails if
 * `undoOnFailedCommit` is set. A write whose answer is lost is not taken back,
 * because its result is unknown.
 */
export async function writeCommunicationChannel(params: {
  grant: PreparedCommunicationChannelGrant | null
  /** `beforeKubernetesWrite` must run just before the write reaches Kubernetes. */
  write: (options?: { beforeKubernetesWrite: () => Promise<void> }) => Promise<unknown>
  /**
   * Checks the administrator inside of the transaction with the grants, as the last
   * question before the write reaches Kubernetes.
   */
  check: (db: DbTransactionClient) => Promise<void>
  findDroppedField: (written: unknown) => string | null
  /** Runs also for somebody who is no administrator any more. */
  undoWrite: (written: unknown) => Promise<void>
  undoOnFailedCommit: boolean
}): Promise<{ channel: unknown; usersGranted: number }> {
  const { grant, write, check, findDroppedField, undoWrite, undoOnFailedCommit } = params
  const accepted: { channel?: unknown } = {}
  const writeAndCheck = async (options?: Parameters<typeof write>[0]): Promise<unknown> => {
    const channel = await write(options)
    accepted.channel = channel
    const droppedField = findDroppedField(channel)
    if (droppedField) throw new CommunicationChannelFieldDroppedError(droppedField)
    return channel
  }
  try {
    if (!grant) return { channel: await writeAndCheck(), usersGranted: 0 }
    return await withTransaction(async db => {
      // The transaction waits for Kubernetes, so its idle time is bounded.
      await boundCarrierTransactionIdleTimeout(db)
      // The operator who saves the channel is the operator of the events.
      const { usersGranted } = await grantAgentAdditively({ db, ...grant, detailRef: null })
      const channel = await writeInWaitingTransaction(
        async () => {
          await assertCarrierTransactionAlive(db)
          await check(db)
        },
        beforeKubernetesWrite => writeAndCheck({ beforeKubernetesWrite })
      )
      return { channel, usersGranted }
    })
  } catch (err) {
    const dropped = err instanceof CommunicationChannelFieldDroppedError
    if ('channel' in accepted && (dropped || undoOnFailedCommit)) await undoWrite(accepted.channel)
    throw err
  }
}
