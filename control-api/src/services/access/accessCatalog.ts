import type { Logger } from 'pino'
import { config } from '../../config.js'
import type { DbClient } from '../../db.js'
import { safeErrorLogMessage } from '../../http/errorHandler.js'
import type { K8sGateway } from '../../k8s.js'
import {
  type McpServerConsentInput,
  mcpServerConsentConfig,
} from '../../oauth/mcpServerConsentConfig.js'
import { type GrantScope, buildMcpServerGrantKey } from '../../oauth/mcpServerOAuthSpec.js'
import { type McpServerGrantKey, mcpServerGrantsExist } from '../../oauth/store.js'
import type { AgentDirectoryEntry } from '../directory/accessReconciliation.js'
import { RECIPE_NAMESPACES } from '../workflows/recipeNamespaces.js'
import { type SandboxApp, projectSandboxApp, textOrNull } from '../workflows/sandboxApps.js'
import {
  WITHOUT_RUNS_SELECTOR,
  WORKFLOW_RECIPE_PLURAL,
  asRecord,
  getResourceName,
  getResourceNamespace,
  hasOnDemandTrigger,
  isOnDemandActorAllowed,
} from '../workflows/workflowRecipeAccessService.js'
import { isLive } from './brokerHostBinding.js'
import {
  type CatalogAccess,
  type CatalogErrorCode,
  type CatalogSection,
  type Section,
  catalogSection,
} from './catalogSections.js'
import { type ContextAccess, contextAccessOf } from './contextAccess.js'
import { type HostAccess, hostAccessOf, hostsToRead } from './hostAccess.js'
import { type ReachedResources, consentAccess } from './mcpConsentAccess.js'
import {
  type AgentHostRead,
  type ConnectorEntry,
  type McpServerCR,
  allowlistsOfLiveContexts,
  classifyConnector,
  filterInvocable,
  readAgentHosts,
  resolveConnectorOAuth,
} from './mcpInvocable.js'
import { ACCESS_READ_TIMEOUT_MS, isReadTimeout, withReadDeadline } from './readDeadline.js'
import { type WorkflowAccess, recipeKey, workflowAccessOf } from './workflowAccess.js'

export interface CatalogHost {
  name: string
  displayName: string
  contextRef: string | null
  gfsSubject: AgentDirectoryEntry['gfsSubject']
  access: CatalogAccess
}

export interface CatalogContext {
  id: string
  displayName: string | null
  access: CatalogAccess
}

/** Its access is that of the hosts with the same `contextRef`. */
export interface CatalogConnector {
  contextRef: string
  name: string
  provider?: string
  authKind?: ConnectorEntry['authKind']
  grantScope?: GrantScope
  /** `unknown`: the account the server needs could not be read. */
  status: ConnectorEntry['status'] | 'unknown'
  invocable: boolean
  /** Null when it depends on a Host that could not be read. */
  canConnect: boolean | null
}

export type CatalogApp = SandboxApp & { access: CatalogAccess }

export interface CatalogWorkflow {
  namespace: string
  name: string
  phase: string | null
  createdAt: string | null
  triggerableByUser: boolean
  access: CatalogAccess
}

export interface AccessCatalog {
  teams: Array<{ id: string; name: string }>
  sections: {
    hosts: Section<CatalogHost>
    contexts: Section<CatalogContext>
    connectors: Section<CatalogConnector>
    apps: Section<CatalogApp>
    workflows: Section<CatalogWorkflow>
  }
}

type Resource = Record<string, unknown>
/** How many of the Hosts that could not be read a log line names. */
const LOGGED_HOSTS = 5
/** Without a grant of its kind a section is known to be empty, whatever another one read. */
const NOTHING_REACHED: Section<never> = { status: 'ok', items: [] }
/** What a LIST gave; `undefined` when no section needed it. */
type Listed = { items: Resource[] } | { failure: CatalogErrorCode } | undefined

const failuresOf = (...lists: Listed[]): CatalogErrorCode[] =>
  lists.flatMap(list => (list && 'failure' in list ? [list.failure] : []))
const itemsOf = (list: Listed): Resource[] => (list && 'items' in list ? list.items : [])
const failureCode = (error: unknown): CatalogErrorCode =>
  isReadTimeout(error) ? 'timeout' : 'source_unavailable'

/** Only what is shown of an access: not, for a recipe, which teams approve it. */
const shownAccess = ({ direct, teams }: CatalogAccess): CatalogAccess => ({
  direct,
  teams: teams.map(({ teamId }) => ({ teamId })),
})

const byText =
  <T>(text: (item: T) => string) =>
  (a: T, b: T) =>
    text(a) < text(b) ? -1 : text(a) > text(b) ? 1 : 0

interface Reached extends ReachedResources {
  recipes: ReadonlyMap<string, WorkflowAccess>
  teamNames: Array<{ id: string; name: string }>
}

/** One query after another, so that a request holds one connection of the pool at most. */
async function readReached(
  db: Pick<DbClient, 'query'>,
  userId: string,
  asks: (...sections: CatalogSection[]) => boolean,
  signal: AbortSignal
): Promise<Reached> {
  const read = async <T>(needed: boolean, query: () => Promise<Map<string, T>>) => {
    signal.throwIfAborted()
    return needed ? query() : new Map<string, T>()
  }
  const hosts: Map<string, HostAccess> = await read(asks('hosts', 'connectors'), () =>
    hostAccessOf(db, userId)
  )
  const contexts: Map<string, ContextAccess> = await read(asks('contexts', 'connectors'), () =>
    contextAccessOf(db, userId)
  )
  const recipes: Map<string, WorkflowAccess> = await read(asks('apps', 'workflows'), () =>
    workflowAccessOf(db, userId)
  )
  // Connectors need the access to Hosts and Contexts, but show none.
  const shown: CatalogAccess[] = [
    ...(asks('hosts') ? hosts.values() : []),
    ...(asks('contexts') ? contexts.values() : []),
    ...recipes.values(),
  ]
  const teamIds = new Set(shown.flatMap(({ teams }) => teams.map(({ teamId }) => teamId)))
  if (teamIds.size === 0) return { hosts, contexts, recipes, teamNames: [] }
  signal.throwIfAborted()
  const { rows } = await db.query(
    `SELECT t.id::text AS id, t.name
       FROM teams t
      WHERE t.id = ANY($1::uuid[])
      ORDER BY LOWER(t.name), t.name, t.id`,
    [[...teamIds]]
  )
  return { hosts, contexts, recipes, teamNames: rows as Reached['teamNames'] }
}

function hostItems(
  reads: ReadonlyMap<string, AgentHostRead>,
  access: ReadonlyMap<string, HostAccess>
): CatalogHost[] {
  return [...reads]
    .flatMap(([hostRef, read]) =>
      read.kind === 'visible'
        ? [
            {
              name: read.directoryEntry.name,
              displayName: read.directoryEntry.displayName,
              contextRef: textOrNull(read.host.spec?.contextRef) || null,
              gfsSubject: {
                type: read.directoryEntry.gfsSubject.type,
                id: read.directoryEntry.gfsSubject.id,
              },
              access: shownAccess(access.get(hostRef)!),
            },
          ]
        : []
    )
    .sort(byText(host => host.name))
}

/** A grant names a Context by its name or, for those written outside the admin API, its alias. */
function contextItems(
  contexts: readonly Resource[],
  access: ReadonlyMap<string, ContextAccess>
): CatalogContext[] {
  const live = contexts.filter(context => isLive(asRecord(context.metadata) ?? undefined))
  return [...access]
    .flatMap(([id, granted]) => {
      const context =
        live.find(candidate => getResourceName(candidate) === id) ??
        live.find(candidate => asRecord(candidate.spec)?.contextId === id)
      if (!context) return []
      const displayName = textOrNull(asRecord(context.spec)?.displayName)
      return [{ id, displayName, access: shownAccess(granted) }]
    })
    .sort(byText(context => context.id))
}

interface AllowedServer {
  contextRef: string
  server: McpServerCR & { metadata: { name: string } }
}

/** The servers that the Contexts of `hosts` enable, one per Context and server. */
function allowedServers(
  hosts: readonly CatalogHost[],
  allowlists: ReadonlyMap<string, ReadonlySet<string>>,
  servers: readonly Resource[]
): AllowedServer[] {
  const byName = new Map(servers.map(server => [getResourceName(server), server]))
  const contextRefs = new Set(hosts.flatMap(({ contextRef }) => (contextRef ? [contextRef] : [])))
  return [...contextRefs]
    .flatMap(contextRef =>
      [...(allowlists.get(contextRef) ?? [])].flatMap(name => {
        const server = byName.get(name)
        return server ? [{ contextRef, server: server as unknown as AllowedServer['server'] }] : []
      })
    )
    .sort(byText(({ contextRef, server }) => `${contextRef}/${server.metadata.name}`))
}

/** Which of `allowed` have the account they need, by position; null when it could not be read. */
async function connectedServers(
  db: Pick<DbClient, 'query'>,
  userId: string,
  allowed: readonly AllowedServer[],
  timeoutMs: number,
  log: Logger
): Promise<ReadonlySet<number> | null> {
  const asked: Array<{ position: number; key: McpServerGrantKey }> = []
  allowed.forEach(({ contextRef, server }, position) => {
    const resolved = resolveConnectorOAuth(server)
    const key =
      resolved &&
      buildMcpServerGrantKey(resolved, {
        mcpServerName: server.metadata.name,
        mcpServersNamespace: config.mcpServersNamespace,
        userId,
        contextId: contextRef,
      })
    if (key) asked.push({ position, key })
  })
  try {
    const exist = await withReadDeadline(
      () =>
        mcpServerGrantsExist(
          db,
          asked.map(({ key }) => key)
        ),
      timeoutMs
    )
    return new Set(asked.filter((_, i) => exist[i]).map(({ position }) => position))
  } catch (error) {
    log.warn({ err: safeErrorLogMessage(error) }, 'access catalog could not read OAuth accounts')
    return null
  }
}

/**
 * Whether the user may connect the account the server asks for: what asking for
 * the authorize URL would answer, as far as the server's configuration and the
 * user's access decide it. `server` is the whole resource, not a projection:
 * the configuration check reads blocks that are never shown.
 */
function canConnect(
  { contextRef, server }: AllowedServer,
  reached: ReachedResources,
  hostReads: ReadonlyMap<string, AgentHostRead>
): boolean | null {
  const consent = mcpServerConsentConfig(server as McpServerConsentInput)
  if (consent.kind !== 'ok') return false
  const access = consentAccess({
    grantScope: consent.grantScope,
    reached,
    // Others may enable the server too, but this one already decides: for a personal
    // account, the Host that shows the server allows it.
    enablingContexts: new Set([contextRef]),
    hostReads,
  })
  return access === 'unknown' ? null : access === 'allowed'
}

const recipeRef = (recipe: Resource) => ({
  namespace: getResourceNamespace(recipe),
  name: getResourceName(recipe),
})

function appItem(recipe: Resource, access: WorkflowAccess): CatalogApp[] {
  if (!asRecord(asRecord(recipe.spec)?.ui)) return []
  return [{ ...projectSandboxApp(recipe), access: shownAccess(access) }]
}

const workflowItem = (recipe: Resource, access: WorkflowAccess): CatalogWorkflow => ({
  ...recipeRef(recipe),
  phase: textOrNull(asRecord(recipe.status)?.phase),
  createdAt: textOrNull(asRecord(recipe.metadata)?.creationTimestamp),
  triggerableByUser: hasOnDemandTrigger(recipe) && isOnDemandActorAllowed(recipe, 'user'),
  access: shownAccess(access),
})

/**
 * What `userId` reaches, directly or through any of their active teams, in the
 * asked `sections`. It does not authenticate: the caller must take `userId` from
 * a principal it has already verified.
 *
 * Every item is built field by field: a resource holds addresses, Secret names,
 * environment values and OAuth coordinates that must not leave.
 *
 * A failure to read Kubernetes or the OAuth accounts is told in the sections that
 * depend on that read. One to read the user's access throws: a `TimeoutError`
 * past the deadline, or the database error.
 */
export async function readAccessCatalog(opts: {
  db: Pick<DbClient, 'query'>
  gateway: Pick<K8sGateway, 'getResource' | 'listResource'>
  userId: string
  sections: ReadonlySet<CatalogSection>
  log: Logger
  readTimeoutMs?: number
}): Promise<AccessCatalog> {
  const { db, gateway, userId, log, readTimeoutMs = ACCESS_READ_TIMEOUT_MS } = opts
  const asks = (...sections: CatalogSection[]) => sections.some(s => opts.sections.has(s))

  const reached = await withReadDeadline(
    signal => readReached(db, userId, asks, signal),
    readTimeoutMs
  )
  // Empty when no asked section needs them, so nothing below reads for it.
  const { hosts, contexts, recipes } = reached
  const needsConnectors = asks('connectors') && hosts.size > 0

  const list = async (
    needed: boolean,
    source: string,
    read: (signal: AbortSignal) => Promise<unknown[]>
  ): Promise<Listed> => {
    if (!needed) return undefined
    try {
      return { items: (await withReadDeadline(read, readTimeoutMs)) as Resource[] }
    } catch (error) {
      log.warn({ source, err: safeErrorLogMessage(error) }, 'access catalog could not list')
      return { failure: failureCode(error) }
    }
  }
  const [hostReads, contextList, serverList, recipeList] = await Promise.all([
    readAgentHosts(gateway, config.hostsNamespace, hostsToRead(hosts), {
      timeoutMs: readTimeoutMs,
    }),
    list(needsConnectors || (asks('contexts') && contexts.size > 0), 'contexts', signal =>
      gateway.listResource('contexts', config.contextsNamespace, signal)
    ),
    list(needsConnectors, 'mcpservers', signal =>
      gateway.listResource('mcpservers', config.mcpServersNamespace, signal)
    ),
    list(recipes.size > 0, 'workflowrecipes', async signal => {
      const lists = await Promise.all(
        RECIPE_NAMESPACES.map(namespace =>
          gateway.listResource(WORKFLOW_RECIPE_PLURAL, namespace, signal, {
            labelSelector: WITHOUT_RUNS_SELECTOR,
          })
        )
      )
      return lists.flat()
    }),
  ])
  const unreadHosts = [...hostReads].flatMap(([hostRef, read]) =>
    read.kind === 'failed' ? [{ hostRef, error: read.error }] : []
  )
  const hostFailures = [...new Set(unreadHosts.map(({ error }) => failureCode(error)))]
  if (unreadHosts.length > 0) {
    // One line for all: with the apiserver down there is a failure per Host.
    log.warn(
      {
        failed: unreadHosts.length,
        codes: hostFailures,
        hostRefs: unreadHosts.slice(0, LOGGED_HOSTS).map(({ hostRef }) => hostRef),
        err: safeErrorLogMessage(unreadHosts[0]!.error),
      },
      'access catalog could not read some Hosts'
    )
  }

  const visibleHosts = hostItems(hostReads, hosts)
  const connectors = async (): Promise<Section<CatalogConnector>> => {
    if (!needsConnectors) return NOTHING_REACHED
    const allowlists = allowlistsOfLiveContexts(itemsOf(contextList))
    const allowed = allowedServers(visibleHosts, allowlists, itemsOf(serverList))
    const connected = await connectedServers(db, userId, allowed, readTimeoutMs, log)
    const items = allowed.map((allowedServer, position): CatalogConnector => {
      const { contextRef, server } = allowedServer
      const { name } = server.metadata
      const { provider, authKind, grantScope, status } = classifyConnector(
        server,
        new Set(connected?.has(position) ? [name] : [])
      )
      return {
        contextRef,
        name,
        ...(provider ? { provider } : {}),
        ...(authKind ? { authKind } : {}),
        ...(grantScope ? { grantScope } : {}),
        status: connected || status === 'no_oauth' ? status : 'unknown',
        invocable: filterInvocable(new Set([name]), [server], config.mcpServersNamespace).has(name),
        canConnect: canConnect(allowedServer, reached, hostReads),
      }
    })
    return catalogSection({
      list: failuresOf(contextList, serverList),
      elements: [...hostFailures, ...(connected ? [] : ['grant_status_unavailable' as const])],
      items,
    })
  }
  const ofRecipes = <T>(item: (recipe: Resource, access: WorkflowAccess) => T[]): Section<T> =>
    catalogSection({
      list: failuresOf(recipeList),
      elements: [],
      items: [...itemsOf(recipeList)]
        .sort(byText(recipe => recipeKey(recipeRef(recipe))))
        .flatMap(recipe => {
          const access = recipes.get(recipeKey(recipeRef(recipe)))
          return access ? item(recipe, access) : []
        }),
    })
  const ifAsked = async <T>(
    section: CatalogSection,
    build: () => Section<T> | Promise<Section<T>>
  ): Promise<Section<T>> => (asks(section) ? build() : { status: 'not_requested' })

  const sections = {
    hosts: await ifAsked('hosts', () =>
      catalogSection({ list: [], elements: hostFailures, items: visibleHosts })
    ),
    contexts: await ifAsked('contexts', () =>
      contexts.size === 0
        ? NOTHING_REACHED
        : catalogSection({
            list: failuresOf(contextList),
            elements: [],
            items: contextItems(itemsOf(contextList), contexts),
          })
    ),
    connectors: await ifAsked('connectors', connectors),
    apps: await ifAsked('apps', () => ofRecipes(appItem)),
    workflows: await ifAsked('workflows', () =>
      ofRecipes((recipe, access) => [workflowItem(recipe, access)])
    ),
  }
  const shown = new Set(
    [sections.hosts, sections.contexts, sections.apps, sections.workflows].flatMap(section =>
      'items' in section
        ? section.items.flatMap(({ access }) => access.teams.map(({ teamId }) => teamId))
        : []
    )
  )
  return { teams: reached.teamNames.filter(({ id }) => shown.has(id)), sections }
}
