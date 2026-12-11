import { describe, expect, it } from 'vitest'
import { isAllowedSender, isWorkflowApprovalDecisionCommand } from '../../src/channels/base.js'

describe('isWorkflowApprovalDecisionCommand', () => {
  it.each([
    '/approve due-diligence-review',
    '/deny due-diligence-review',
    '/approve team.daily-report',
    '  /APPROVE Team.Daily-Report  ',
    '\\deny due-diligence-review',
  ])('accepts a decision that names a workflow recipe: %j', content => {
    expect(isWorkflowApprovalDecisionCommand(content)).toBe(true)
  })

  it.each([
    '/approve',
    '/deny',
    '/approve always',
    '/deny always',
    '/approve always later',
    '/approve 00000000-0000-0000-0000-000000000111',
    '/deny 00000000-0000-0000-0000-000000000111',
    '/approved',
    'approve due-diligence-review',
    '/approve due_diligence',
    '/approve .daily-report',
    '/approve daily-report.',
    '/approve\nalways',
  ])('rejects any other text: %j', content => {
    expect(isWorkflowApprovalDecisionCommand(content)).toBe(false)
  })
})

describe('isAllowedSender', () => {
  it('matches case-insensitively and ignores leading @', () => {
    expect(isAllowedSender('Alice', new Set(['alice']))).toBe(true)
    expect(isAllowedSender('@Bob', new Set(['bob']))).toBe(true)
    expect(isAllowedSender('eve', new Set(['@EVE']))).toBe(true)
  })

  it('returns false when sender is not in the set', () => {
    expect(isAllowedSender('mallory', new Set(['alice']))).toBe(false)
  })
})
