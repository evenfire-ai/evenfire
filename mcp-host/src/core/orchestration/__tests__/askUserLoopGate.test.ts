/**
 * ask_user suspends only when the loop opted in. A /bg or cron loop leaves
 * askUserEnabled false, so a forged call is an unavailable result and the
 * turn does not pause.
 */
import { describe, expect, it, vi } from 'vitest'
import { makeFakeConversation } from '../../conversation/__testing__/makeFakeConversation'
import type { ReasoningPort, ToolRegistry } from '../../interfaces'
import { BasicSafety } from '../../safety/safety'
import { askUserResultJson } from '../../tools/askUserPolicy'
import type { RespondResult, ToolCall } from '../../types'
import { SimpleEventEmitter } from '../eventEmitter'
import { type LoopConfig, buildLoopConfig } from '../loopConfig'
import { runToolUseLoop } from '../toolUseLoop'

const ASK: ToolCall = {
  id: 'tc_ask',
  name: 'ask_user',
  arguments: { question: 'Which company?', options: ['Acme', 'Beta'] },
}

function setup(askUserEnabled: boolean) {
  const script: RespondResult[] = [
    { type: 'tool_calls', calls: [ASK] },
    { type: 'text', content: 'after the question' },
  ]
  let index = 0
  const next = async (): Promise<RespondResult> => script[index++]!
  const reasoning: ReasoningPort = {
    respondWithTools: vi.fn(next),
    continueWithToolResults: vi.fn(next),
  }
  const registry: ToolRegistry = {
    get: () => null,
    listDefinitions: () => [],
    register: vi.fn(),
  }
  const config: LoopConfig = buildLoopConfig({
    reasoning,
    toolRegistry: registry,
    safety: new BasicSafety(),
    events: new SimpleEventEmitter(),
    conversation: makeFakeConversation(),
    maxIterations: 4,
  })
  config.executionMode = 'interactive'
  config.askUserEnabled = askUserEnabled
  config.measureToolMessage = message => (message.content ?? '').length
  return { reasoning, config }
}

describe('runToolUseLoop — ask_user opt-in', () => {
  it('returns unavailable and does not suspend when the loop did not opt in', async () => {
    const { reasoning, config } = setup(false)

    const result = await runToolUseLoop(config, [{ role: 'user', content: 'hello' }])

    expect(reasoning.respondWithTools).toHaveBeenCalledTimes(1)
    expect(result.type).not.toBe('need_approval')
    expect(reasoning.continueWithToolResults).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining([
        expect.objectContaining({
          tool_call_id: 'tc_ask',
          name: 'ask_user',
          is_error: true,
          content: askUserResultJson({ status: 'unavailable' }),
        }),
      ])
    )
  })

  it('suspends question_required when the loop opted in', async () => {
    const { reasoning, config } = setup(true)

    const result = await runToolUseLoop(config, [{ role: 'user', content: 'hello' }])

    expect(reasoning.respondWithTools).toHaveBeenCalledTimes(1)
    expect(reasoning.continueWithToolResults).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      type: 'need_approval',
      approval: {
        reason: 'question_required',
        tool_name: 'ask_user',
        authorization_scope: 'exact_invocation',
        description: 'A choice is needed',
        parameters: { question: 'Which company?', options: ['Acme', 'Beta'] },
      },
    })
  })
})
