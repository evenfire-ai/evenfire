/**
 * A Slack message with `readableContent`: people and the model read the names,
 * in the stored turn, the title and the background session; commands and the
 * workflow access check still decide on `content`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'
import {
  type TurnRun,
  lastUserMessage,
  runTurn,
  slackMessage,
} from '../agent/__tests__/channelTurnHarness'
import { type IncomingAdmissionDeps, createIncomingAdmission } from '../agent/incomingAdmission'
import { looksLikeWorkflowAccessRequest } from '../agent/providerWorkflowAccessGate'
import { config as appConfig } from '../config'
import type { ApprovalConfig } from '../core/extensions/approvalTypes'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { IncomingMessageHandler, type PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import type { Task } from '../queue/types'
import { ResultStore } from '../resultStore'
import type { IncomingMessage } from '../server'

const CONTENT = 'tell <@U0MEMBER002> about <#C0RELEASES>'
const READABLE = 'tell @Bruno Díaz about #releases'

const saved = appConfig.promptCacheEnabled
beforeEach(() => {
  appConfig.promptCacheEnabled = true
})
afterEach(() => {
  appConfig.promptCacheEnabled = saved
})

function setup() {
  const messageQueue = new MessageQueue()
  const taskLifecycle = new TaskLifecycle()
  messageQueue.setLifecycle(taskLifecycle)
  const enqueue = vi.fn<(sessionKey: string, task: Task) => void>()
  const handlerDeps = {
    messageQueue,
    agent: new EventEmitter() as never,
    pendingTaskResults: new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt),
    getModel: () => 'test-model',
    sanitizeAttachments: <T>(a: T) => a,
    timeoutMs: 500,
    sessionProcessor: { enqueue } as never,
    taskLifecycle,
  }
  const dispatch = vi.fn<IncomingAdmissionDeps['dispatch']>(async message =>
    new IncomingMessageHandler(message, handlerDeps).executeAsync()
  )
  const channel = { enabled: true, allowModeChange: true }
  const policy: ApprovalConfig = {
    defaultPolicy: 'channel_users',
    modeCeiling: 'allow_all',
    channels: { slack: channel },
  }
  const admit = createIncomingAdmission({
    limits: { maxCount: 4, maxBytes: 1_000_000, maxFileBytes: 1_000_000 },
    queueReady: () => true,
    degradedReason: () => null,
    hostProvider: () => 'zai',
    getConversationByKey: async () => undefined,
    resolveTaskModel: () => null,
    resolveImageInput: () => undefined,
    applySessionModelSelection: vi.fn(),
    dispatch,
    fileReferenceGfs: () => {
      throw new Error('fixture messages carry no file reference')
    },
    logger: { info: vi.fn(), warn: vi.fn() },
    approvalSnapshot: () => ({ effective: policy, hostSpec: policy, hostLoaded: true }),
  })
  return { admit, dispatch, enqueue }
}

/** The task the real admission and handler create for a message. */
async function admittedTask(message: IncomingMessage) {
  const { admit, enqueue } = setup()
  expect(await admit(message, { async: true })).toMatchObject({ success: true, status: 'pending' })
  // executeAsync hands the task to the session processor under its session key.
  expect(enqueue).toHaveBeenCalledTimes(1)
  const [sessionKey, task] = enqueue.mock.calls[0]
  return { sessionKey, task }
}

async function storedConversation(run: TurnRun) {
  const conversation = await run.manager.getSessionByKeyAsync(run.executor.sessionKey!)
  expect(conversation!.turns).toHaveLength(1)
  return conversation!
}

describe('the stored turn and the title', () => {
  it('hold the readable text, and the model reads it', async () => {
    const { task } = await admittedTask(
      slackMessage({ content: CONTENT, readableContent: READABLE })
    )
    const run = await runTurn(task)
    const conversation = await storedConversation(run)
    expect(conversation.turns[0].user_input).toBe(READABLE)
    expect(conversation.title).toBe(READABLE)
    expect(run.requests).toHaveLength(1)
    const sent = lastUserMessage(run.requests[0]).content
    expect(sent).toContain(READABLE)
    expect(sent).not.toContain('U0MEMBER002')
    // The message itself keeps the text the person typed.
    expect(task.sourceMessage!.content).toBe(CONTENT)
  })

  it('hold the content when there is no readable text', async () => {
    const { task } = await admittedTask(slackMessage({ content: CONTENT }))
    const conversation = await storedConversation(await runTurn(task))
    expect(conversation.turns[0].user_input).toBe(CONTENT)
    expect(conversation.title).toBe(CONTENT)
  })
})

describe('/bg', () => {
  it('is taken out of both texts, and the turn runs in the background session', async () => {
    const { sessionKey, task } = await admittedTask(
      slackMessage({ content: `/bg ${CONTENT}`, readableContent: `/bg ${READABLE}` })
    )
    expect(sessionKey).toBe(`bg-${task.id}`)
    expect(task.sourceMessage!.content).toBe(CONTENT)
    expect(task.sourceMessage!.readableContent).toBe(READABLE)
    const conversation = await storedConversation(await runTurn(task))
    expect(conversation.turns[0].user_input).toBe(READABLE)
  })

  it('in the readable text alone starts no background session', async () => {
    const { sessionKey, task } = await admittedTask(
      slackMessage({ content: '<@U0MEMBER002> now', readableContent: '/bg now' })
    )
    expect(sessionKey).toBeTruthy()
    expect(sessionKey).not.toContain('bg-')
    expect(task.sourceMessage!.readableContent).toBe('/bg now')
  })
})

describe('commands are read from content', () => {
  it('a command in content is answered and creates no task', async () => {
    const { admit, dispatch } = setup()
    const answer = await admit(
      slackMessage({ content: 'approval-mode auto', readableContent: 'hello @Bruno' }),
      { async: true }
    )
    expect(answer.response).toContain('Effective mode is')
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('the same command in the readable text alone is an ordinary message', async () => {
    const { admit, dispatch } = setup()
    const answer = await admit(
      slackMessage({ content: '<@U0MEMBER002>', readableContent: 'approval-mode auto' }),
      { async: true }
    )
    expect(answer).toMatchObject({ success: true, status: 'pending' })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
})

describe('the workflow access check reads content', () => {
  const content = 'ask <@U0MEMBER002> for the status'
  const readableContent = 'ask @Workflow Builder for the status'
  const unresolved = { resolveChannelCallerContext: vi.fn(async () => null) }

  it('a name that reads like a workflow request does not deny the turn', async () => {
    expect(looksLikeWorkflowAccessRequest(content)).toBe(false)
    expect(looksLikeWorkflowAccessRequest(readableContent)).toBe(true)
    const { task } = await admittedTask(slackMessage({ content, readableContent }))
    const run = await runTurn(task, undefined, unresolved)
    expect(run.requests).toHaveLength(1)
    const conversation = await storedConversation(run)
    expect(conversation.turns[0]).toMatchObject({ user_input: readableContent, response: 'done' })
  })

  it('the same words typed by the person are denied', async () => {
    const { task } = await admittedTask(slackMessage({ content: readableContent }))
    const run = await runTurn(task, undefined, unresolved)
    expect(run.requests).toHaveLength(0)
    const conversation = await storedConversation(run)
    expect(conversation.turns[0].response).toBeTruthy()
    expect(conversation.turns[0].response).not.toBe('done')
  })
})
