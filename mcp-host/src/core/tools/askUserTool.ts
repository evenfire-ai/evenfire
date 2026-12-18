import type { Tool } from '../interfaces'
import type { ToolOutput, ValidationResult } from '../types'
import { ASK_USER_TOOL_NAME, askUserResultJson, parseAskUserQuestion } from './askUserPolicy'

/** The model calls this to ask one question. The loop suspends before execute. */
export class AskUserTool implements Tool {
  name(): string {
    return ASK_USER_TOOL_NAME
  }

  description(): string {
    return [
      'Ask the person one question and wait.',
      'Use it when a missing decision would change the action and no tool can look it up.',
      'Omit options when the answer is free text.',
      'Do not use it for credentials, internal ids, permission to run a tool, a workflow trigger, a workflow target, or a missing recipe field.',
      'A timeout or a skipped card ends the turn.',
    ].join(' ')
  }

  parametersSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'One sentence.' },
        options: {
          type: 'array',
          items: { type: 'string' },
          minItems: 2,
          maxItems: 4,
          description: 'Two to four choices. Omit for free text. The first is recommended.',
        },
      },
      required: ['question'],
      additionalProperties: false,
    }
  }

  validateParams(params: Record<string, unknown>): ValidationResult {
    const parsed = parseAskUserQuestion(params)
    if (typeof parsed === 'string') return { is_valid: false, errors: [parsed] }
    return { is_valid: true, errors: [] }
  }

  async execute(): Promise<ToolOutput> {
    return {
      content: askUserResultJson({ status: 'unavailable' }),
      duration_ms: 0,
      is_error: true,
    }
  }

  requiresSanitization(): boolean {
    return false
  }

  requiresApproval(): boolean {
    return false
  }
}
