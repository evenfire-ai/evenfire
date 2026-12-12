/**
 * End to end, the way out of an inline GFS write cut by the output limit: the
 * cut clerum__gfs_write is not run and writes nothing to GFS; the model is told
 * to write the content to the workspace in parts and publish it with the
 * upload; it does, and GFS ends up holding the whole content.
 *
 * Real: the claude driver, the reasoning port, the tool-use loop, the native
 * registry a chat task builds (file_write, the GFS tools, the upload) over a
 * real caller root, and the gfsc client. Replaced: the Anthropic client, which
 * answers with the captured max_tokens response (a tool_use with only the keys
 * the model finished; the cut `content` is absent) and with that same response
 * shape for the following turns, and fetch, which answers with
 * gfs-controller's own view, write planning and If-Match code.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { generatedOutputsRoot } from '../../agent/taskExecutor'
import { LlmPortAdapter } from '../../core/adapters/llmPortAdapter'
import { makeFakeConversation } from '../../core/conversation/__testing__/makeFakeConversation'
import type { NativeToolConfig } from '../../core/interfaces'
import { SimpleEventEmitter } from '../../core/orchestration/eventEmitter'
import { buildLoopConfig } from '../../core/orchestration/loopConfig'
import { runToolUseLoop } from '../../core/orchestration/toolUseLoop'
import { DefaultReasoningPort } from '../../core/reasoning/port'
import { DefaultPromptBuilder } from '../../core/reasoning/promptBuilder'
import { BasicSafety } from '../../core/safety/safety'
import { NativeToolRegistry } from '../../core/tools/nativeToolRegistry'
import type { ChatMessage } from '../../core/types'
import {
  type GfscProducer,
  type GfscResource,
  gfscProducer,
} from '../../internalTools/__tests__/gfscProducer'
import type { IncomingMessage } from '../../server'
import { resolveCallerRootBinding } from '../../workspace/callerRootBinding'
import { ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import { deriveUserKeyFromSource } from '../../workspace/userKey'
import { ClaudeProvider } from '../claude'
import cutResponse from './fixtures/anthropicMessagesMaxTokensToolUse.autoToolChoice.json'

const MODEL = 'claude-sonnet-4-6'
const ACCESS_ENV = `MCP_HOST_GFS_${String.fromCharCode(84, 79, 75, 69, 78)}`
const previousAccess = process.env[ACCESS_ENV]
const DRIVE = 'main'
const FILE_ID = '11111111-2222-4333-8444-555555555555'
const FILE_RID = FILE_ID.replace(/-/g, '')
const UPLOAD = 'clerum__gfs_write_from_workspace'

const PART_ONE = '# Quarterly report\n\n' + 'Revenue grew in every region. '.repeat(400) + '\n'
const PART_TWO = '## Outlook\n\n' + 'Hiring continues next quarter. '.repeat(400) + '\n'

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function encodedClaims(scopes: string[]): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ scopes })).toString('base64url')
  return `${header}.${payload}.sig`
}

/**
 * A response in the captured shape. `stop_reason` is `max_tokens` only for the
 * cut turn; a completed tool call ends in `tool_use`, a final answer in
 * `end_turn` with a text block.
 */
function anthropicTurn(
  id: string,
  block:
    | { type: 'tool_use'; name: string; input: Record<string, unknown> }
    | { type: 'text'; text: string },
  stopReason: 'max_tokens' | 'tool_use' | 'end_turn'
) {
  const response = structuredClone(cutResponse) as Record<string, unknown> & {
    content: Array<Record<string, unknown>>
  }
  response.id = `msg_${id}`
  response.stop_reason = stopReason
  response.content = [
    block.type === 'tool_use'
      ? { ...cutResponse.content[0], id: `toolu_${id}`, name: block.name, input: block.input }
      : { type: 'text', text: block.text },
  ]
  return response
}

let producer: GfscProducer
let hostBase: string
let fileResource: GfscResource
const stored = new Map<string, Buffer>()
const mutations: string[] = []

async function gfscFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input))
  const method = init?.method ?? 'GET'
  if (method !== 'GET') mutations.push(`${method} ${url.pathname}`)
  const content = /^\/v1\/resources\/([^/]+)\/content$/.exec(url.pathname)
  if (content && method === 'PUT' && content[1] === FILE_RID) {
    const answer = producer.replaceContent(fileResource, JSON.parse(String(init!.body)))
    if (answer.updated && answer.bytes) {
      fileResource = answer.updated
      stored.set(FILE_RID, answer.bytes)
    }
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    })
  }
  throw new Error(`unexpected gfsc request ${method} ${url.pathname}`)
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

const message = {
  sender: 'u1',
  content: 'Write the quarterly report into notes.md on EvenDrive',
  channelType: 'rpc',
  channelId: 'c1',
  messageId: 'm1',
  timestamp: new Date().toISOString(),
  hostRef: 'h',
} as IncomingMessage

/**
 * The native registry built with a chat task's arguments for `message`, with
 * the Host GFS store. taskExecutor.gfsUpload.test.ts checks that TaskExecutor
 * itself builds the upload tools the same way.
 */
function chatRegistry(): { registry: NativeToolRegistry; root: string } {
  process.env[ACCESS_ENV] = encodedClaims(['gfs.read', 'gfs.write'])
  const binding = resolveCallerRootBinding(new ScopedWorkspaceProvider(hostBase), message)
  if (!binding.root) throw new Error(`no caller root: ${binding.failureCode}`)
  const registry = new NativeToolRegistry(
    config,
    'gfs-upload-e2e',
    undefined,
    message,
    undefined,
    undefined,
    null,
    { maxBytes: 52_428_800, secretEntriesProvider: () => [] },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      deliveryAvailable: false,
      callerIdentity: deriveUserKeyFromSource(message),
      callerWorkspacePath: binding.root,
    },
    generatedOutputsRoot(message, binding.root)
  )
  return { registry, root: binding.root }
}

beforeAll(async () => {
  producer = await gfscProducer()
})

beforeEach(() => {
  hostBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gfs-upload-e2e-')))
  fileResource = {
    resourceId: FILE_ID,
    drive: DRIVE,
    parentResourceId: '0f0f0f0f0f0f4f0f8f0f0f0f0f0f0f0f',
    name: 'notes.md',
    kind: 'file',
    pathCache: '/notes.md',
    version: 4,
    bytes: 3,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-11-01T10:00:00.000Z',
  }
  stored.clear()
  stored.set(FILE_RID, Buffer.from('old'))
  mutations.length = 0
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

function loopFor(registry: NativeToolRegistry, responses: unknown[]) {
  const create = vi.fn()
  for (const response of responses) create.mockResolvedValueOnce(response)
  const provider = new ClaudeProvider(
    { baseURL: 'https://api.anthropic.com', messages: { create } } as never,
    MODEL
  )
  const loopConfig = buildLoopConfig({
    reasoning: new DefaultReasoningPort(
      new LlmPortAdapter(provider, MODEL, 'claude'),
      new DefaultPromptBuilder({ nativeToolPresentation: 'direct' })
    ),
    toolRegistry: registry,
    safety: new BasicSafety(),
    events: new SimpleEventEmitter(),
    conversation: makeFakeConversation(),
    maxIterations: 10,
  })
  const messages: ChatMessage[] = [{ role: 'user', content: message.content }]
  return { create, run: () => runToolUseLoop(loopConfig, messages) }
}

/** The wire messages of the n-th request (0-based) to Anthropic. */
function wire(create: ReturnType<typeof vi.fn>, index: number): string {
  return JSON.stringify((create.mock.calls[index][0] as { messages: unknown[] }).messages)
}

describe('a clerum__gfs_write cut at the output limit', () => {
  it('writes nothing, is redirected to file_write + upload, and GFS gets the whole content', async () => {
    const { registry, root } = chatRegistry()
    // Witness: the guidance below is the one for a registry that has the upload.
    expect(registry.get(UPLOAD)).not.toBeNull()
    expect(registry.get('file_write')).not.toBeNull()

    const { create, run } = loopFor(registry, [
      // Cut while writing `content`: only the keys before it are complete.
      anthropicTurn(
        'cut',
        {
          type: 'tool_use',
          name: 'clerum__gfs_write',
          input: { drive: DRIVE, resourceId: FILE_RID, ifMatch: 4 },
        },
        'max_tokens'
      ),
      anthropicTurn(
        'part1',
        { type: 'tool_use', name: 'file_write', input: { path: 'report.md', content: PART_ONE } },
        'tool_use'
      ),
      anthropicTurn(
        'part2',
        {
          type: 'tool_use',
          name: 'file_write',
          input: { path: 'report.md', content: PART_TWO, append: true },
        },
        'tool_use'
      ),
      anthropicTurn(
        'upload',
        {
          type: 'tool_use',
          name: UPLOAD,
          input: { drive: DRIVE, path: 'report.md', resourceId: FILE_RID, ifMatch: 4 },
        },
        'tool_use'
      ),
      anthropicTurn('done', { type: 'text', text: 'The report is on EvenDrive.' }, 'end_turn'),
    ])
    const result = await run()

    expect(result).toMatchObject({ type: 'response', content: 'The report is on EvenDrive.' })
    expect(create).toHaveBeenCalledTimes(5)

    // The cut call reached the model as a tool_result carrying the GFS
    // instruction, with the upload named and the size bound from the cut
    // response's 300 output tokens.
    const second = wire(create, 1)
    expect(second).toContain('"tool_use_id":"toolu_cut"')
    expect(second).toContain(
      "Error: output_truncated — this tool call was cut off at the model's output limit and was NOT executed; nothing was written."
    )
    expect(second).toContain(
      `Do not retry inline. Write the content to the workspace in parts with file_write (first call without append, then append: true) and publish it with ${UPLOAD}.`
    )
    expect(second).toContain('Issue exactly one tool call per response.')
    expect(second).toContain(
      'Your response was cut at ~300 output tokens; keep each part under ~100 tokens'
    )

    // The cut call wrote nothing: the only GFS mutation is the upload.
    expect(mutations).toEqual([`PUT /v1/resources/${FILE_RID}/content`])

    // The parts landed in the caller root, and GFS holds exactly them.
    const full = PART_ONE + PART_TWO
    expect(fs.readFileSync(path.join(root, 'report.md'), 'utf8')).toBe(full)
    expect(sha256(stored.get(FILE_RID)!)).toBe(sha256(full))
    expect(fileResource.version).toBe(5)
    expect(wire(create, 4)).toContain(`\\"sha256\\":\\"${sha256(full)}\\"`)
  })

  it('a cut clerum__gfs_create_file is pointed at the create upload and creates nothing', async () => {
    const { registry } = chatRegistry()
    expect(registry.get('clerum__gfs_create_file_from_workspace')).not.toBeNull()
    const { create, run } = loopFor(registry, [
      anthropicTurn(
        'cut',
        {
          type: 'tool_use',
          name: 'clerum__gfs_create_file',
          input: { drive: DRIVE, parentResourceId: fileResource.parentResourceId, name: 'q.md' },
        },
        'max_tokens'
      ),
      anthropicTurn('done', { type: 'text', text: 'I will write it in parts.' }, 'end_turn'),
    ])

    expect(await run()).toMatchObject({ type: 'response' })
    expect(wire(create, 1)).toContain(
      'publish it with clerum__gfs_create_file_from_workspace. Issue exactly one tool call per response.'
    )
    expect(mutations).toEqual([])
  })
})
