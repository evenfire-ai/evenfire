/**
 * Turns that look up the channel directory, on top of `channelTurnHarness`:
 * control-api is a stubbed `fetch`, the workspace is a real directory, and the
 * model is a script. `useDirectoryHost` prepares and cleans both per test.
 */
import { afterEach, beforeEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ToolCall } from '../../core/types'
import { ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import type { TaskExecutorDeps } from '../taskExecutor'
import type { RecordedRequest, Reply, Respond } from './channelTurnHarness'

export const DIRECTORY_TOOL = 'clerum__channel_directory'

export interface DirectoryRequest {
  url: string
  body: Record<string, unknown>
}

/** What control-api answers; a rejection stands for a timeout or a lost connection. */
export type DirectoryAnswer = () => Response | Promise<Response>

export interface DirectoryHost {
  root: string
  provider: ScopedWorkspaceProvider
  /** Directory requests that went out, in order. */
  requests: DirectoryRequest[]
  answer: DirectoryAnswer
  /** The dependencies of a turn of this person. */
  deps(sender: string): Partial<TaskExecutorDeps>
  /** A shared file of the agent, or null when it does not exist. */
  shared(file: string): string | null
  /** A file under the person's own root, or null when it does not exist. */
  own(sender: string, file: string): string | null
}

function readOrNull(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
}

export const unavailable: DirectoryAnswer = () => Response.json({ error: 'busy' }, { status: 503 })

export const timedOut: DirectoryAnswer = () =>
  Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))

/** The workspace of a Slack sender, resolved from the message as the Host does. */
export function slackSource(sender: string) {
  return { sender, channelType: 'slack' as const }
}

export function useDirectoryHost(): DirectoryHost {
  const host = { requests: [], answer: unavailable } as unknown as DirectoryHost
  beforeEach(() => {
    host.root = fs.mkdtempSync(path.join(os.tmpdir(), 'directory-turn-'))
    host.provider = new ScopedWorkspaceProvider(host.root)
    host.requests = []
    host.answer = unavailable
    host.deps = sender => ({ workspaceService: host.provider.forSource(slackSource(sender)) })
    host.shared = file => readOrNull(path.join(host.root, file))
    host.own = (sender, file) =>
      readOrNull(path.join(host.provider.forSource(slackSource(sender)).userRootPath, file))
    vi.stubEnv('MCP_HOST_GATEWAY_URL', 'https://gateway.example.invalid')
    vi.stubEnv('MCP_HOST_WORKFLOW_CONTROL_TOKEN', 'fixture-workflow-control')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        host.requests.push({ url: String(url), body: JSON.parse(String(init?.body)) })
        return host.answer()
      })
    )
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    fs.rmSync(host.root, { recursive: true, force: true })
  })
  return host
}

let callId = 0

/** A reply that calls one or more tools, in this order. */
export function calls(...list: Array<[name: string, args: Record<string, unknown>]>): Reply {
  const tool_calls: ToolCall[] = list.map(([name, args]) => ({
    id: `scripted-${++callId}`,
    name,
    arguments: args,
  }))
  return { content: null, tool_calls }
}

export const lookUp = (args: Record<string, unknown> = { list: 'people' }) =>
  [DIRECTORY_TOOL, args] as [string, Record<string, unknown>]

export const remember = (content: string, target: string) =>
  ['memory_write', { content, target }] as [string, Record<string, unknown>]

/** One reply per model request; the last one repeats. */
export function script(...replies: Reply[]): Respond {
  return index => replies[Math.min(index, replies.length - 1)]
}

/** Text of the tool results the model read in its last request of a turn. */
export function toolResults(requests: RecordedRequest[]): string[] {
  return requests[requests.length - 1].messages
    .filter(message => message.role === 'tool')
    .map(message => message.content)
}
