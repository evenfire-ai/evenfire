import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG_2X2_BASE64 } from '../llm/__tests__/codexImageFixtures'
import type { InternalToolDefinition } from '../workflow/types'
import { type GfscProducer, type GfscResource, gfscProducer } from './__tests__/gfscProducer'
import {
  GFS_CREATE_FILE_FROM_WORKSPACE_TOOL,
  GFS_WRITE_FROM_WORKSPACE_TOOL,
  buildGfsWriteTools,
} from './gfs'
import { createGfscClient } from './gfsClient'

/**
 * The workspace upload tools through their real execute, the real gfsc client
 * and a real caller root on disk. Only fetch is replaced: it answers with what
 * gfs-controller's own code produces (view, envelope, write planning, If-Match
 * check, error mapping) and keeps the bytes each mutation stored, so a test
 * compares what GFS holds against the workspace file.
 */

const DRIVE = 'main'
const FOLDER_ID = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f'
const FOLDER_RID = FOLDER_ID.replace(/-/g, '')
const FILE_ID = '11111111-2222-4333-8444-555555555555'
const FILE_RID = FILE_ID.replace(/-/g, '')
const SECRET = { name: 'FIXTURE_API_KEY', value: 'fixture-secret-value-9f3a' }
/** JSON writes this value escaped, so a JSON file never holds it as configured. */
const ESCAPED_SECRET = { name: 'FIXTURE_ESCAPED', value: 'fixture"pa\\ss-7781' }

let producer: GfscProducer
let host: string
let root: string

const rid = (id: string) => id.replace(/-/g, '').toLowerCase()

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function resource(overrides: Partial<GfscResource>): GfscResource {
  return {
    resourceId: FILE_ID,
    drive: DRIVE,
    parentResourceId: FOLDER_RID,
    name: 'notes.md',
    kind: 'file',
    pathCache: '/notes.md',
    version: 4,
    bytes: 3,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...overrides,
  }
}

interface FakeGfs {
  resources: GfscResource[]
  stored: Map<string, Buffer>
  mutations: number
  requests: number
  maxBodyBytes?: number
  /** Leaves requests unanswered, as a stalled gfsc does, and reports each one. */
  stalled?: () => void
}

let gfs: FakeGfs

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function gfscFetch(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input)
  const method = init?.method ?? 'GET'
  const raw = String(init?.body ?? '')
  gfs.requests++
  if (method !== 'GET') gfs.mutations++
  if (gfs.stalled) {
    gfs.stalled()
    // fetch rejects with the signal's reason when it aborts.
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
    })
  }
  if (gfs.maxBodyBytes !== undefined && Buffer.byteLength(raw) > gfs.maxBodyBytes) {
    const answer = producer.bodyTooLarge(gfs.maxBodyBytes)
    return json(answer.status, answer.body)
  }
  const children = /^\/v1\/resources\/([^/]+)\/children$/.exec(url.pathname)
  if (children && method === 'POST') {
    // gfsc's create route answers ok(toView(created)) (serve.ts serveCreate);
    // the created resource row is the store's and is built here the way
    // gfs.webLinks.test.ts builds it. No assertion depends on more of it than
    // resourceId, which keys the stored bytes, and the envelope shape.
    const body = JSON.parse(raw) as { name: string; contentBase64?: string; content?: string }
    const bytes =
      body.contentBase64 !== undefined
        ? Buffer.from(body.contentBase64, 'base64')
        : Buffer.from(body.content ?? '')
    const created = resource({
      resourceId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
      parentResourceId: children[1]!,
      name: body.name,
      version: 1,
      bytes: bytes.length,
      contentSha256: sha256(bytes),
    })
    gfs.resources.push(created)
    gfs.stored.set(rid(created.resourceId), bytes)
    return json(201, producer.ok(producer.toView(created)))
  }
  const content = /^\/v1\/resources\/([^/]+)\/content$/.exec(url.pathname)
  if (content && method === 'PUT') {
    const index = gfs.resources.findIndex(r => rid(r.resourceId) === rid(content[1]!))
    if (index < 0) throw new Error(`no fixture resource ${content[1]}`)
    const answer = producer.replaceContent(gfs.resources[index]!, JSON.parse(raw))
    if (answer.updated && answer.bytes) {
      gfs.resources[index] = answer.updated
      gfs.stored.set(rid(answer.updated.resourceId), answer.bytes)
    }
    return json(answer.status, answer.body)
  }
  throw new Error(`unexpected gfsc request ${method} ${url.pathname}`)
}

const client = createGfscClient(
  {
    get: key => (key === 'MCP_HOST_GFS_TOKEN' ? 'fixture-gfs-access' : undefined),
    fetch: gfscFetch,
  },
  { maxRetryWaitMs: 0 }
)

function uploadTools(secrets = [SECRET]): Map<string, InternalToolDefinition> {
  const tools = buildGfsWriteTools(client, {
    upload: { workspaceRoot: root, outputRoot: root, secretEntriesProvider: () => secrets },
  })
  return new Map(tools.map(tool => [tool.name, tool]))
}

async function createFromWorkspace(path: string, secrets = [SECRET]) {
  const result = await uploadTools(secrets)
    .get(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL)!
    .execute({ drive: DRIVE, path, parentResourceId: FOLDER_RID, name: 'out' }, '')
  if (!result.success) throw new Error(result.error)
  const parsed = JSON.parse(result.content!) as {
    path: string
    bytes: number
    sha256: string
    redaction: string
    resource: { ok: true; data: { resourceId: string } }
  }
  return { ...parsed, inGfs: gfs.stored.get(rid(parsed.resource.data.resourceId))! }
}

beforeAll(async () => {
  producer = await gfscProducer()
  host = fs.mkdtempSync(join(tmpdir(), 'gfs-workspace-upload-'))
  root = join(host, 'users', 'caller-a')
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
})

afterAll(() => {
  fs.rmSync(host, { recursive: true, force: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

beforeEach(() => {
  gfs = {
    resources: [
      resource({ resourceId: FOLDER_ID, parentResourceId: null, kind: 'directory' }),
      resource({}),
    ],
    stored: new Map([[FILE_RID, Buffer.from('old')]]),
    mutations: 0,
    requests: 0,
  }
})

describe('what an upload sends to GFS', () => {
  it('a binary file arrives byte for byte, and sha256 names those bytes', async () => {
    const png = Buffer.from(PNG_2X2_BASE64, 'base64')
    fs.writeFileSync(join(root, 'chart.png'), png)
    const result = await createFromWorkspace('chart.png')
    expect(result.redaction).toBe('skipped:binary')
    expect(result.inGfs.equals(png)).toBe(true)
    expect(result.sha256).toBe(sha256(result.inGfs))
    expect(result.sha256).toBe(sha256(png))
    expect(result.bytes).toBe(png.length)
  })

  it('a binary file holding a secret byte for byte is refused before anything reaches gfsc', async () => {
    const png = Buffer.concat([
      Buffer.from(PNG_2X2_BASE64, 'base64'),
      Buffer.from(`KEY=${SECRET.value}\n`),
    ])
    fs.writeFileSync(join(root, 'env.png'), png)
    const result = await uploadTools()
      .get(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL)!
      .execute({ drive: DRIVE, path: 'env.png', parentResourceId: FOLDER_RID, name: 'e' }, '')
    expect(result).toEqual({
      success: false,
      error:
        'Upload refused: the file holds a configured secret and binary files cannot be redacted.',
    })
    expect(gfs.requests).toBe(0)
  })

  it('a binary file holding a secret shorter than four characters arrives byte for byte', async () => {
    const png = Buffer.concat([Buffer.from(PNG_2X2_BASE64, 'base64'), Buffer.from('id=abc')])
    fs.writeFileSync(join(root, 'short.png'), png)
    const result = await createFromWorkspace('short.png', [{ name: 'FIXTURE_SHORT', value: 'abc' }])
    expect(result.redaction).toBe('skipped:binary')
    expect(result.inGfs.equals(png)).toBe(true)
  })

  it('a text file larger than one model output arrives whole', async () => {
    // Far beyond the 16 384 output tokens a model writes in one response.
    const text = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit.\n'.repeat(2000)
    fs.writeFileSync(join(root, 'long.md'), text)
    const result = await createFromWorkspace('long.md')
    expect(result.redaction).toBe('scanned')
    expect(result.sha256).toBe(sha256(result.inGfs))
    expect(result.sha256).toBe(sha256(Buffer.from(text)))
  })

  it('a text file holding a secret arrives redacted, and sha256 names the redacted bytes', async () => {
    const text = `endpoint: https://api.example.com\nkey: ${SECRET.value}\n`
    fs.writeFileSync(join(root, 'config.yaml'), text)
    const result = await createFromWorkspace('config.yaml')
    const redacted = Buffer.from(
      `endpoint: https://api.example.com\nkey: [REDACTED:${SECRET.name}]\n`
    )
    expect(result.redaction).toBe('applied')
    expect(result.inGfs.equals(redacted)).toBe(true)
    expect(result.sha256).toBe(sha256(result.inGfs))
    expect(result.sha256).toBe(sha256(redacted))
    expect(result.sha256).not.toBe(sha256(Buffer.from(text)))
  })

  it('a JSON file holding a secret only escaped arrives redacted, and sha256 names the redacted bytes', async () => {
    const text = JSON.stringify({ key: ESCAPED_SECRET.value })
    expect(text).not.toContain(ESCAPED_SECRET.value)
    fs.writeFileSync(join(root, 'settings.json'), text)
    const result = await createFromWorkspace('settings.json', [ESCAPED_SECRET])
    expect(result.inGfs.toString()).toBe(`{"key":"[REDACTED:${ESCAPED_SECRET.name}]"}`)
    expect(result.redaction).toBe('applied')
    expect(result.sha256).toBe(sha256(result.inGfs))
    expect(result.bytes).toBe(result.inGfs.length)
  })

  it('a binary file holding a secret only escaped is refused before anything reaches gfsc', async () => {
    const metadata = JSON.stringify({ key: ESCAPED_SECRET.value })
    expect(metadata).not.toContain(ESCAPED_SECRET.value)
    fs.writeFileSync(
      join(root, 'escaped.png'),
      Buffer.concat([Buffer.from(PNG_2X2_BASE64, 'base64'), Buffer.from(metadata)])
    )
    const result = await uploadTools([ESCAPED_SECRET])
      .get(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL)!
      .execute({ drive: DRIVE, path: 'escaped.png', parentResourceId: FOLDER_RID, name: 'e' }, '')
    expect(result).toEqual({
      success: false,
      error:
        'Upload refused: the file holds a configured secret and binary files cannot be redacted.',
    })
    expect(gfs.requests).toBe(0)
  })

  it('a refused path sends nothing', async () => {
    fs.writeFileSync(join(root, 'IDENTITY.md'), '# identity\n')
    const result = await uploadTools()
      .get(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL)!
      .execute({ drive: DRIVE, path: 'IDENTITY.md', parentResourceId: FOLDER_RID, name: 'x' }, '')
    expect(result).toEqual({
      success: false,
      error: 'Upload refused: admin-managed identity files cannot be uploaded.',
    })
    expect(gfs.mutations).toBe(0)
  })

  it('a body over the writer cap is reported as limit_exceeded', async () => {
    fs.writeFileSync(join(root, 'medium.txt'), 'x'.repeat(4096))
    gfs.maxBodyBytes = 1024
    const result = await uploadTools()
      .get(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL)!
      .execute({ drive: DRIVE, path: 'medium.txt', parentResourceId: FOLDER_RID, name: 'm' }, '')
    expect(result).toEqual({
      success: false,
      error: 'GFS mutation failed (gfsc 413: limit_exceeded)',
    })
  })
})

describe('replacing a GFS file from the workspace', () => {
  async function replace(ifMatch: unknown) {
    fs.writeFileSync(join(root, 'replacement.md'), '# replaced\n')
    return uploadTools()
      .get(GFS_WRITE_FROM_WORKSPACE_TOOL)!
      .execute({ drive: DRIVE, path: 'replacement.md', resourceId: FILE_RID, ifMatch }, '')
  }

  it('with the current version, replaces the content', async () => {
    const result = await replace(4)
    expect(result.success).toBe(true)
    expect(gfs.stored.get(FILE_RID)!.toString()).toBe('# replaced\n')
    expect(JSON.parse(result.content!)).toMatchObject({
      path: 'replacement.md',
      redaction: 'scanned',
      resource: { ok: true, data: { version: 5 } },
    })
  })

  it('with a stale version, gfsc refuses it with 412 and nothing changes', async () => {
    const result = await replace(3)
    expect(result).toEqual({
      success: false,
      error: 'GFS mutation failed (gfsc 412: precondition_failed)',
    })
    expect(gfs.stored.get(FILE_RID)!.toString()).toBe('old')
  })

  it.each([
    ['missing', undefined],
    ['negative', -1],
    ['fractional', 4.5],
    ['a string', '4'],
    ['not a number', Number.NaN],
    ['past the safe integers', Number.MAX_SAFE_INTEGER + 1],
  ])('with an If-Match that is %s, refuses it and asks gfsc nothing', async (_label, ifMatch) => {
    expect(await replace(ifMatch)).toEqual({
      success: false,
      error: `${GFS_WRITE_FROM_WORKSPACE_TOOL} requires a non-negative safe-integer If-Match`,
    })
    expect(gfs.requests).toBe(0)
    // The same call with the current version does reach gfsc.
    expect((await replace(4)).success).toBe(true)
    expect(gfs.requests).toBe(1)
  })
})

describe("an upload is bound by its caller's signal and time", () => {
  it.each([
    [
      GFS_CREATE_FILE_FROM_WORKSPACE_TOOL,
      'createFileFromBytes',
      { parentResourceId: FOLDER_RID, name: 'out.md' },
    ],
    [GFS_WRITE_FROM_WORKSPACE_TOOL, 'replaceFromBytes', { resourceId: FILE_RID, ifMatch: 4 }],
  ] as const)('%s ends when the turn is cancelled', async (toolName, method, target) => {
    fs.writeFileSync(join(root, 'slow.md'), '# slow\n')
    const T = 1_900_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(T)
    const sent = vi.spyOn(client, method)
    const requested = new Promise<void>(resolve => {
      gfs.stalled = resolve
    })
    const controller = new AbortController()
    const pending = uploadTools()
      .get(toolName)!
      .execute({ drive: DRIVE, path: 'slow.md', ...target }, '', {
        signal: controller.signal,
        timeoutMs: 5000,
      })
    await requested
    expect(sent.mock.calls[0]![1]).toEqual({ signal: controller.signal, deadlineMs: T + 5000 })
    expect(sent.mock.calls[0]![1]!.signal).toBe(controller.signal)
    controller.abort()
    expect(await pending).toMatchObject({ success: false })
    expect(gfs.requests).toBe(1)
  })
})

describe('the upload tools as the builder emits them', () => {
  it('come together with the upload options and not at all without them', () => {
    const withUpload = [...uploadTools().keys()]
    expect(withUpload).toContain(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL)
    expect(withUpload).toContain(GFS_WRITE_FROM_WORKSPACE_TOOL)
    const without = buildGfsWriteTools(client).map(tool => tool.name)
    expect(without).not.toContain(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL)
    expect(without).not.toContain(GFS_WRITE_FROM_WORKSPACE_TOOL)
    expect(without).toContain('clerum__gfs_write')
  })

  it('have flat schemas where every field is required', () => {
    for (const name of [GFS_CREATE_FILE_FROM_WORKSPACE_TOOL, GFS_WRITE_FROM_WORKSPACE_TOOL]) {
      const schema = uploadTools().get(name)!.parameters as {
        required: string[]
        properties: Record<string, unknown>
      }
      expect(JSON.stringify(schema)).not.toMatch(/"(oneOf|anyOf|allOf)"/)
      expect([...schema.required].sort()).toEqual(Object.keys(schema.properties).sort())
    }
  })

  it('the inline write tools point to them only when they exist', () => {
    const withUpload = uploadTools()
    expect(withUpload.get('clerum__gfs_write')!.description).toContain(
      `publish it with ${GFS_WRITE_FROM_WORKSPACE_TOOL}`
    )
    expect(withUpload.get('clerum__gfs_create_file')!.description).toContain(
      `publish it with ${GFS_CREATE_FILE_FROM_WORKSPACE_TOOL}`
    )
    expect(withUpload.get('clerum__gfs_write')!.description).toContain('append')
    for (const tool of buildGfsWriteTools(client)) {
      expect(tool.description).not.toContain('_from_workspace')
    }
  })
})
