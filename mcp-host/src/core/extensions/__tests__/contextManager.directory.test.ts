/**
 * What compaction writes about a turn that looked the channel directory up: it
 * goes to the daily log of the person who asked, as for any other turn, and no
 * other person's prompt or memory search shows it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SENDER_ID, type TurnRun, requestText } from '../../../agent/__tests__/channelTurnHarness'
import {
  OTHER_SENDER,
  calls,
  lookUp,
  script,
  slackSource,
  toolResults,
  useDirectoryHost,
} from '../../../agent/__tests__/directoryTurnHarness'
import { AgentStateMachine } from '../../../agent/stateMachine'
import { TaskLifecycle } from '../../../lifecycle/taskLifecycle'
import { MessageQueue } from '../../../queue/messageQueue'
import { estimateTokens } from '../../conversation/compaction'
import { ConversationManager } from '../../conversation/conversation'
import type { LlmPort } from '../../interfaces'
import { type ChatMessage, FinishReason } from '../../types'
import { PressureContextManager } from '../contextManager'

const PLANTED = 'Planted Name'
const SUMMARY = `- Listed for the user: ${PLANTED}`
const DONE = { content: 'done' }
const host = useDirectoryHost()

/** Summarizes like a model would: it repeats the name when the text has it. */
function summaryOf(messages: ChatMessage[]) {
  const text = messages.map(message => message.content).join('\n')
  return {
    content: text.includes(PLANTED) ? SUMMARY : '- Nothing listed',
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    finish_reason: FinishReason.Stop,
  }
}

/** A marked turn whose reply has the name, and enough turns after it to archive it. */
async function conversationWithLookup(manager: ConversationManager): Promise<TurnRun> {
  const run = await host.turn(
    manager,
    script(calls(lookUp()), { content: `${PLANTED} can use this channel` }),
    { content: 'who is here' }
  )
  for (let i = 0; i < 10; i += 1) {
    await host.turn(manager, script(DONE), { content: `filler ${i}` })
  }
  return run
}

function dailyLog(sender: string): string | null {
  return host.own(sender, `daily/${new Date().toISOString().slice(0, 10)}.md`)
}

async function expectOnlyTheAskerHasIt(): Promise<void> {
  expect(dailyLog(SENDER_ID)).toContain(PLANTED)
  expect(dailyLog(OTHER_SENDER) ?? '').not.toContain(PLANTED)

  const searchMemory = script(calls(['memory_search', { query: PLANTED }]), DONE)
  const ask = (sender: string) => host.turn(new ConversationManager(), searchMemory, { sender })
  const mine = await ask(SENDER_ID)
  // Witness: the same request of the person who asked does find it.
  expect(toolResults(mine.requests)[0]).toContain(PLANTED)
  expect(toolResults(mine.requests)[0]).toContain('daily/')
  const others = await ask(OTHER_SENDER)
  expect(toolResults(others.requests)).toHaveLength(1)
  expect(toolResults(others.requests)[0]).not.toContain('daily/')
  expect(requestText(others.requests[0])).not.toContain(PLANTED)
}

describe('compaction of a marked turn', () => {
  it.each([
    ['archives', 0.82, `${PLANTED} can use this channel`],
    ['summarizes', 0.9, SUMMARY],
  ])('%s it into the daily log of the person who asked', async (_title, pressure, written) => {
    const manager = new ConversationManager()
    const run = await conversationWithLookup(manager)
    const conversation = (await manager.getSessionByKeyAsync(run.executor.sessionKey!))!
    const messages = manager.buildMessageHistory(conversation)
    expect(messages.some(message => message.directoryTurn)).toBe(true)
    const llm: Pick<LlmPort, 'complete'> = {
      complete: async request => summaryOf(request.messages),
    }
    const kept = await new PressureContextManager(
      Math.round(estimateTokens(messages) / pressure),
      host.provider.forSource(slackSource(SENDER_ID)),
      llm as unknown as LlmPort
    ).manage(messages, conversation)
    expect(kept.some(message => message.directoryTurn)).toBe(false)
    expect(dailyLog(SENDER_ID)).toContain(written)
    await expectOnlyTheAskerHasIt()
  })

  describe('by /compact', () => {
    let agent: AgentStateMachine
    beforeEach(() => {
      agent = new AgentStateMachine(new MessageQueue(), new TaskLifecycle(), { autoStart: false })
    })
    afterEach(() => agent.stop())

    it('summarizes it into the daily log of the person who asked', async () => {
      agent.setWorkspaceProvider(host.provider)
      agent.setLLMProvider(
        {
          getProviderType: () => 'claude',
          completeSingleTurn: async (messages: ChatMessage[]) => summaryOf(messages),
        } as never,
        'claude-test'
      )
      const run = await conversationWithLookup(agent.getConversationManager())
      const compacted = await agent.compactSession({ sessionKey: run.executor.sessionKey! })
      expect(compacted.kind).toBe('ok')
      expect(dailyLog(SENDER_ID)).toContain(SUMMARY)
      await expectOnlyTheAskerHasIt()
    })
  })
})
