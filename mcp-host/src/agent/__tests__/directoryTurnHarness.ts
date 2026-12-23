/**
 * Turns that look up the channel directory, on top of `channelTurnHarness`:
 * control-api is a stubbed `fetch`, the workspace is a real directory, and the
 * model is a script. `useDirectoryHost` prepares and cleans both per test.
 */
import { afterEach, beforeEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ConversationManager } from '../../core/conversation/conversation'
import {
  type StoreHandle,
  makeSqliteStore,
} from '../../core/conversation/persistence/__tests__/testHelpers'
import { SessionSearchService } from '../../core/sessionSearch'
import type { ToolCall } from '../../core/types'
import { ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import type { TaskExecutorDeps } from '../taskExecutor'
import {
  CHANNEL_ID,
  LINKED_USER_ID,
  type RecordedRequest,
  type Reply,
  type Respond,
  SENDER_ID,
  type TurnRun,
  channelTask,
  runTurn,
  slackMessage,
} from './channelTurnHarness'

export const DIRECTORY_TOOL = 'clerum__channel_directory'

export interface DirectoryRequest {
  url: string
  body: Record<string, unknown>
}

/** What control-api answers; a rejection stands for a timeout or a lost connection. */
export type DirectoryAnswer = () => Response | Promise<Response>

export interface TurnOptions {
  sender?: string
  content?: string
  /** Another channel is another conversation of the same person. */
  channelId?: string
  contextWindowTokens?: number
  sessionSearchService?: TaskExecutorDeps['sessionSearchService']
}

interface RecordedAnswers {
  cases: Array<{ case: string; status: number; body: unknown }>
}

/** An answer recorded from the control-api route. */
export function recorded(name: string): { status: number; body: unknown } {
  const file = path.resolve(
    __dirname,
    '../../../../tests/contracts/channel-directory-responses.json'
  )
  const found = (JSON.parse(fs.readFileSync(file, 'utf8')) as RecordedAnswers).cases.find(
    entry => entry.case === name
  )
  if (!found) throw new Error(`no recorded directory answer is called "${name}"`)
  return found
}

export const answers =
  (name: string): DirectoryAnswer =>
  () => {
    const { status, body } = recorded(name)
    return Response.json(body, { status })
  }

export const OTHER_SENDER = 'U0OTHER'
const OTHER_LINKED_USER_ID = '00000000-0000-4000-8000-000000000002'

let turnCount = 0

export interface DirectoryHost {
  root: string
  provider: ScopedWorkspaceProvider
  /** Directory requests that went out, in order. */
  requests: DirectoryRequest[]
  answer: DirectoryAnswer
  /** The dependencies of a turn of this person. */
  deps(sender: string): Partial<TaskExecutorDeps>
  /** Runs one Slack turn of a person, by default the same one in the same channel. */
  turn(manager: ConversationManager, respond: Respond, options?: TurnOptions): Promise<TurnRun>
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
    host.deps = sender => ({
      workspaceService: host.provider.forSource(slackSource(sender)),
      resolveChannelCallerContext: async message => ({
        targetUserId: message.sender === SENDER_ID ? LINKED_USER_ID : OTHER_LINKED_USER_ID,
        conversationId: `slack:${message.channelId}`,
        originChannelType: 'slack',
        providerUserId: message.sender,
        providerChannelId: message.channelId,
      }),
    })
    host.turn = (manager, respond, options = {}) => {
      const { sender = SENDER_ID, content = 'hello', channelId = CHANNEL_ID, ...deps } = options
      turnCount += 1
      const message = slackMessage({
        sender,
        content,
        channelId,
        messageId: `${1765000000 + turnCount}.000400`,
        providerIdentity: {
          ...slackMessage().providerIdentity!,
          providerUserId: sender,
          providerChannelId: channelId,
        },
      })
      return runTurn(channelTask(message, `directory-turn-${turnCount}`), respond, {
        ...host.deps(sender),
        conversationManager: manager,
        ...deps,
      })
    }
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

/** One process of the Host over a database file. */
export interface Pod extends StoreHandle {
  manager: ConversationManager
  search: SessionSearchService
}

export function openPod(dbPath: string, cacheSize = 8): Pod {
  const handle = makeSqliteStore({ dbPath, cacheSize })
  return {
    ...handle,
    manager: new ConversationManager(handle.store),
    search: new SessionSearchService({ persistQueue: handle.persistQueue }),
  }
}

/** Lets the queued writes land, then ends the process. */
export async function closePod(pod: Pod): Promise<void> {
  await pod.persistQueue.drain()
  await pod.shutdown()
  pod.worker.terminate()
}

/** The suspended turn as another process of the Host sees it. */
export function runOn(pod: Pod, run: TurnRun): TurnRun {
  return {
    ...run,
    manager: pod.manager,
    deps: { ...run.deps, conversationManager: pod.manager },
  }
}

/** Text of the tool results the model read in its last request of a turn. */
export function toolResults(requests: RecordedRequest[]): string[] {
  return requests[requests.length - 1].messages
    .filter(message => message.role === 'tool')
    .map(message => message.content)
}
