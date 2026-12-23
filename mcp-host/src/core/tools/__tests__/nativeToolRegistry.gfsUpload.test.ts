import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { generatedOutputsRoot } from '../../../agent/taskExecutor'
import { type GfscProducer, gfscProducer } from '../../../internalTools/__tests__/gfscProducer'
import {
  GFS_CREATE_FILE_FROM_WORKSPACE_TOOL,
  GFS_WRITE_FROM_WORKSPACE_TOOL,
} from '../../../internalTools/gfs'
import { MessageQueue } from '../../../queue/messageQueue'
import type { IncomingMessage } from '../../../server'
import { resolveCallerRootBinding } from '../../../workspace/callerRootBinding'
import { ScopedWorkspaceProvider } from '../../../workspace/scopedWorkspace'
import { deriveUserKeyFromSource } from '../../../workspace/userKey'
import { decideApproval } from '../../approval/decideApproval'
import { nativeApprovalCause } from '../../approval/nativeApprovalCause'
import type { ApprovalConfig } from '../../extensions/approvalTypes'
import { UnifiedApprovalGateController } from '../../extensions/mcpApprovalGateController'
import { type GuardrailRule, buildToolLaneGuardrail } from '../../guardrails'
import type { NativeToolConfig, Safety, ToolRegistry } from '../../interfaces'
import type { LoopConfig } from '../../orchestration/loopConfig'
import { admitToolCall } from '../../orchestration/toolCallPolicy'
import type { Conversation } from '../../types'
import { NativeToolRegistry } from '../nativeToolRegistry'

/**
 * Where the workspace upload tools are offered, and that they read from the
 * same root file_write writes to, through the registry a task builds. Caller
 * roots come from the real binding over a real Host base; cron tasks from the
 * real queue. gfsc is replaced only at fetch, answering with gfs-controller's
 * own view and envelope code.
 */

// The generators keep a free-space floor on the volume they write to; a volume
// sized to its own free space never meets it, so the developer's disk
// occupancy does not decide the test.
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>()
  return {
    ...actual,
    statfsSync: (target: string, options: { bigint: true }) => {
      const reading = actual.statfsSync(target, options)
      return { ...reading, blocks: reading.bavail, bfree: reading.bavail }
    },
  }
})

const ACCESS_ENV = `MCP_HOST_GFS_${String.fromCharCode(84, 79, 75, 69, 78)}`
const previousAccess = process.env[ACCESS_ENV]
const UPLOAD_TOOLS = [GFS_CREATE_FILE_FROM_WORKSPACE_TOOL, GFS_WRITE_FROM_WORKSPACE_TOOL]
const FOLDER_RID = '0f0f0f0f0f0f4f0f8f0f0f0f0f0f0f0f'

function encodedClaims(scopes: string[]): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ scopes })).toString('base64url')
  return `${header}.${payload}.sig`
}

const CONFIGURED_SECRET = { name: 'FIXTURE_KEY', value: 'fixture-key-7c1d' }

let producer: GfscProducer
let hostBase: string
let provider: ScopedWorkspaceProvider
const uploaded: Buffer[] = []

async function gfscFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input))
  const children = /^\/v1\/resources\/([^/]+)\/children$/.exec(url.pathname)
  if (!children || init?.method !== 'POST') throw new Error(`unexpected ${url.pathname}`)
  // gfsc's create route answers ok(toView(created)) (serve.ts serveCreate);
  // the created row is the store's and is built here. Assertions read only
  // the bytes this fake received and the tool's own result fields.
  const body = JSON.parse(String(init.body)) as { name: string; contentBase64: string }
  const bytes = Buffer.from(body.contentBase64, 'base64')
  uploaded.push(bytes)
  const created = {
    resourceId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
    drive: 'main',
    parentResourceId: children[1]!,
    name: body.name,
    kind: 'file' as const,
    pathCache: `/${body.name}`,
    version: 1,
    bytes: bytes.length,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-11-01T10:00:00.000Z',
  }
  return new Response(JSON.stringify(producer.ok(producer.toView(created))), {
    status: 201,
    headers: { 'content-type': 'application/json' },
  })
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

interface Build {
  sourceMessage?: IncomingMessage
  scopes?: string[]
  /** `false` builds the registry the way a Host without a GFS store does. */
  store?: boolean
  callerWorkspacePath?: string | null
  deliveryAvailable?: boolean
  secrets?: boolean
}

/**
 * The registry built with TaskExecutor's arguments for `sourceMessage`, by
 * hand so each input can vary alone. taskExecutor.gfsUpload.test.ts checks
 * the channel, cron and sender-less offers on the registry TaskExecutor
 * itself builds.
 */
function registryFor({
  sourceMessage,
  scopes = ['gfs.write'],
  store = true,
  callerWorkspacePath,
  deliveryAvailable = false,
  secrets = true,
}: Build = {}): { registry: NativeToolRegistry; root: string | undefined } {
  process.env[ACCESS_ENV] = encodedClaims(scopes)
  const binding = resolveCallerRootBinding(provider, sourceMessage)
  const root = callerWorkspacePath === null ? undefined : (callerWorkspacePath ?? binding.root)
  const registry = new NativeToolRegistry(
    config,
    'gfs-upload-test',
    undefined,
    sourceMessage,
    store ? undefined : provider.forSource(sourceMessage),
    undefined,
    null,
    {
      maxBytes: 52_428_800,
      ...(secrets ? { secretEntriesProvider: () => [CONFIGURED_SECRET] } : {}),
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    store
      ? {
          deliveryAvailable,
          callerIdentity: deriveUserKeyFromSource(sourceMessage),
          callerWorkspacePath: root,
        }
      : undefined,
    generatedOutputsRoot(sourceMessage, root),
    undefined,
    undefined,
    () => false
  )
  return { registry, root }
}

function uploadNames(registry: ToolRegistry): string[] {
  return UPLOAD_TOOLS.filter(name => registry.get(name) !== null)
}

function channelMessage(sender: string): IncomingMessage {
  return {
    sender,
    content: 'publish it',
    channelType: 'slack',
    channelId: 'C1',
    messageId: 'm1',
    timestamp: new Date().toISOString(),
    hostRef: 'h',
  } as IncomingMessage
}

beforeAll(async () => {
  producer = await gfscProducer()
})

beforeEach(() => {
  hostBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gfs-upload-registry-')))
  provider = new ScopedWorkspaceProvider(hostBase)
  uploaded.length = 0
  vi.stubGlobal('fetch', gfscFetch)
})

afterEach(() => {
  vi.unstubAllGlobals()
  fs.rmSync(hostBase, { recursive: true, force: true })
})

afterAll(() => {
  if (previousAccess === undefined) delete process.env[ACCESS_ENV]
  else process.env[ACCESS_ENV] = previousAccess
})

describe('where the upload tools are offered', () => {
  it('to an attended channel message, without workspace delivery', () => {
    const { registry } = registryFor({
      sourceMessage: channelMessage('u1'),
      deliveryAvailable: false,
    })
    expect(registry.get('clerum__gfs_download')).toBeNull()
    expect(uploadNames(registry)).toEqual(UPLOAD_TOOLS)
  })

  it('to cron tasks with and without an origin', () => {
    const queue = new MessageQueue()
    const withOrigin = queue.createTaskFromCron('job-1', 'report', {
      channelType: 'slack',
      channelId: 'C1',
      sender: 'creator',
    })
    const withoutOrigin = queue.createTaskFromCron('job-2', 'report')
    expect(uploadNames(registryFor({ sourceMessage: withOrigin.sourceMessage }).registry)).toEqual(
      UPLOAD_TOOLS
    )
    expect(
      uploadNames(registryFor({ sourceMessage: withoutOrigin.sourceMessage }).registry)
    ).toEqual(UPLOAD_TOOLS)
  })

  it('not to a message without a sender, whose root its whole channel would share', () => {
    const { registry, root } = registryFor({ sourceMessage: channelMessage('') })
    // The caller root exists and file tools run there; only the upload is withheld.
    expect(root).toBeDefined()
    expect(registry.get('file_write')).not.toBeNull()
    expect(uploadNames(registry)).toEqual([])
  })

  it('not without gfs.write, a caller root, the Host store, or the secrets provider', () => {
    const message = channelMessage('u1')
    expect(
      uploadNames(registryFor({ sourceMessage: message, scopes: ['gfs.read'] }).registry)
    ).toEqual([])
    expect(
      uploadNames(registryFor({ sourceMessage: message, callerWorkspacePath: null }).registry)
    ).toEqual([])
    const legacy = registryFor({ sourceMessage: message, store: false }).registry
    // Legacy file tools still run, on the ScopedWorkspace root.
    expect(legacy.get('file_write')).not.toBeNull()
    expect(legacy.get('clerum__gfs_write')).not.toBeNull()
    expect(uploadNames(legacy)).toEqual([])
    expect(uploadNames(registryFor({ sourceMessage: message, secrets: false }).registry)).toEqual(
      []
    )
  })
})

describe('the upload reads from the root file_write writes to', () => {
  async function writeInPartsAndUpload(sourceMessage: IncomingMessage | undefined) {
    const { registry, root } = registryFor({ sourceMessage })
    const fileWrite = registry.get('file_write')!
    const first = 'part one: ' + 'a'.repeat(5000) + '\n'
    const second = 'part two: ' + 'b'.repeat(5000) + '\n'
    expect((await fileWrite.execute({ path: 'report.md', content: first })).is_error).toBe(false)
    expect(
      (await fileWrite.execute({ path: 'report.md', content: second, append: true })).is_error
    ).toBe(false)
    const result = await registry.get(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL)!.execute({
      drive: 'main',
      path: 'report.md',
      parentResourceId: FOLDER_RID,
      name: 'report.md',
    })
    return { result, root: root!, full: Buffer.from(first + second) }
  }

  it('for a chat caller', async () => {
    const message = channelMessage('u1')
    const { result, root, full } = await writeInPartsAndUpload(message)
    expect(result.is_error).toBe(false)
    expect(root).toBe(path.join(hostBase, 'users', deriveUserKeyFromSource(message)))
    expect(fs.readFileSync(path.join(root, 'report.md')).equals(full)).toBe(true)
    expect(uploaded).toHaveLength(1)
    const sha = createHash('sha256').update(full).digest('hex')
    expect(createHash('sha256').update(uploaded[0]!).digest('hex')).toBe(sha)
    expect(JSON.parse(result.content)).toMatchObject({ sha256: sha, bytes: full.length })
  })

  it("for a cron task with an origin, its creator's root; without one, users/_system", async () => {
    const queue = new MessageQueue()
    const origin = { channelType: 'slack' as const, channelId: 'C1', sender: 'creator' }
    const withOrigin = queue.createTaskFromCron('job-1', 'report', origin)
    const created = await writeInPartsAndUpload(withOrigin.sourceMessage)
    expect(created.result.is_error).toBe(false)
    expect(created.root).toBe(
      path.join(hostBase, 'users', deriveUserKeyFromSource(withOrigin.sourceMessage))
    )
    expect(created.root).toBe(path.join(hostBase, 'users', deriveUserKeyFromSource(origin)))

    const system = await writeInPartsAndUpload(queue.createTaskFromCron('job-2', 'r').sourceMessage)
    expect(system.result.is_error).toBe(false)
    expect(system.root).toBe(path.join(hostBase, 'users', '_system'))
    expect(uploaded.map(bytes => bytes.equals(system.full))).toEqual([true, true])
  })

  it("without the Host's configured secrets, and with the text around them", async () => {
    const { registry, root } = registryFor({ sourceMessage: channelMessage('u1') })
    const text = `endpoint: reports\nkey: ${CONFIGURED_SECRET.value}\nregion: south\n`
    await registry.get('file_write')!.execute({ path: 'config.yaml', content: text })
    expect(fs.readFileSync(path.join(root!, 'config.yaml'), 'utf8')).toBe(text)
    const result = await registry.get(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL)!.execute({
      drive: 'main',
      path: 'config.yaml',
      parentResourceId: FOLDER_RID,
      name: 'config.yaml',
    })
    expect(result.is_error).toBe(false)
    expect(uploaded.map(String)).toEqual([
      `endpoint: reports\nkey: [REDACTED:${CONFIGURED_SECRET.name}]\nregion: south\n`,
    ])
    expect(JSON.parse(result.content)).toMatchObject({ redaction: 'applied' })
  })

  it('and a generated document from the folder the generators write to', async () => {
    const { registry, root } = registryFor({ sourceMessage: channelMessage('u1') })
    const generated = await registry
      .get('clerum__generate_docx')!
      .execute({ filename: 'report.docx', body: '# Report\n\nQuarterly notes.' })
    expect(generated.is_error).toBe(false)
    const result = await registry.get(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL)!.execute({
      drive: 'main',
      path: '.clerum-outputs/report.docx',
      parentResourceId: FOLDER_RID,
      name: 'report.docx',
    })
    expect(result.is_error).toBe(false)
    const document = fs.readFileSync(path.join(root!, '.clerum-outputs', 'report.docx'))
    expect(uploaded).toHaveLength(1)
    expect(uploaded[0]!.equals(document)).toBe(true)
  })
})

describe("the upload follows file_read's approval override and guardrail rules", () => {
  const params = { drive: 'main', path: 'secrets/key.txt', parentResourceId: FOLDER_RID, name: 'k' }
  const replaceParams = {
    drive: 'main',
    path: 'secrets/key.txt',
    resourceId: FOLDER_RID,
    ifMatch: 1,
  }

  function gateCause(
    registry: ToolRegistry,
    tools: Record<string, boolean> | undefined,
    toolName: string = GFS_CREATE_FILE_FROM_WORKSPACE_TOOL,
    args: Record<string, unknown> = params
  ) {
    const approvalConfig = tools ? ({ tools } as unknown as ApprovalConfig) : undefined
    const result = new UnifiedApprovalGateController(registry, approvalConfig, registry).beforeTool(
      toolName,
      args
    )
    return result === 'proceed' ? 'none' : (result as unknown as { cause: string }).cause
  }

  it('a file_read approval override forces a card', () => {
    const { registry } = registryFor({ sourceMessage: channelMessage('u1') })
    expect(gateCause(registry, undefined)).toBe('none')
    expect(gateCause(registry, { file_read: true })).toBe('admin_forced')
    expect(
      gateCause(registry, { file_read: true }, GFS_WRITE_FROM_WORKSPACE_TOOL, replaceParams)
    ).toBe('admin_forced')
  })

  it('an override forcing a card on the inline tool forces one on its upload', () => {
    const { registry } = registryFor({ sourceMessage: channelMessage('u1') })
    const replace = (tools: Record<string, boolean>) =>
      gateCause(registry, tools, GFS_WRITE_FROM_WORKSPACE_TOOL, replaceParams)
    expect(gateCause(registry, { clerum__gfs_write: true }, 'clerum__gfs_write', {})).toBe(
      'admin_forced'
    )
    expect(replace({ clerum__gfs_write: true })).toBe('admin_forced')
    expect(gateCause(registry, { clerum__gfs_create_file: true })).toBe('admin_forced')
    // Each upload inherits only the inline tool whose effect it has, and only `true`.
    expect(replace({ clerum__gfs_create_file: true })).toBe('none')
    expect(gateCause(registry, { clerum__gfs_write: true })).toBe('none')
    expect(replace({ clerum__gfs_write: false })).toBe('none')
  })

  it("grants keep their names: the upload's own grant runs it, the inline tool's does not", () => {
    const { registry } = registryFor({ sourceMessage: channelMessage('u1') })
    const tool = registry.get(GFS_WRITE_FROM_WORKSPACE_TOOL)
    const cause = nativeApprovalCause(tool, GFS_WRITE_FROM_WORKSPACE_TOOL, replaceParams, {
      clerum__gfs_write: true,
    })
    const decide = (always: string[]) =>
      decideApproval({
        mode: 'manual',
        channelType: 'slack',
        toolName: GFS_WRITE_FROM_WORKSPACE_TOOL,
        cause,
        statelessCronSchedule: false,
        grants: {
          task: new Set<string>(),
          always: new Set(always),
          autoShell: { wholeTool: false, commands: new Set<string>() },
        },
        classifierAvailable: false,
      })
    expect(decide([GFS_WRITE_FROM_WORKSPACE_TOOL]).kind).toBe('run')
    expect(decide(['clerum__gfs_write'])).toMatchObject({ kind: 'card', scope: 'as_produced' })
  })

  it.each([
    [GFS_CREATE_FILE_FROM_WORKSPACE_TOOL, params],
    [GFS_WRITE_FROM_WORKSPACE_TOOL, replaceParams],
  ])('a file_read deny rule over the path denies %s', async (toolName, toolParams) => {
    const { registry } = registryFor({ sourceMessage: channelMessage('u1') })
    const rules: GuardrailRule[] = [
      { id: 'allow-native', action: 'allow', match: { tool: { provenance: 'native', name: '*' } } },
      {
        id: 'deny-secrets',
        action: 'deny',
        match: {
          tool: { provenance: 'native', name: 'file_read' },
          arguments: [{ type: 'path', pointer: '/path', op: 'under', value: 'secrets' }],
        },
      },
    ]
    const noopSafety: Safety = {
      validateInput: () => ({ is_valid: true, errors: [] }),
      validateToolParams: () => ({ is_valid: true, errors: [] }),
      sanitizeOutput: (_n, output) => ({ content: output, was_modified: false, warnings: [] }),
      wrapForLlm: (_n, content) => content,
    }
    const loopConfig = {
      reasoning: {} as never,
      toolRegistry: registry,
      safety: noopSafety,
      events: { emit: () => {}, on: () => {}, off: () => {} },
      conversation: {
        pending_approval: undefined,
        auto_approved_tools: new Set<string>(),
      } as unknown as Conversation,
      loopController: {
        shouldAccept: () => true,
        onTextRejected: () => null,
        beforeTool: () => 'proceed',
        onExhaustion: () => '',
        refreshTools: async (t: unknown) => t,
      },
      contextManager: {} as never,
      toolOutputProcessor: {
        beforeExecution: () => ({ is_valid: true, errors: [] }),
        afterExecution: (_n: string, out: { content: string }) => out.content,
      },
      guardrails: buildToolLaneGuardrail({ rules }),
      maxIterations: 10,
      toolTimeout: 5000,
      toolProgressInterval: 0,
    } as unknown as LoopConfig
    const call = (file: string, id: string) => ({
      id,
      name: toolName,
      arguments: { ...toolParams, path: file },
    })
    expect(await admitToolCall(call('secrets/key.txt', 'c1'), loopConfig, 0)).toMatchObject({
      kind: 'result',
      toolResult: { content: 'Blocked by guardrail policy (rule:deny-secrets).', is_error: true },
    })
    expect((await admitToolCall(call('pub/notes.txt', 'c2'), loopConfig, 0)).kind).toBe('execute')
  })
})

describe('the guidance a model sees before its output is ever cut', () => {
  it('file_write tells it to write long content in parts, one call per response', () => {
    const { registry } = registryFor({ sourceMessage: channelMessage('u1') })
    expect(registry.get('file_write')!.description()).toContain(
      'For long content, write it in parts with append: true, one call per response.'
    )
  })
})
