import { describe, expect, it } from 'vitest'
import { missingWorkflowInputSentence } from '../toolUseLoopWorkflowTriggerFallbacks'

describe('missing workflow input sentence', () => {
  it('ends on the field sentence and ignores an ambiguous target list', () => {
    expect(
      missingWorkflowInputSentence([
        {
          tool_call_id: 'call-1',
          name: 'workflow_trigger',
          is_error: false,
          content: JSON.stringify({
            workflowName: 'risk-review',
            status: 'needs_clarification',
            field: 'company',
            message: 'company is required.',
          }),
        },
      ])
    ).toBe('company is required.')
    expect(
      missingWorkflowInputSentence([
        {
          tool_call_id: 'call-2',
          name: 'workflow_trigger',
          is_error: false,
          content: JSON.stringify({
            status: 'needs_clarification',
            targets: [{ label: 'Treasury' }],
            message: 'Choose a target.',
          }),
        },
      ])
    ).toBeNull()
  })
})
