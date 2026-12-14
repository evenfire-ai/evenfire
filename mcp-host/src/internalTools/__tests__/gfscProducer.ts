import { createHash } from 'crypto'
import * as path from 'path'

/**
 * The real gfs-controller producers of the responses the GFS tools receive, so
 * test fixtures are what gfsc emits rather than what a test believes it emits.
 * gfs-controller is another service: mcp-host's rootDir keeps a static import
 * out of the typecheck, so the modules load by path at test time. Load only
 * modules whose imports, followed to the end, are gfs-controller's own files
 * and Node built-ins (api/read, api/envelope, api/errors, api/write and
 * authz/accessibleStore are): CI does not install gfs-controller's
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
  /**
   * What gfsc answers an agent's `PUT /v1/resources/:rid/content` over
   * `current`: serveReplace plans the write with planWrite (If-Match required
   * for agents), and WriteStore.replace checks it with assertIfMatch, wrapped
   * as `precondition_failed` (assertVersion), then bumps the version and
   * stores the bytes and their SHA-256. Errors go through gfsc's toResponse.
   * planWrite, assertIfMatch, GfsError, toView, ok and toResponse are gfsc's
   * own. Three steps are copied, because their modules cannot load here
   * (api/serve.ts imports the copy route, which reaches pg; db/writeStore.ts
   * reaches pg itself), and each copy must change with its original:
   * - serve.ts `mapWritePlan`: WriteError → GfsError(path_invalid |
   *   precondition_failed);
   * - serve.ts `readContentBuffer`: `contentBase64` decoded, else `content` as
   *   UTF-8 (its canonical-base64 check is not copied: the client always
   *   sends Buffer.toString('base64'));
   * - writeStore.ts `assertVersion` and the `UPDATE … SET version = version + 1,
   *   bytes, content_sha256` of `WriteStore.replace`.
   */
  replaceContent(
    current: GfscResource,
    body: { content?: string; contentBase64?: string; ifMatch?: number }
  ): { status: number; body: unknown; updated?: GfscResource; bytes?: Buffer }
  /** What gfsc answers a mutation body over its cap (readJsonBody in serve.ts). */
  bodyTooLarge(maxBytes: number): { status: number; body: unknown }
}

const GFSC_SRC = path.resolve(__dirname, '../../../../gfs-controller/src/')

async function load<T>(relative: string): Promise<T> {
  return (await import(path.join(GFSC_SRC, relative))) as T
}

export async function gfscProducer(): Promise<GfscProducer> {
  const read =
    await load<Pick<GfscProducer, 'toView' | 'statResource' | 'listChildren'>>('api/read.ts')
  const envelope = await load<
    Pick<GfscProducer, 'ok'> & { toResponse(error: unknown): { status: number; body: unknown } }
  >('api/envelope.ts')
  const errors = await load<{
    GfsError: new (code: string, message: string) => Error
  }>('api/errors.ts')
  const write = await load<{
    planWrite(req: {
      op: 'replace'
      resourceId: string
      ifMatch: number | undefined
      isAgent: boolean
    }): unknown
    assertIfMatch(currentVersion: number | undefined, ifMatch: number | undefined): void
    WriteError: new (...args: never[]) => Error & { code: string }
  }>('api/write.ts')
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
    replaceContent: (current, body) => {
      try {
        try {
          write.planWrite({
            op: 'replace',
            resourceId: current.resourceId,
            ifMatch: body.ifMatch,
            isAgent: true,
          })
        } catch (err) {
          // Copy of serve.ts mapWritePlan.
          if (err instanceof write.WriteError)
            throw new errors.GfsError(
              err.code === 'invalid_request' ? 'path_invalid' : 'precondition_failed',
              err.message
            )
          throw err
        }
        try {
          write.assertIfMatch(current.version, body.ifMatch)
        } catch {
          // Copy of writeStore.ts assertVersion.
          throw new errors.GfsError(
            'precondition_failed',
            `If-Match ${body.ifMatch} does not match current version ${current.version}`
          )
        }
        // Copy of serve.ts readContentBuffer.
        const bytes =
          body.contentBase64 !== undefined
            ? Buffer.from(body.contentBase64, 'base64')
            : Buffer.from(body.content ?? '', 'utf8')
        const updated: GfscResource = {
          ...current,
          version: current.version + 1,
          bytes: bytes.length,
          contentSha256: createHash('sha256').update(bytes).digest('hex'),
        }
        return { status: 200, body: envelope.ok(read.toView(updated)), updated, bytes }
      } catch (err) {
        return envelope.toResponse(err)
      }
    },
    bodyTooLarge: maxBytes =>
      envelope.toResponse(
        new errors.GfsError('payload_too_large', `request body exceeds ${maxBytes} bytes`)
      ),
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
