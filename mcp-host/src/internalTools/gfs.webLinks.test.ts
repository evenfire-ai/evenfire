import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseGfsResourceLink } from '@clerum/desktop-app-links'
import { seedAttachment } from '../__tests__/channelAttachmentTestHelpers'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../core/conversation/persistence/__tests__/testHelpers'
import { admittedFile } from '../core/tools/documentRead/__tests__/fixtures'
import { PNG_2X2_BASE64 } from '../llm/__tests__/codexImageFixtures'
import { resolveVisualDeliveryLimits } from '../visualInput/deliveryLimits'
import { projectGfsReceipt } from '../visualInput/messageProjection'
import {
  type GfsImageSource,
  VisualInputBudget,
  type VisualInputContext,
} from '../visualInput/policy'
import type { InternalToolDefinition, InternalToolExecutionOptions } from '../workflow/types'
import {
  type GfscProducer,
  type GfscResource,
  gfscProducer,
  memoryStore,
} from './__tests__/gfscProducer'
import {
  createRetainedAttachmentByteLoader,
  hydrateActiveChannelAttachments,
  metadataAttachmentsFromHydrated,
} from './channelAttachmentHydration'
import { ChannelAttachmentStore } from './channelAttachmentStore'
import {
  GFS_TOOLS_WITHOUT_WEB_LINKS,
  GFS_TOOL_NAMES,
  buildGfsAttachmentSaveTools,
  buildGfsCopyTools,
  buildGfsReadTools,
  buildGfsWriteTools,
} from './gfs'
import { createGfscClient } from './gfsClient'
import { GfsDownloadStore } from './gfsDownloadStore'
import { GFS_FILE_LIMITS } from './gfsFilePolicy'

/**
 * EvenDrive web links in GFS tool results, through each tool's real execute
 * and the real gfsc client. Only fetch is replaced, and it answers with what
 * gfs-controller's own read, list, accessible, create, rename and copy code
 * produce. Workspace deliveries land in a real download store.
 */

// The store refuses downloads below its free-space floor, so the volume is
// reported as mostly free whatever the machine running the test has left.
vi.mock('node:fs/promises', async original => {
  const real = await original<typeof fs>()
  return {
    ...real,
    statfs: async (target: string) => {
      const volume = await real.statfs(target, { bigint: true })
      return { ...volume, bsize: 1n, blocks: 1n << 40n, bavail: 1n << 39n }
    },
  }
})

const BASE = 'https://profile.example.com'
const DRIVE = 'main'
const FOLDER_ID = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f'
const FOLDER_RID = FOLDER_ID.replace(/-/g, '')
const FILE_ID = '11111111-2222-4333-8444-555555555555'
const FILE_RID = FILE_ID.replace(/-/g, '')
const LARGE_ID = '66666666-7777-4888-8999-aaaaaaaaaaaa'
const LARGE_RID = LARGE_ID.replace(/-/g, '')
const IMAGE_ID = '77777777-8888-4999-8aaa-bbbbbbbbbbbb'
const IMAGE_RID = IMAGE_ID.replace(/-/g, '')
const CREATED_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'

function resource(overrides: Partial<GfscResource>): GfscResource {
  return {
    resourceId: FILE_ID,
    drive: DRIVE,
    parentResourceId: FOLDER_RID,
    name: 'notes.json',
    kind: 'file',
    pathCache: '/notes.json',
    version: 4,
    bytes: 0,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...overrides,
  }
}

// A text file whose own content looks like a gfsc view: reading it must return
// the bytes as they are.
const FILE_TEXT = JSON.stringify({ gfsUri: `gfs://${DRIVE}/${FILE_RID}`, note: 'user data' })
const PNG = Buffer.from(PNG_2X2_BASE64, 'base64')
const LARGE = Buffer.alloc(GFS_FILE_LIMITS.inlineTextBytes + 1, 'a')

const contents = new Map<string, Buffer>([
  [FILE_RID, Buffer.from(FILE_TEXT)],
  [LARGE_RID, LARGE],
  [IMAGE_RID, PNG],
])

const resources = [
  resource({ resourceId: FOLDER_ID, parentResourceId: null, name: 'Reports', kind: 'directory' }),
  resource({ bytes: Buffer.byteLength(FILE_TEXT) }),
  resource({ resourceId: LARGE_ID, name: 'big.csv', bytes: LARGE.byteLength }),
  resource({ resourceId: IMAGE_ID, name: 'chart', bytes: PNG.byteLength }),
]

let producer: GfscProducer
let host: string
let downloadStore: GfsDownloadStore
let callerWorkspacePath: string

beforeAll(async () => {
  producer = await gfscProducer()
  host = await fs.mkdtemp(join(tmpdir(), 'gfs-web-links-'))
  callerWorkspacePath = join(host, 'users', 'caller-a')
  await fs.mkdir(callerWorkspacePath, { recursive: true, mode: 0o700 })
  await fs.writeFile(join(callerWorkspacePath, 'upload.md'), '# uploaded from the workspace\n')
  downloadStore = new GfsDownloadStore(host)
  await downloadStore.initialize()
})

afterAll(async () => {
  await downloadStore.close()
  await fs.rm(host, { recursive: true, force: true })
})

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function ridOf(gfsUri: string): string {
  return gfsUri.slice(gfsUri.lastIndexOf('/') + 1)
}

async function gfsc(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input)
  const method = init?.method ?? 'GET'
  const store = memoryStore(resources)
  const stored = async (id: string) => {
    const found = await store.getResource(DRIVE, id)
    if (!found) throw new Error(`no fixture resource ${id}`)
    return found
  }
  if (url.pathname === '/v1/accessible') {
    const [folder] = resources
    return json(
      200,
      producer.ok(
        await producer.accessiblePage(DRIVE, [
          {
            resource_id: folder!.resourceId,
            drive: DRIVE,
            parent_resource_id: null,
            name: folder!.name,
            kind: 'directory',
            path_cache: folder!.pathCache,
            version: folder!.version,
            bytes: 0,
            updated_at: folder!.updatedAt,
            permissions: ['read'],
            sources: ['grant'],
            covers_descendants: true,
          },
        ])
      )
    )
  }
  if (url.pathname === '/v1/resolve') {
    const view = producer.ok(
      await producer.statResource(store, DRIVE, ridOf(url.searchParams.get('uri') ?? ''))
    )
    return json(200, view)
  }
  if (url.pathname === '/v1/copy' && method === 'POST') {
    const body = JSON.parse(String(init!.body)) as {
      drive: string
      sourceResourceId: string
      destinationParentId: string
      ifMatch: number
    }
    const copied = resource({
      resourceId: CREATED_ID,
      parentResourceId: body.destinationParentId,
      name: (await stored(body.sourceResourceId)).name,
      version: 0,
    })
    const counts = { objects: 1, files: 1, folders: 0, bytes: 0 }
    return json(201, producer.ok(producer.copyResult(copied, counts)))
  }
  const children = /^\/v1\/resources\/([^/]+)\/children$/.exec(url.pathname)
  if (children && method === 'POST') {
    const body = JSON.parse(String(init!.body)) as {
      name: string
      kind: 'file' | 'directory'
      content?: string
      contentBase64?: string
    }
    const bytes =
      body.contentBase64 !== undefined
        ? Buffer.from(body.contentBase64, 'base64').length
        : Buffer.byteLength(body.content ?? '')
    const created = resource({
      resourceId: CREATED_ID,
      parentResourceId: children[1]!,
      name: body.name,
      kind: body.kind,
      version: 1,
      bytes: body.kind === 'directory' ? 0 : bytes,
    })
    return json(201, producer.ok(producer.toView(created)))
  }
  if (children)
    return json(200, producer.ok(await producer.listChildren(store, DRIVE, children[1]!, {})))
  const content = /^\/v1\/resources\/([^/]+)\/content$/.exec(url.pathname)
  if (content && method === 'PUT') {
    const answer = producer.replaceContent(
      await stored(content[1]!),
      JSON.parse(String(init!.body))
    )
    return json(answer.status, answer.body)
  }
  if (content) {
    const view = (await producer.statResource(store, DRIVE, content[1]!)) as {
      gfsUri: string
      version: number
    }
    const bytes = contents.get(ridOf(view.gfsUri))!
    return new Response(new Uint8Array(bytes), {
      headers: {
        'content-type': 'application/octet-stream',
        'x-gfs-uri': view.gfsUri,
        'x-gfs-version': String(view.version),
        'content-length': String(bytes.byteLength),
      },
    })
  }
  const one = /^\/v1\/resources\/([^/]+)$/.exec(url.pathname)
  if (one && method === 'PATCH') {
    const body = JSON.parse(String(init!.body)) as { newName: string }
    const current = await stored(one[1]!)
    const renamed = { ...current, name: body.newName, version: current.version + 1 }
    return json(200, producer.ok(producer.toView(renamed)))
  }
  if (one) return json(200, producer.ok(await producer.statResource(store, DRIVE, one[1]!)))
  throw new Error(`unexpected gfsc request ${method} ${url.pathname}`)
}

const client = createGfscClient(
  {
    get: key => (key === 'MCP_HOST_GFS_TOKEN' ? 'fixture-gfs-access' : undefined),
    fetch: gfsc,
  },
  { maxRetryWaitMs: 0 }
)

const attachment = admittedFile('att-1', Buffer.from('hello'), 'text/plain')

type Delivery = 'inline' | 'workspace'

function tools(
  webLinkBase: string | null,
  delivery: Delivery = 'inline'
): Map<string, InternalToolDefinition> {
  const workspace =
    delivery === 'workspace'
      ? {
          downloadStore,
          callerIdentity: 'caller-a',
          callerWorkspacePath,
          retentionOwnerId: 'web-links-task',
        }
      : {}
  const all = [
    ...buildGfsReadTools(client, { referencedFiles: new Map(), webLinkBase, ...workspace }),
    ...buildGfsWriteTools(client, {
      webLinkBase,
      upload: {
        workspaceRoot: callerWorkspacePath,
        outputRoot: callerWorkspacePath,
        secretEntriesProvider: () => [],
      },
    }),
    ...buildGfsAttachmentSaveTools(client, [attachment], undefined, { webLinkBase }),
    ...buildGfsCopyTools(client, { webLinkBase }),
  ]
  return new Map(all.map(tool => [tool.name, tool]))
}

function visualInput(status: 'supported' | 'unsupported'): VisualInputContext {
  return {
    budget: new VisualInputBudget(),
    resolveCapability: async () =>
      status === 'supported'
        ? {
            status,
            provider: 'codex-subscription',
            deliveryLimits: resolveVisualDeliveryLimits('codex-subscription'),
            model: 'fixture-model',
            evidence: 'fixture-catalog',
          }
        : { status },
  }
}

interface Call {
  name: string
  args: Record<string, unknown>
  delivery?: Delivery
  visual?: 'supported' | 'unsupported'
}

async function runResult(webLinkBase: string | null, call: Call) {
  const tool = tools(webLinkBase, call.delivery).get(call.name)
  if (!tool) throw new Error(`${call.name} is not registered`)
  const options: InternalToolExecutionOptions = call.visual
    ? { visualInput: visualInput(call.visual) }
    : {}
  const result = await tool.execute(call.args, '', options)
  if (!result.success || result.content === undefined)
    throw new Error(`${call.name} failed: ${result.error}`)
  return { ...result, content: result.content }
}

async function run(webLinkBase: string | null, call: Call): Promise<string> {
  return (await runResult(webLinkBase, call)).content
}

/** Every object in the result that carries a gfsUri. */
function views(value: unknown): Array<Record<string, unknown>> {
  if (value === null || typeof value !== 'object') return []
  if (Array.isArray(value)) return value.flatMap(views)
  const record = value as Record<string, unknown>
  return [
    ...(typeof record.gfsUri === 'string' ? [record] : []),
    ...Object.values(record).flatMap(views),
  ]
}

function expectLinked(content: string, base: string): void {
  const found = views(JSON.parse(content))
  expect(found.length).toBeGreaterThan(0)
  for (const view of found) {
    expect(parseGfsResourceLink(view.webLink as string)?.uri).toBe(view.gfsUri)
    expect((view.webLink as string).startsWith(`${base}/open/files?`)).toBe(true)
  }
}

function expectUnlinked(content: string): void {
  const found = views(JSON.parse(content))
  expect(found.length).toBeGreaterThan(0)
  expect(content).not.toContain('webLink')
}

const target = (resourceId: string) => ({ drive: DRIVE, resourceId })

/**
 * Every tool result that carries a gfsc view, one row per tool and per read
 * path. `path` is what the result must show to prove that path ran.
 */
const LINKED: Array<[string, Call, Record<string, unknown>]> = [
  ['stat', { name: 'clerum__gfs_stat', args: target(FILE_RID) }, { ok: true }],
  [
    'resolve',
    { name: 'clerum__gfs_resolve', args: { uri: `gfs://${DRIVE}/${FILE_RID}` } },
    { ok: true },
  ],
  [
    'download',
    { name: 'clerum__gfs_download', args: target(FILE_RID), delivery: 'workspace' },
    { delivery: 'workspace_file' },
  ],
  [
    'write',
    { name: 'clerum__gfs_write', args: { ...target(FILE_RID), content: 'new', ifMatch: 4 } },
    { ok: true },
  ],
  [
    'create_file',
    {
      name: 'clerum__gfs_create_file',
      args: { drive: DRIVE, parentResourceId: FOLDER_RID, name: 'a.md', content: '# a' },
    },
    { ok: true },
  ],
  [
    'create_file_from_workspace',
    {
      name: 'clerum__gfs_create_file_from_workspace',
      args: { drive: DRIVE, path: 'upload.md', parentResourceId: FOLDER_RID, name: 'up.md' },
    },
    { path: 'upload.md', redaction: 'scanned' },
  ],
  [
    'write_from_workspace',
    {
      name: 'clerum__gfs_write_from_workspace',
      args: { ...target(FILE_RID), path: 'upload.md', ifMatch: 4 },
    },
    { path: 'upload.md', redaction: 'scanned' },
  ],
  [
    'create_folder',
    {
      name: 'clerum__gfs_create_folder',
      args: { drive: DRIVE, parentResourceId: FOLDER_RID, name: 'Drafts' },
    },
    { ok: true },
  ],
  [
    'rename',
    { name: 'clerum__gfs_rename', args: { ...target(FILE_RID), newName: 'b.json', ifMatch: 4 } },
    { ok: true },
  ],
  [
    'copy',
    {
      name: 'clerum__gfs_copy',
      args: {
        drive: DRIVE,
        sourceResourceId: FILE_RID,
        destinationParentId: FOLDER_RID,
        ifMatch: 4,
      },
    },
    { ok: true },
  ],
  [
    'save_attachment',
    {
      name: 'clerum__gfs_save_attachment',
      args: { drive: DRIVE, parentResourceId: FOLDER_RID, attachmentId: 'att-1' },
    },
    { attachmentId: 'att-1' },
  ],
  [
    'read: too large to inline, no workspace',
    { name: 'clerum__gfs_read', args: target(LARGE_RID) },
    { availability: 'workspace_delivery_unavailable' },
  ],
  [
    'read: image as reference, no visual input',
    { name: 'clerum__gfs_read', args: target(IMAGE_RID) },
    { delivery: 'reference_only', reason: 'image_input_unavailable_in_this_execution' },
  ],
  [
    'read: image as reference, model without image input',
    { name: 'clerum__gfs_read', args: target(IMAGE_RID), visual: 'unsupported' },
    { delivery: 'reference_only', reason: 'model_image_input_unsupported' },
  ],
  [
    'read: image input',
    { name: 'clerum__gfs_read', args: target(IMAGE_RID), visual: 'supported' },
    { delivery: 'image_input' },
  ],
  [
    'read: workspace file with the image included',
    {
      name: 'clerum__gfs_read',
      args: target(IMAGE_RID),
      delivery: 'workspace',
      visual: 'supported',
    },
    { delivery: 'workspace_file', visualDelivery: 'included' },
  ],
  [
    'read: workspace file without the image',
    {
      name: 'clerum__gfs_read',
      args: target(IMAGE_RID),
      delivery: 'workspace',
      visual: 'unsupported',
    },
    { delivery: 'workspace_file', visualDelivery: 'not_included' },
  ],
  [
    'read: workspace file that is not an image',
    { name: 'clerum__gfs_read', args: target(LARGE_RID), delivery: 'workspace' },
    { delivery: 'workspace_file', visualReason: 'not_image' },
  ],
]

describe('GFS tool results with a profile-ui base', () => {
  it('GFS_TOOL_NAMES names exactly the tools the builders register', () => {
    expect([...tools(BASE, 'workspace').keys()].sort()).toEqual([...GFS_TOOL_NAMES].sort())
  })

  it('cover every GFS tool outside the exclusion list', () => {
    const covered = new Set(LINKED.map(([, call]) => call.name))
    const all = [...tools(BASE, 'workspace').keys()]
    expect(all.filter(name => !GFS_TOOLS_WITHOUT_WEB_LINKS.has(name)).sort()).toEqual(
      [...covered].sort()
    )
  })

  it.each(LINKED)('%s carries a webLink next to each gfsUri', async (_label, call, path) => {
    const content = await run(BASE, call)
    expect(JSON.parse(content)).toMatchObject(path)
    expectLinked(content, BASE)
  })

  it('save_attachment links the resource it created', async () => {
    const content = await run(BASE, LINKED.find(([label]) => label === 'save_attachment')![1])
    const parsed = JSON.parse(content) as { resource: { data: { webLink?: string } } }
    expect(parsed.resource.data.webLink).toBeDefined()
  })

  it('read returns an inline file exactly as stored, even when it holds a gfsUri', async () => {
    expect(await run(BASE, { name: 'clerum__gfs_read', args: target(FILE_RID) })).toBe(FILE_TEXT)
  })

  it('list and accessible stay without webLink', async () => {
    expect([...GFS_TOOLS_WITHOUT_WEB_LINKS].sort()).toEqual([
      'clerum__gfs_accessible',
      'clerum__gfs_list',
    ])
    expectUnlinked(await run(BASE, { name: 'clerum__gfs_list', args: target(FOLDER_RID) }))
    expectUnlinked(await run(BASE, { name: 'clerum__gfs_accessible', args: { drive: DRIVE } }))
  })
})

describe('GFS tool results without a profile-ui base', () => {
  it.each(LINKED)('%s carries no webLink', async (_label, call, path) => {
    const content = await run(null, call)
    expect(JSON.parse(content)).toMatchObject(path)
    expectUnlinked(content)
  })
})

describe('an image input demoted to a reference', () => {
  const imageRead: Call = { name: 'clerum__gfs_read', args: target(IMAGE_RID), visual: 'supported' }

  async function delivered(webLinkBase: string | null) {
    const result = await runResult(webLinkBase, imageRead)
    const source = result.images?.[0]?.source as GfsImageSource | undefined
    if (!source) throw new Error('the read delivered no image')
    return { content: result.content, source }
  }

  function demotedResource(content: string, source: GfsImageSource) {
    const projected = projectGfsReceipt(content, source, 'image_input_limit_exceeded')
    const parsed = JSON.parse(projected ?? 'null') as {
      delivery: string
      resource: Record<string, unknown>
    }
    expect(parsed.delivery).toBe('reference_only')
    return parsed.resource
  }

  it('keeps the webLink the read gave', async () => {
    const { content, source } = await delivered(BASE)
    const resource = demotedResource(content, source)
    expect(parseGfsResourceLink(resource.webLink as string)?.uri).toBe(source.gfsUri)
  })

  it('has no webLink when the read had none', async () => {
    const { content, source } = await delivered(null)
    expect(demotedResource(content, source)).not.toHaveProperty('webLink')
  })

  it('drops a webLink that does not open the image', async () => {
    const { content, source } = await delivered(BASE)
    // Witness: the unchanged read keeps its webLink through the same projection.
    expect(parseGfsResourceLink(demotedResource(content, source).webLink as string)?.uri).toBe(
      source.gfsUri
    )
    const other = JSON.parse(await run(BASE, LINKED[0]![1])) as { data: { webLink: string } }
    const parsed = JSON.parse(content) as { resource: Record<string, unknown> }
    parsed.resource.webLink = other.data.webLink
    expect(demotedResource(JSON.stringify(parsed), source)).not.toHaveProperty('webLink')
  })
})

describe('a retained channel attachment saved to gfs', () => {
  const retainedBytes = Buffer.from('retained channel file')
  let storeHandle: StoreHandle
  let retained: Parameters<typeof buildGfsAttachmentSaveTools>[2]
  let retainedId: string

  beforeAll(async () => {
    storeHandle = makeSqliteStore({ dbPath: join(host, 'state.db') })
    const attachmentStore = new ChannelAttachmentStore({
      hostWorkspaceRoot: host,
      sessionStoreMode: 'sqlite',
      statfsFn: async () => ({ bsize: 1n, blocks: 1n << 40n, bavail: 1n << 39n }),
    })
    await attachmentStore.initialize({
      listChannelAttachmentInventory: () => storeHandle.store.listChannelAttachmentInventory!(),
    })
    const seeded = await seedAttachment({
      store: attachmentStore,
      storeHandle,
      bytes: retainedBytes,
      filename: 'retained.txt',
      declaredMediaType: 'text/plain',
    })
    retainedId = seeded.attachmentId
    const owner = { sessionKey: seeded.sessionKey, linkedUserId: 'linked-user-a' }
    const hydrated = await hydrateActiveChannelAttachments({
      conversationStore: storeHandle.store,
      ...owner,
    })
    retained = {
      attachments: metadataAttachmentsFromHydrated(hydrated),
      loadBytes: createRetainedAttachmentByteLoader({
        channelAttachmentStore: attachmentStore,
        conversationStore: storeHandle.store,
        ...owner,
      }),
    }
  })

  afterAll(async () => {
    await storeHandle.shutdown()
  })

  // No inline attachments, so only the retained branch can answer.
  async function saveRetained(webLinkBase: string | null): Promise<string> {
    const [save] = buildGfsAttachmentSaveTools(client, [], retained, { webLinkBase })
    const result = await save!.execute(
      { drive: DRIVE, parentResourceId: FOLDER_RID, attachmentId: retainedId },
      ''
    )
    if (!result.success || result.content === undefined)
      throw new Error(`save failed: ${result.error}`)
    expect(JSON.parse(result.content)).toMatchObject({
      attachmentId: retainedId,
      name: 'retained.txt',
      bytes: retainedBytes.length,
    })
    return result.content
  }

  it('links the resource it created', async () => {
    const content = await saveRetained(BASE)
    expectLinked(content, BASE)
    const parsed = JSON.parse(content) as { resource: { data: { webLink?: string } } }
    expect(parsed.resource.data.webLink).toBeDefined()
  })

  it('carries no webLink without a profile-ui base', async () => {
    expectUnlinked(await saveRetained(null))
  })
})
