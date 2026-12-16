import { describe, expect, it } from 'vitest'
import {
  ASK_USER_COMPLETED_CAP,
  ASK_USER_TOOL_NAME,
  ASK_USER_WAIT_MS,
  childToolNames,
  countAnsweredAskUser,
  evaluateAskUserCall,
  normalizeQuestionAnswer,
  questionDelivery,
  suspensionExpiresAt,
  workflowTurnBlocksAskUser,
} from '../askUserPolicy'
import { AskUserTool } from '../askUserTool'

const open = { blocked: false, completed: 0, open: false, promptVisible: true }

describe('ask_user policy', () => {
  it('rejects a bearer token and an internal id before a card exists', () => {
    expect(
      evaluateAskUserCall({ ...open, args: { question: 'paste Bearer abc.def.ghi' } })
    ).toEqual({ error: 'question is not allowed' })
    expect(
      evaluateAskUserCall({ ...open, args: { question: 'which namespace should I use?' } })
    ).toEqual({ error: 'question is not allowed' })
    expect(
      evaluateAskUserCall({
        ...open,
        args: { question: 'Which team?', options: ['A', 'run id 123'] },
      })
    ).toEqual({ error: 'option is not allowed' })
  })

  it('does not replace an open question and stops after three answers', () => {
    const args = { question: 'Which quarter?', options: ['Q1', 'Q2'] }
    expect(evaluateAskUserCall({ ...open, open: true, args })).toEqual({
      error: 'a question is already open',
    })
    expect(evaluateAskUserCall({ ...open, completed: ASK_USER_COMPLETED_CAP, args })).toEqual({
      error: 'ask limit for this turn',
    })
  })

  it('rejects a workflow trigger, list, or artifact turn', () => {
    expect(workflowTurnBlocksAskUser('run the acme-onboarding workflow')).toBe(true)
    expect(workflowTurnBlocksAskUser('list the workflow recipes I can run')).toBe(true)
    expect(workflowTurnBlocksAskUser('download the acme-onboarding workflow result')).toBe(true)
    expect(
      evaluateAskUserCall({ ...open, blocked: true, args: { question: 'Which file?' } })
    ).toEqual({
      error: 'unavailable',
    })
  })

  it('counts answered results and keeps the tool on the parent list only', () => {
    expect(
      countAnsweredAskUser([
        {
          role: 'tool',
          name: ASK_USER_TOOL_NAME,
          content: '{"status":"answered","selection":"Q2"}',
        },
        { role: 'tool', name: ASK_USER_TOOL_NAME, content: '{"status":"timed_out"}' },
      ])
    ).toBe(1)
    const answered = {
      role: 'tool' as const,
      name: ASK_USER_TOOL_NAME,
      content: '{"status":"answered","selection":"Q2"}',
    }
    expect(
      countAnsweredAskUser([
        { role: 'user', content: 'earlier' },
        answered,
        answered,
        answered,
        { role: 'user', content: 'this turn' },
        answered,
        {
          role: 'user',
          content: 'injected recovery',
          loopInjected: true,
        },
        answered,
      ])
    ).toBe(2)
    expect(childToolNames(['file_read', ASK_USER_TOOL_NAME])).toEqual(['file_read'])
    expect(questionDelivery(1)).toBe('edit-status')
    expect(questionDelivery(2)).toBe('new-message')
  })

  it('skips a typed credential and waits 15 minutes when approvals never time out', () => {
    const secret = 'bearer fixture-token'
    const normalized = normalizeQuestionAnswer({ status: 'answered', text: secret })
    expect(normalized).toEqual({ status: 'skipped' })
    expect(JSON.stringify(normalized)).not.toContain(secret)
    expect(normalizeQuestionAnswer({ status: 'answered', text: 'never mind' })).toEqual({
      status: 'answered',
      text: 'never mind',
    })
    const password = 'password=fixture-secret-value'
    expect(normalizeQuestionAnswer({ status: 'answered', selection: password })).toEqual({
      status: 'skipped',
    })
    expect(
      JSON.stringify(normalizeQuestionAnswer({ status: 'answered', text: 'namespace prod' }))
    ).not.toContain('namespace prod')
    expect(
      normalizeQuestionAnswer({
        status: 'answered',
        text: 'deploy to the staging namespace',
      })
    ).toEqual({ status: 'answered', text: 'deploy to the staging namespace' })
    expect(
      normalizeQuestionAnswer({ status: 'answered', text: 'the namespace is prod-ns-01' })
    ).toEqual({ status: 'skipped' })
    expect(suspensionExpiresAt(1_000, 'question_required', 0)).toBe(1_000 + ASK_USER_WAIT_MS)
    expect(suspensionExpiresAt(1_000, 'approval_required', 0)).toBeUndefined()
  })

  it('does not execute the tool as a grant', async () => {
    const output = await new AskUserTool().execute()
    expect(output.is_error).toBe(true)
    expect(output.content).toContain('"status":"unavailable"')
  })
})
