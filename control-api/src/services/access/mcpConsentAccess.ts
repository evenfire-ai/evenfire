import type { DbClient } from '../../db.js'
import { safeErrorLogMessage } from '../../http/errorHandler.js'
import type { K8sGateway } from '../../k8s.js'
import type { GrantScope } from '../../oauth/mcpServerOAuthSpec.js'
import { isCanonicalUuid, isLive, isValidK8sName } from './brokerHostBinding.js'
import { type ContextAccess, contextAccessOf } from './contextAccess.js'
import { type HostAccess, hostAccessOf } from './hostAccess.js'
import {
  type AgentHostRead,
  allowlistsOfLiveContexts,
  contextAllowlist,
  isK8sResourceNotFound,
  readAgentHosts,
} from './mcpInvocable.js'
import { withReadDeadline } from './readDeadline.js'

/** `unknown`: nothing read so far grants access, and a Host that counts was not read. */
export type ConsentAccess = 'allowed' | 'denied' | 'unknown'

/** Everything a user reaches, from `contextAccessOf` and `hostAccessOf`. */
export interface ReachedResources {
  contexts: ReadonlyMap<string, ContextAccess>
  hosts: ReadonlyMap<string, HostAccess>
}

/**
 * Whether entering a Host this way lets the user connect an account used by its
 * Context. A shared account serves everyone in the Context, so only a direct
 * assignment counts for it; a personal one serves its owner alone.
 */
const hostCounts = (grantScope: GrantScope, access: HostAccess): boolean =>
  grantScope === 'user' || access.direct

/**
 * Whether a user may connect an account of `grantScope` for a server that
 * `enablingContexts` (names of live Contexts) enable: they are granted one of
 * those Contexts directly, or enter a visible Host that uses one. A Context
 * granted only to a team does not count without a Host, because no chat of the
 * user would be served that account.
 *
 * Pure: a Host missing from `hostReads` is one not read.
 */
export function consentAccess(input: {
  grantScope: GrantScope
  reached: ReachedResources
  enablingContexts: ReadonlySet<string>
  hostReads: ReadonlyMap<string, AgentHostRead>
}): ConsentAccess {
  const { grantScope, reached, enablingContexts, hostReads } = input
  for (const [contextId, access] of reached.contexts) {
    if (access.direct && enablingContexts.has(contextId)) return 'allowed'
  }
  let unread = false
  for (const [hostRef, access] of reached.hosts) {
    if (!hostCounts(grantScope, access)) continue
    const read = hostReads.get(hostRef)
    if (!read || read.kind === 'failed') {
      unread = true
    } else if (read.kind === 'visible') {
      const contextRef = read.host.spec?.contextRef
      if (contextRef && enablingContexts.has(contextRef)) return 'allowed'
    }
  }
  return unread ? 'unknown' : 'denied'
}

// Without the status of the cause: the error handler forwards an apiserver 4xx
// as it is, and a 403 of its RBAC would read as a denial of the user's access.
const unreadable = (what: string, cause: unknown): Error =>
  new Error(`${what} could not be read: ${safeErrorLogMessage(cause)}`, { cause })

async function reachedBy(db: Pick<DbClient, 'query'>, userId: string): Promise<ReachedResources> {
  // One after the other: a query past the deadline keeps its connection until the
  // statement timeout, and the pool is small.
  return withReadDeadline(async signal => {
    const contexts = await contextAccessOf(db, userId)
    signal.throwIfAborted()
    return { contexts, hosts: await hostAccessOf(db, userId) }
  })
}

/** Reads the Hosts that count, only if they are needed and until one of them allows. */
async function decideReadingHosts(
  opts: { gateway: Pick<K8sGateway, 'getResource'>; hostsNamespace: string },
  known: Omit<Parameters<typeof consentAccess>[0], 'hostReads'>
): Promise<boolean> {
  const decide = (hostReads: ReadonlyMap<string, AgentHostRead>) =>
    consentAccess({ ...known, hostReads })

  let hostReads: ReadonlyMap<string, AgentHostRead> = new Map()
  if (decide(hostReads) === 'unknown') {
    // Direct Hosts first: enough stalled Hosts of the teams would otherwise use up
    // the concurrency and the deadline before the one that allows is read.
    const counted = [...known.reached.hosts]
      .filter(([, access]) => hostCounts(known.grantScope, access))
      .sort(([, a], [, b]) => Number(b.direct) - Number(a.direct))
    hostReads = await readAgentHosts(
      opts.gateway,
      opts.hostsNamespace,
      counted.map(([hostRef]) => hostRef),
      reads => decide(reads) === 'allowed'
    )
  }
  const access = decide(hostReads)
  if (access === 'unknown') {
    for (const [hostRef, read] of hostReads) {
      if (read.kind === 'failed') throw unreadable(`Host ${hostRef}`, read.error)
    }
  }
  return access === 'allowed'
}

/**
 * Whether `userId` may connect their own account in `mcpServerName`: the rule,
 * by `consentAccess`, for consenting to (and completing consent for) a per-user
 * OAuth server. The grant is keyed by (user, server) and serves every Context
 * that enables the server, so any Context whose `spec.mcpServers` names it
 * counts.
 *
 * Deliberately ignores grant presence: the consent flow exists precisely for
 * servers that have no grant yet. It does not authenticate: the caller must
 * take `userId` from a principal it has already verified.
 *
 * A Host that cannot be read does not matter when something readable allows.
 * When nothing does, it throws rather than answering false, as it does for any
 * other failed read. Each read has a deadline.
 */
export async function userHasContextEnablingMcpServer(opts: {
  db: Pick<DbClient, 'query'>
  gateway: Pick<K8sGateway, 'listResource' | 'getResource'>
  contextsNamespace: string
  hostsNamespace: string
  userId: string
  mcpServerName: string
}): Promise<boolean> {
  const reached = await reachedBy(opts.db, opts.userId)
  if (reached.hosts.size === 0 && ![...reached.contexts.values()].some(c => c.direct)) return false

  const contexts = await withReadDeadline(signal =>
    opts.gateway.listResource('contexts', opts.contextsNamespace, signal)
  ).catch(error => {
    throw unreadable('Contexts', error)
  })
  const enablingContexts = new Set<string>()
  for (const [name, servers] of allowlistsOfLiveContexts(contexts)) {
    if (servers.has(opts.mcpServerName)) enablingContexts.add(name)
  }
  return decideReadingHosts(opts, { grantScope: 'user', reached, enablingContexts })
}

/**
 * Whether `userId` may act on the shared grant of Context `contextName`: the
 * access rule, by `consentAccess`, for consenting to, completing consent for and
 * revoking a context-scope OAuth server, whose grant belongs to one named
 * Context.
 *
 * The Context must exist by name in `contextsNamespace` and not be being
 * deleted. With `requireAllowlist` it must also allowlist `mcpServerName`
 * exactly. Revocation does not require it, so a member can still remove a grant
 * the Context no longer enables.
 *
 * A malformed name or a userId that is not a canonical UUID is a plain denial,
 * decided before any read. A not-found Context is a denial; failed reads are
 * treated as in `userHasContextEnablingMcpServer`.
 */
export async function userReachesContext(opts: {
  db: Pick<DbClient, 'query'>
  gateway: Pick<K8sGateway, 'getResource'>
  contextsNamespace: string
  hostsNamespace: string
  userId: string
  contextName: string
  mcpServerName: string
  requireAllowlist: boolean
}): Promise<boolean> {
  if (!isValidK8sName(opts.contextName) || !isCanonicalUuid(opts.userId)) return false

  let ctx: { metadata?: { name?: unknown; deletionTimestamp?: unknown }; spec?: object }
  try {
    ctx = (await withReadDeadline(signal =>
      opts.gateway.getResource('contexts', opts.contextName, opts.contextsNamespace, signal)
    )) as typeof ctx
  } catch (error) {
    if (isK8sResourceNotFound(error)) return false
    throw unreadable(`Context ${opts.contextName}`, error)
  }
  if (!ctx || ctx.metadata?.name !== opts.contextName || !isLive(ctx.metadata)) return false
  if (opts.requireAllowlist && !contextAllowlist(ctx).has(opts.mcpServerName)) return false

  return decideReadingHosts(opts, {
    grantScope: 'context',
    reached: await reachedBy(opts.db, opts.userId),
    enablingContexts: new Set([opts.contextName]),
  })
}
