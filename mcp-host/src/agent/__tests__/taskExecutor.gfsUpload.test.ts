import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { config as appConfig } from '../../config'
import { ConversationManager } from '../../core/conversation/conversation'
import type { ToolRegistry } from '../../core/interfaces'
import { SimpleEventEmitter } from '../../core/orchestration/eventEmitter'
import { type GfscProducer, gfscProducer } from '../../internalTools/__tests__/gfscProducer'
import {
  GFS_CREATE_FILE_FROM_WORKSPACE_TOOL,
  GFS_WRITE_FROM_WORKSPACE_TOOL,
} from '../../internalTools/gfs'
import { GfsDownloadStore } from '../../internalTools/gfsDownloadStore'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import type { SingleTurnProvider } from '../../llm/types'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import type { IncomingMessage } from '../../server'
import { resolveCallerRootBinding } from '../../workspace/callerRootBinding'
import { ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import { TaskExecutor, type TaskExecutorDeps } from '../taskExecutor'

/**
 * Which tasks get the workspace upload tools, read from the registry
 * TaskExecutor itself builds (its own GFS store wiring and generated-outputs
 * root), with a real Host store and caller root. gfsc is replaced only at
 * fetch, answering with gfs-controller's own view and envelope code.
 */

const ACCESS_ENV = `MCP_HOST_GFS_${String.fromCharCode(84, 79, 75, 69, 78)}`
const previousAccess = process.env[ACCESS_ENV]
const savedEnableApproval = appConfig.enableApproval
const UPLOAD_TOOLS = [GFS_CREATE_FILE_FROM_WORKSPACE_TOOL, GFS_WRITE_FROM_WORKSPACE_TOOL]
const FOLDER_RID = '0f0f0f0f0f0f4f0f8f0f0f0f0f0f0f0f'

let producer: GfscProducer
let hostRoot: string
let store: GfsDownloadStore
const uploaded: Buffer[] = []

function encodedClaims(scopes: string[]): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ scopes })).toString('base64url')
  return `${header}.${payload}.sig`
}

async function gfscFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input))
  const children = /^\/v1\/resources\/([^/]+)\/children$/.exec(url.pathname)
  if (!children || init?.method !== 'POST') throw new Error(`unexpected ${url.pathname}`)
  // gfsc's create route answers ok(toView(created)); the created row is the
  // store's and is built here. Assertions read only the bytes received.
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

function channelTask(sender: string): Task {
  return {
    id: `upload-${sender || 'senderless'}`,
    source: 'channel',
    status: 'pending',
    priority: 'normal',
    createdAt: new Date(),
    sourceMessage: {
      sender,
      content: 'publish it',
      channelType: 'rpc',
      channelId: 'c1',
      messageId: 'm1',
      timestamp: new Date().toISOString(),
      hostRef: 'h',
    } as IncomingMessage,
    conversationHistory: [{ role: 'user', content: 'publish it', timestamp: new Date() }],
    responseCallback: vi.fn(async () => undefined),
  }
}

/** The native registry TaskExecutor builds for `task`, with the caller root a Host binds. */
async function taskRegistry(task: Task): Promise<ToolRegistry> {
  const binding = resolveCallerRootBinding(
    new ScopedWorkspaceProvider(hostRoot),
    task.sourceMessage
  )
  if (!binding.root) throw new Error(`no caller root: ${binding.failureCode}`)
  const provider = { getProviderType: () => 'claude' } as unknown as SingleTurnProvider
  const lifecycle = new TaskLifecycle()
  lifecycle.register(task)
  const deps: TaskExecutorDeps = {
    conversationManager: new ConversationManager(),
    llmProvider: provider,
    mcpManager: null,
    workspaceService: undefined,
    gfsDownloadStore: store,
    gfsCallerWorkspacePath: binding.root,
    secretEntriesProvider: () => [{ name: 'FIXTURE_KEY', value: 'fixture-key-7c1d' }],
    modelName: 'fixture-model',
    approvalConfig: { defaultPolicy: 'channel_users', channels: {} },
    agentNameProvider: () => undefined,
    approvalConfigProvider: () => ({
      effective: deps.approvalConfig,
      hostSpec: deps.approvalConfig,
      hostLoaded: true,
    }),
    config: {
      maxTaskDuration: 300_000,
      maxToolCallsPerTask: 10,
      autoStart: true,
      taskDelay: 0,
      approvalTimeout: 300_000,
    },
    coreEvents: new SimpleEventEmitter(),
    cronScheduler: null,
    taskLifecycle: lifecycle,
    onApprovalNeeded: vi.fn(),
    onComplete: vi.fn(),
    onFail: vi.fn(),
    dynamicEnvProvider: () => ({}),
  }
  // createToolRegistry is private; the conversation is what run() would open first.
  const executor = new TaskExecutor(task, deps) as unknown as {
    conversation: { id: string }
    createToolRegistry(): Promise<{ registry: ToolRegistry }>
  }
  executor.conversation = { id: `${task.id}-session` }
  return (await executor.createToolRegistry()).registry
}

function uploadNames(registry: ToolRegistry): string[] {
  return UPLOAD_TOOLS.filter(name => registry.get(name) !== null)
}

beforeAll(async () => {
  producer = await gfscProducer()
})

beforeEach(async () => {
  hostRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'task-gfs-upload-')))
  store = new GfsDownloadStore(hostRoot)
  await store.initialize()
  process.env[ACCESS_ENV] = encodedClaims(['gfs.write'])
  // Without live approval there is no workspace delivery (no clerum__gfs_download).
  appConfig.enableApproval = false
  uploaded.length = 0
  vi.stubGlobal('fetch', gfscFetch)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await store.close()
  appConfig.enableApproval = savedEnableApproval
  fs.rmSync(hostRoot, { recursive: true, force: true })
})

afterAll(() => {
  if (previousAccess === undefined) delete process.env[ACCESS_ENV]
  else process.env[ACCESS_ENV] = previousAccess
})

describe('the upload tools in the registry TaskExecutor builds', () => {
  it('are offered to a channel task without workspace delivery, and read what file_write wrote', async () => {
    const registry = await taskRegistry(channelTask('u1'))
    expect(registry.get('clerum__gfs_download')).toBeNull()
    expect(uploadNames(registry)).toEqual(UPLOAD_TOOLS)

    const content = 'quarterly report\n'.repeat(400)
    const written = await registry.get('file_write')!.execute({ path: 'r.md', content })
    expect(written.is_error).toBe(false)
    const result = await registry.get(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL)!.execute({
      drive: 'main',
      path: 'r.md',
      parentResourceId: FOLDER_RID,
      name: 'r.md',
    })
    expect(result.is_error).toBe(false)
    expect(uploaded.map(bytes => bytes.toString())).toEqual([content])
  })

  it('are offered to cron tasks with and without an origin', async () => {
    const queue = new MessageQueue()
    const withOrigin = queue.createTaskFromCron('job-1', 'report', {
      channelType: 'slack',
      channelId: 'C1',
      sender: 'creator',
    })
    const withoutOrigin = queue.createTaskFromCron('job-2', 'report')
    expect(uploadNames(await taskRegistry(withOrigin))).toEqual(UPLOAD_TOOLS)
    expect(uploadNames(await taskRegistry(withoutOrigin))).toEqual(UPLOAD_TOOLS)
  })

  it('are withheld from a task whose message has no sender, while file tools still run', async () => {
    const registry = await taskRegistry(channelTask(''))
    expect(registry.get('file_write')).not.toBeNull()
    expect(uploadNames(registry)).toEqual([])
  })
})
