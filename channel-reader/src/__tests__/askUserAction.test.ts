import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import {
  isSharedQuestionSurface,
  parseAskUserAction,
  questionDelivery,
  questionMessageOptions,
  questionPromptText,
  questionTypedAnswer,
  selectionForAskIndex,
} from '../askUserAction'

const { parsePauseActionValue } = createRequire(import.meta.url)(
  '../../../packages/external-channel-contracts/index.cjs'
) as { parsePauseActionValue: (text: string) => unknown }

const TOOL_APPROVAL_ACTION_RE = /^tool:([alcsd]):([A-Za-z0-9_-]{16})$/

describe('ask user channel action', () => {
  it('does not parse as a tool approval or a pause action', () => {
    const value = 'ask:1:exampletoken1234'
    expect(parseAskUserAction(value)).toEqual({ index: 1, token: 'exampletoken1234' })
    expect(TOOL_APPROVAL_ACTION_RE.test(value)).toBe(false)
    expect(parsePauseActionValue(value)).toBeNull()
    expect(questionDelivery(1)).toBe('edit-status')
    expect(questionDelivery(2)).toBe('new-message')
  })

  it('posts the second choice as ask:2 and hides the question in a shared room', () => {
    const options = ['Acme', 'Beta']
    const token = 'exampletoken1234'
    expect(selectionForAskIndex(2, options)).toBe('Beta')
    const shared = questionPromptText({
      question: 'Which company?',
      options,
      shared: true,
      numbered: true,
    })
    expect(shared).not.toContain('Which company?')
    expect(shared).toContain('A choice is needed')
    expect(shared).toContain('2. Beta')
    const direct = questionPromptText({
      question: 'Which company?',
      options,
      shared: false,
      numbered: false,
    })
    expect(direct).toContain('Which company?')
    expect(isSharedQuestionSurface({ channelType: 'slack', channelId: 'D123' })).toBe(false)
    expect(isSharedQuestionSurface({ channelType: 'slack', channelId: 'C123' })).toBe(true)
    expect(
      isSharedQuestionSurface({
        channelType: 'teams',
        channelId: '19:chat',
        providerIdentity: { providerChannelType: 'groupChat' },
      })
    ).toBe(true)
    const slack = questionMessageOptions('slack', direct, options, token)
    const values = JSON.stringify(slack)
    expect(values).toContain('ask:2:exampletoken1234')
    expect(values).not.toContain('tool:a:')
    expect(values).not.toContain('tool:d:')
  })

  it('skips a typed credential and does not return the raw value', () => {
    const secret = 'bearer fixture-token'
    const answer = questionTypedAnswer(secret, ['Acme', 'Beta'])
    expect(answer).toEqual({ status: 'skipped' })
    expect(JSON.stringify(answer)).not.toContain('fixture-token')
    expect(questionTypedAnswer('2', ['Acme', 'Beta'])).toEqual({
      status: 'answered',
      selection: 'Beta',
    })
    expect(questionTypedAnswer('never mind', ['Acme', 'Beta'])).toEqual({
      status: 'answered',
      text: 'never mind',
    })
    expect(questionTypedAnswer('namespace prod', ['Acme', 'Beta'])).toEqual({ status: 'skipped' })
    expect(questionTypedAnswer('deploy to the staging namespace', ['Acme', 'Beta'])).toEqual({
      status: 'answered',
      text: 'deploy to the staging namespace',
    })
    expect(questionTypedAnswer('the namespace is prod-ns-01', ['Acme', 'Beta'])).toEqual({
      status: 'skipped',
    })
    expect(questionTypedAnswer('7', ['Acme', 'Beta'])).toBeNull()
    expect(questionTypedAnswer('7', [])).toEqual({ status: 'answered', text: '7' })
  })
})
