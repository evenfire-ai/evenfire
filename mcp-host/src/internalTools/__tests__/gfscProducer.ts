import * as path from 'path'

/**
 * The real gfs-controller producers of the responses the GFS tools receive, so
 * test fixtures are what gfsc emits rather than what a test believes it emits.
 * gfs-controller is another service: mcp-host's rootDir keeps a static import
 * out of the typecheck, so the modules load by path at test time. Load only
 * modules that need nothing beyond each other and Node built-ins (read,
 * envelope, accessibleStore): CI does not install gfs-controller's
 * dependencies for mcp-host, so a module that reaches one (the copy route
 * reaches pg) fails to load there.
 */

export interface GfscResource {
  resourceId: string
  drive: string
  parentResourceId: string | null
  name: string
  kind: 'file' | 'directory'
  pathCache: string | null
  version: number
  bytes: number
  blobKey: string | null
  contentSha256: string | null
  deletedAt: string | null
  updatedAt: string
}

export interface GfscResourceStore {
  getResource(drive: string, resourceId: string): Promise<GfscResource | null>
  listChildren(
    drive: string,
    parentResourceId: string,
    opts: { limit: number; afterName?: string; afterId?: string }
  ): Promise<GfscResource[]>
}

export interface AccessibleRow {
  resource_id: string
  drive: string
  parent_resource_id: string | null
  name: string
  kind: 'file' | 'directory'
  path_cache: string | null
  version: number
  bytes: number
  updated_at: string
  permissions: string[]
  sources: string[]
  covers_descendants: boolean
}

export interface GfscProducer {
  toView(resource: GfscResource): Record<string, unknown> & { gfsUri: string }
  ok<T>(data: T): { ok: true; data: T }
  statResource(store: GfscResourceStore, drive: string, resourceId: string): Promise<unknown>
  listChildren(
    store: GfscResourceStore,
    drive: string,
    parentResourceId: string,
    opts: { limit?: unknown; cursor?: string }
  ): Promise<unknown>
  /** gfsc's accessible-resource page for one subject, over the given database rows. */
  accessiblePage(drive: string, rows: AccessibleRow[]): Promise<unknown>
  /**
   * What gfsc's copy route answers for a copied root: the identity fields of
   * the root's view plus the copy counts (executeCopyRoute, which cannot load
   * here, projects exactly these keys).
   */
  copyResult(
    root: GfscResource,
    counts: { objects: number; files: number; folders: number; bytes: number }
  ): Record<string, unknown>
}

const GFSC_SRC = path.resolve(__dirname, '../../../../gfs-controller/src/')

async function load<T>(relative: string): Promise<T> {
  return (await import(path.join(GFSC_SRC, relative))) as T
}

export async function gfscProducer(): Promise<GfscProducer> {
  const read =
    await load<Pick<GfscProducer, 'toView' | 'statResource' | 'listChildren'>>('api/read.ts')
  const envelope = await load<Pick<GfscProducer, 'ok'>>('api/envelope.ts')
  const accessible = await load<{
    AccessibleResourceStore: new (db: { query(sql: string, params: unknown[]): unknown }) => {
      list(ctx: Record<string, unknown>): Promise<unknown>
    }
  }>('authz/accessibleStore.ts')
  return {
    copyResult: (root, counts) => {
      const { resourceId, rid, gfsUri, name, kind, version } = read.toView(root)
      return {
        requestId: '00000000-0000-4000-8000-000000000005',
        resourceId,
        rid,
        gfsUri,
        name,
        kind,
        version,
        ...counts,
      }
    },
    toView: read.toView,
    ok: envelope.ok,
    statResource: read.statResource,
    listChildren: read.listChildren,
    accessiblePage: (drive, rows) =>
      new accessible.AccessibleResourceStore({ query: async () => ({ rows }) }).list({
        drive,
        subjects: ['user:fixture-user'],
        isOperator: false,
        primarySubject: 'user:fixture-user',
      }),
  }
}

/** An in-memory store for gfsc's read API, keyed by drive and rid. */
export function memoryStore(resources: readonly GfscResource[]): GfscResourceStore {
  const rid = (id: string) => id.replace(/-/g, '').toLowerCase()
  return {
    getResource: async (drive, resourceId) =>
      resources.find(r => r.drive === drive && rid(r.resourceId) === rid(resourceId)) ?? null,
    listChildren: async (drive, parentResourceId, { limit }) =>
      resources
        .filter(r => r.drive === drive && r.parentResourceId === parentResourceId)
        .slice(0, limit),
  }
}
