import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseGfsResourceLink } from '@clerum/desktop-app-links'
import { seedAttachment } from '../../../__tests__/channelAttachmentTestHelpers'
import {
  type GfscProducer,
  type GfscResource,
  gfscProducer,
  memoryStore,
} from '../../../internalTools/__tests__/gfscProducer'
import {
  type ChannelAttachmentToolContext,
  createRetainedAttachmentByteLoader,
  hydrateActiveChannelAttachments,
  metadataAttachmentsFromHydrated,
} from '../../../internalTools/channelAttachmentHydration'
import { ChannelAttachmentStore } from '../../../internalTools/channelAttachmentStore'
import { createGfscClient } from '../../../internalTools/gfsClient'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../../conversation/persistence/__tests__/testHelpers'
import type { NativeToolConfig } from '../../interfaces'
import { NativeToolRegistry } from '../nativeToolRegistry'

/**
 * The chat registry hands its configured profile-ui base to the GFS tools. The
 * stat client double answers with gfs-controller's own stat envelope; the
 * write, copy and save cases run the real gfsc client, whose fetch answers
 * with what gfs-controller's own code produces.
 */

const gfsClient = vi.hoisted(() => ({
  accessible: vi.fn(),
  list: vi.fn(),
  read: vi.fn(),
  stat: vi.fn(),
  resolve: vi.fn(),
}))

const realGfscClient = vi.hoisted(() => ({
  create: undefined as
    | undefined
    | typeof import('../../../internalTools/gfsClient').createGfscClient,
}))

vi.mock('../../../internalTools/gfsClient', async importOriginal => {
  const original = await importOriginal<typeof import('../../../internalTools/gfsClient')>()
  realGfscClient.create = original.createGfscClient
  return { ...original, createGfscClient: vi.fn(() => gfsClient) }
})

const ACCESS_ENV = `MCP_HOST_GFS_${String.fromCharCode(84, 79, 75, 69, 78)}`
const previousAccess = process.env[ACCESS_ENV]
const BASE = 'https://profile.example.com'
const RID = '0123456789abcdef0123456789abcdef'

function encodedClaims(scopes: unknown): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ scopes })).toString('base64url')
  return `${header}.${payload}.sig`
}

const config: NativeToolConfig = {
  workspacePath: '/tmp',
  shellTimeout: 5000,
  toolTimeout: 60000,
  toolProgressInterval: 30000,
  httpAllowlist: [],
  envAllowlist: ['PATH'],
  memoryMaxSize: 1048576,
}

let producer: GfscProducer
beforeAll(async () => {
  producer = await gfscProducer()
})

afterEach(() => {
  gfsClient.stat.mockReset()
  vi.mocked(createGfscClient).mockImplementation(() => gfsClient as never)
  if (previousAccess === undefined) delete process.env[ACCESS_ENV]
  else process.env[ACCESS_ENV] = previousAccess
})

async function statContent(profileUiBaseUrl: string | null | undefined): Promise<string> {
  process.env[ACCESS_ENV] = encodedClaims(['gfs.read'])
  gfsClient.stat.mockResolvedValue(
    producer.ok(
      producer.toView({
        resourceId: RID,
        drive: 'main',
        parentResourceId: null,
        name: 'notes.md',
        kind: 'file',
        pathCache: '/notes.md',
        version: 2,
        bytes: 5,
        blobKey: null,
        contentSha256: null,
        deletedAt: null,
        updatedAt: '2026-11-01T10:00:00.000Z',
      })
    )
  )
  const registry = new NativeToolRegistry({ ...config, profileUiBaseUrl }, 'gfs-web-links-test')
  const tool = registry.get('clerum__gfs_stat')
  if (!tool) throw new Error('clerum__gfs_stat is not registered')
  const output = await tool.execute({ drive: 'main', resourceId: RID })
  expect(output.is_error).toBe(false)
  return output.content
}

describe('NativeToolRegistry GFS web links', () => {
  it('links GFS tool results with the configured base', async () => {
    const content = await statContent(BASE)
    const webLink = (JSON.parse(content) as { data: { webLink?: string } }).data.webLink
    expect(parseGfsResourceLink(webLink ?? '')?.uri).toBe(`gfs://main/${RID}`)
    expect(webLink?.startsWith(`${BASE}/`)).toBe(true)
  })

  it('leaves GFS tool results unlinked without a base', async () => {
    for (const base of [null, undefined]) {
      const content = await statContent(base)
      expect(content).toContain(`gfs://main/${RID}`)
      expect(content).not.toContain('webLink')
    }
  })
})

const DRIVE = 'main'
const FOLDER_ID = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f'
const FOLDER_RID = FOLDER_ID.replace(/-/g, '')
const FILE_ID = '11111111-2222-4333-8444-555555555555'
const FILE_RID = FILE_ID.replace(/-/g, '')
const CREATED_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'

function resource(overrides: Partial<GfscResource>): GfscResource {
  return {
    resourceId: FILE_ID,
    drive: DRIVE,
    parentResourceId: FOLDER_RID,
    name: 'notes.md',
    kind: 'file',
    pathCache: '/Reports/notes.md',
    version: 3,
    bytes: 5,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...overrides,
  }
}

const store = memoryStore([
  resource({ resourceId: FOLDER_ID, parentResourceId: null, name: 'Reports', kind: 'directory' }),
  resource({}),
])

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function stored(id: string): Promise<GfscResource> {
  const found = await store.getResource(DRIVE, id)
  if (!found) throw new Error(`no fixture resource ${id}`)
  return found
}

/** gfsc's write endpoints, answered by gfs-controller's own view and copy producers. */
async function gfsc(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input)
  const method = init?.method ?? 'GET'
  const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
  const content = /^\/v1\/resources\/([^/]+)\/content$/.exec(url.pathname)
  if (content && method === 'PUT') {
    const current = await stored(content[1]!)
    const updated = {
      ...current,
      version: current.version + 1,
      bytes: Buffer.byteLength(String(body.content)),
    }
    return json(200, producer.ok(producer.toView(updated)))
  }
  const children = /^\/v1\/resources\/([^/]+)\/children$/.exec(url.pathname)
  if (children && method === 'POST') {
    const created = resource({
      resourceId: CREATED_ID,
      parentResourceId: children[1]!,
      name: String(body.name),
      version: 1,
      bytes: Buffer.from(String(body.contentBase64 ?? ''), 'base64').length,
    })
    return json(201, producer.ok(producer.toView(created)))
  }
  if (url.pathname === '/v1/copy' && method === 'POST') {
    const copied = resource({
      resourceId: CREATED_ID,
      parentResourceId: String(body.destinationParentId),
      name: (await stored(String(body.sourceResourceId))).name,
      version: 0,
    })
    const counts = { objects: 1, files: 1, folders: 0, bytes: 0 }
    return json(201, producer.ok(producer.copyResult(copied, counts)))
  }
  throw new Error(`unexpected gfsc request ${method} ${url.pathname}`)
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

describe('NativeToolRegistry GFS web links on write, copy and save_attachment', () => {
  const retainedBytes = Buffer.from('retained channel file')
  let host: string
  let storeHandle: StoreHandle
  let channelAttachments: ChannelAttachmentToolContext
  let retainedId: string

  beforeAll(async () => {
    host = await fs.mkdtemp(join(tmpdir(), 'registry-gfs-web-links-'))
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
    channelAttachments = {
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
    await fs.rm(host, { recursive: true, force: true })
  })

  async function runThroughRegistry(
    profileUiBaseUrl: string | null,
    name: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    process.env[ACCESS_ENV] = encodedClaims(['gfs.read', 'gfs.write'])
    vi.mocked(createGfscClient).mockImplementation((env, options) =>
      realGfscClient.create!({ get: env.get, fetch: gfsc }, options)
    )
    const registry = new NativeToolRegistry(
      { ...config, profileUiBaseUrl },
      'gfs-web-links-test',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { channelAttachments }
    )
    const tool = registry.get(name)
    if (!tool) throw new Error(`${name} is not registered`)
    const output = await tool.execute(args)
    expect(output.is_error).toBe(false)
    return JSON.parse(output.content)
  }

  const CALLS: Array<[string, () => Record<string, unknown>, string]> = [
    [
      'clerum__gfs_write',
      () => ({ drive: DRIVE, resourceId: FILE_RID, content: 'hello', ifMatch: 3 }),
      FILE_RID,
    ],
    [
      'clerum__gfs_copy',
      () => ({
        drive: DRIVE,
        sourceResourceId: FILE_RID,
        destinationParentId: FOLDER_RID,
        ifMatch: 3,
      }),
      CREATED_ID.replace(/-/g, ''),
    ],
    [
      'clerum__gfs_save_attachment',
      () => ({ drive: DRIVE, parentResourceId: FOLDER_RID, attachmentId: retainedId }),
      CREATED_ID.replace(/-/g, ''),
    ],
  ]

  for (const [name, args, rid] of CALLS) {
    it(`${name} links the resource it returns with the configured base`, async () => {
      const found = views(await runThroughRegistry(BASE, name, args()))
      expect(found.map(view => view.gfsUri)).toContain(`gfs://${DRIVE}/${rid}`)
      for (const view of found) {
        expect(parseGfsResourceLink(view.webLink as string)?.uri).toBe(view.gfsUri)
        expect((view.webLink as string).startsWith(`${BASE}/open/files?`)).toBe(true)
      }
    })

    it(`${name} returns the resource unlinked without a base`, async () => {
      const result = await runThroughRegistry(null, name, args())
      expect(views(result).map(view => view.gfsUri)).toContain(`gfs://${DRIVE}/${rid}`)
      expect(JSON.stringify(result)).not.toContain('webLink')
    })
  }
})
