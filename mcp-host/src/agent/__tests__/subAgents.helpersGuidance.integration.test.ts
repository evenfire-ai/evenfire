/**
 * The helpers section of the parent's system prompt, end to end on the real
 * state machine (helpers/subAgentHarness.ts). The section follows the spawn
 * tool: it is in a parent request exactly when clerum__spawn_agent is in that
 * turn's tool list, on the prompt-cache path and on the legacy path, and a
 * Host switch change reaches the next turn in both directions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { config as appConfig } from '../../config'
import { HELPERS_TEXT } from '../../core/reasoning/promptBuilder'
import type { ChatMessage } from '../../core/types'
import { SUB_AGENTS_DISABLED } from '../../subAgents/config'
import { HELPER_PROMPT_STATEMENTS } from '../../subAgents/helperPrompt'
import { SPAWN_AGENT_DESCRIPTION } from '../../subAgents/spawnAgentTool'
import { NAMES_SENTENCE } from '../channelContext'
import {
  type ModelCall,
  type SubAgentHarness,
  createSubAgentHarness,
  spawnCall,
} from './helpers/subAgentHarness'

const SPAWN = 'clerum__spawn_agent'

const saved = {
  enableApproval: appConfig.enableApproval,
  promptCacheEnabled: appConfig.promptCacheEnabled,
  nativeToolPresentation: appConfig.nativeToolPresentation,
}
let harness: SubAgentHarness | undefined

beforeEach(() => {
  appConfig.enableApproval = true
  appConfig.nativeToolPresentation = 'direct'
})
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
  Object.assign(appConfig, saved)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function systemText(call: ModelCall | undefined): string {
  const first: ChatMessage | undefined = call?.messages[0]
  expect(first?.role).toBe('system')
  return String(first!.content)
}

function parentCall(h: SubAgentHarness, index: number): ModelCall {
  const call = h.modelCalls.find(c => c.role === 'parent' && c.index === index)
  expect(call).toBeDefined()
  return call!
}

describe.each([
  ['prompt-cache path', true],
  ['legacy path', false],
])('helpers section on the %s', (_path, promptCacheEnabled) => {
  beforeEach(() => {
    appConfig.promptCacheEnabled = promptCacheEnabled
  })

  /** The parent's prompt came from the path under test. */
  function expectPath(h: SubAgentHarness, parentSystem: string): void {
    if (promptCacheEnabled) {
      expect(h.promptCacheWrites).toBeGreaterThan(0)
      expect(parentSystem).toContain('## Runtime')
    } else {
      expect(h.promptCacheWrites).toBe(0)
      expect(parentSystem).toContain('Current date and time:')
    }
  }

  it("helpers on: the parent's first request carries it once; the helper's first request does not", async () => {
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      script: {
        parent: [spawnCall([{ task: 'HK-guide list the open issues' }]), 'combined'],
        helpers: { 'HK-guide': ['three issues'] },
      },
    })
    await harness.runTurn()

    const parentFirst = parentCall(harness, 0)
    expect(parentFirst.tools.some(t => t.name === SPAWN)).toBe(true)
    expectPath(harness, systemText(parentFirst))
    expect(systemText(parentFirst).split(HELPERS_TEXT)).toHaveLength(2)

    const helperFirst = harness.modelCalls.find(c => c.key === 'HK-guide' && c.index === 0)
    const helperSystem = systemText(helperFirst)
    // Positive control: this is the helper's own prompt, and the spawn ran.
    expect(helperSystem).toContain(HELPER_PROMPT_STATEMENTS[0])
    expect(harness.spawnResult().results[0]).toMatchObject({ status: 'completed' })
    expect(helperSystem).not.toContain(HELPERS_TEXT)
  })

  it.each([
    ['slack', 2],
    ['teams', 1],
    ['telegram', 1],
    ['rpc', 1],
  ] as const)(
    "on %s, what a name is stands in the helper's prompt %i - 1 times",
    async (channelType, parts) => {
      harness = createSubAgentHarness({
        channelType,
        mode: 'allow_all',
        script: {
          parent: [spawnCall([{ task: 'HK-names list the open issues' }]), 'combined'],
          helpers: { 'HK-names': ['three issues'] },
        },
      })
      await harness.runTurn()

      const helper = harness.modelCalls.find(c => c.key === 'HK-names' && c.index === 0)
      expect(systemText(helper)).toContain(HELPER_PROMPT_STATEMENTS[0])
      expect(systemText(helper).split(NAMES_SENTENCE)).toHaveLength(parts)
      expect(harness.spawnResult().results[0]).toMatchObject({ status: 'completed' })
    }
  )

  it('a Host switch change in one session: off, on, off; the next turn gains then loses it, and both off turns send the same prompt', async () => {
    // The legacy prompt stamps the time; hold it so turns compare byte for byte.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T12:00:00Z'))
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      subAgents: SUB_AGENTS_DISABLED,
      script: { parent: ['turn one', 'turn two', 'turn three'], helpers: {} },
    })

    await harness.runTurn()
    harness.hostChange({ subAgents: { enabled: true } })
    await harness.runTurn()
    harness.hostChange({ subAgents: { enabled: false } })
    await harness.runTurn()
    expect(harness.replies).toEqual(['turn one', 'turn two', 'turn three'])

    const [off, on, offAgain] = [0, 1, 2].map(index => parentCall(harness!, index))
    expect(off.tools.some(t => t.name === SPAWN)).toBe(false)
    expect(on.tools.some(t => t.name === SPAWN)).toBe(true)
    expect(offAgain.tools.some(t => t.name === SPAWN)).toBe(false)

    const [offText, onText, offAgainText] = [off, on, offAgain].map(systemText)
    expectPath(harness, offText)
    expect(offText).not.toContain(SPAWN)
    expect(onText.split(HELPERS_TEXT)).toHaveLength(2)
    expect(offAgainText).toBe(offText)
    // The section, and on the legacy path the spawn tool's line in the tool
    // list, are all the switch adds.
    expect(
      onText
        .replace(`\n\n${HELPERS_TEXT}`, '')
        .replace(`\n- **${SPAWN}**: ${SPAWN_AGENT_DESCRIPTION}`, '')
    ).toBe(offText)
  })

  it('a Host switch change in one session: on, then off; the next turn loses it', async () => {
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      script: { parent: ['turn one', 'turn two'], helpers: {} },
    })

    await harness.runTurn()
    harness.hostChange({ subAgents: { enabled: false } })
    await harness.runTurn()
    expect(harness.replies).toEqual(['turn one', 'turn two'])

    const [on, off] = [0, 1].map(index => parentCall(harness!, index))
    expect(on.tools.some(t => t.name === SPAWN)).toBe(true)
    expect(off.tools.some(t => t.name === SPAWN)).toBe(false)
    const [onText, offText] = [on, off].map(systemText)
    expectPath(harness, offText)
    expect(onText.split(HELPERS_TEXT)).toHaveLength(2)
    expect(offText).not.toContain(HELPERS_TEXT)
  })
})
