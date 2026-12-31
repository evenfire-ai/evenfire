import { describe, expect, it } from 'vitest'
import { statusTextForSteps } from '../src/channels/slackStatusText'
import {
  describeToolError,
  formatFinalMessage,
  formatProgressUpdate,
} from '../src/progressFormatter'
import type { ProgressStep } from '../src/types'

describe('describeToolError', () => {
  it('classifies an authentication failure without leaking the envelope', () => {
    const out = describeToolError('MCP error -32603: Authentication Failed: Bad credentials')
    expect(out).toBe('unavailable (authentication problem). Ask your administrator.')
    expect(out).not.toContain('-32603')
    expect(out).not.toContain('Bad credentials')
  })

  it('classifies a timeout', () => {
    expect(describeToolError('request timed out after 30000ms')).toBe('unavailable (timed out).')
  })

  it('does not misclassify "author" as an authentication problem', () => {
    // Bare `auth` matched inside "author"; anchoring on unauthoriz/authenticat/etc
    // must not catch it.
    expect(describeToolError('search_issues failed: no results for author:jose')).toBe(
      'unavailable.'
    )
  })

  it('does not let a millisecond count containing 401/403 win over a real timeout', () => {
    // Bare `401`/`403` matched inside "4031ms"; \b401\b and \b403\b must not.
    expect(describeToolError('request timed out after 4031ms')).toBe('unavailable (timed out).')
  })

  it('classifies a payload-too-large failure', () => {
    expect(describeToolError('Error: request payload too large')).toBe('unavailable (too large).')
  })

  it('classifies an HTTP 413 as too large', () => {
    expect(describeToolError('HTTP/1.1 413 Payload Too Large')).toBe('unavailable (too large).')
  })

  it('does not misclassify a duration containing 413 as too large', () => {
    // Bare `413` matched inside "4132ms"; \b413\b must not.
    expect(describeToolError('operation finished in 4132ms')).toBe('unavailable.')
  })

  it('does not misclassify "a large number of results" as too large', () => {
    // The literal phrase "too large" is required; a bare "large" must not match.
    expect(describeToolError('search returned a large number of matches')).toBe('unavailable.')
  })

  it('classifies an invalid-argument failure', () => {
    expect(describeToolError('Invalid argument: field "id" is required')).toBe(
      'unavailable (invalid input).'
    )
  })

  it('classifies a malformed-input failure', () => {
    expect(describeToolError('malformed JSON in request body')).toBe('unavailable (invalid input).')
  })

  it('does not misclassify "invalidated" as invalid input', () => {
    // Bare `invalid` matched inside "invalidated"; \binvalid\b must not.
    expect(describeToolError('session invalidated, please retry')).toBe('unavailable.')
  })

  it('classifies a message matching both new categories as the more specific one, deterministically', () => {
    // "invalid" and "too large" both appear here; too large is checked first
    // because it is the more specific diagnosis, so it must win every time.
    expect(describeToolError('invalid request: payload too large (413)')).toBe(
      'unavailable (too large).'
    )
  })

  it('classifies a rate limit', () => {
    expect(describeToolError('429 Too Many Requests')).toBe('unavailable (rate limited).')
  })

  it('does not misclassify a duration containing 429 as a rate limit', () => {
    // Bare `429` matched inside "4291ms"; \b429\b must not.
    expect(describeToolError('operation finished in 4291ms')).toBe('unavailable.')
  })

  it('classifies an HTTP 404 as not found', () => {
    expect(describeToolError('HTTP/1.1 404 Not Found')).toBe('unavailable (not found).')
  })

  it('does not misclassify a duration containing 404 as not found', () => {
    // Bare `404` matched inside "4041ms"; \b404\b must not.
    expect(describeToolError('operation finished in 4041ms')).toBe('unavailable.')
  })

  it('falls back to generic for anything unrecognised', () => {
    expect(describeToolError('kaboom {"secret":"hunter2"}')).toBe('unavailable.')
  })

  it('falls back to generic for undefined', () => {
    expect(describeToolError(undefined)).toBe('unavailable.')
  })
})

const step = (overrides: Partial<ProgressStep> = {}): ProgressStep => ({
  toolCallId: 'c1',
  toolName: 'mongodb-server__find',
  displayName: 'Mongodb-server',
  intentSummary: 'Using Mongodb-server...',
  iteration: 0,
  stepIndex: 0,
  totalSteps: 1,
  state: 'completed',
  durationMs: 340,
  ...overrides,
})

describe('formatProgressUpdate', () => {
  it('shows running step with spinner', () => {
    const result = formatProgressUpdate([step({ state: 'running', durationMs: undefined })])
    expect(result).toContain('Processing')
    expect(result).toContain('●')
    expect(result).toContain('running...')
  })

  it('shows completed step with checkmark and duration', () => {
    const result = formatProgressUpdate([step()])
    expect(result).toContain('✓')
    expect(result).toContain('Mongodb-server')
    expect(result).toContain('find')
    expect(result).toContain('340ms')
  })

  it('shows error step with cross', () => {
    const result = formatProgressUpdate([step({ state: 'error', errorSummary: 'HTTP 404' })])
    expect(result).toContain('✗')
    expect(result).toContain('unavailable (not found).')
    expect(result).not.toContain('HTTP 404')
  })

  it('shows iteration divider when iteration changes', () => {
    const steps = [step({ iteration: 0 }), step({ toolCallId: 'c2', iteration: 1, stepIndex: 0 })]
    const result = formatProgressUpdate(steps)
    expect(result).toContain('Thinking further')
  })

  it('shows tool function name for MCP tools', () => {
    const result = formatProgressUpdate([step()])
    expect(result).toContain('find')
  })

  it('shows tool name for native tools with shared display name', () => {
    const result = formatProgressUpdate([step({ toolName: 'memory_read', displayName: 'Memory' })])
    expect(result).toContain('memory_read')
  })
})

describe('formatFinalMessage', () => {
  it.each(['teams', 'telegram'] as const)('%s: prefixes response with compact summary', medium => {
    const steps = [
      step(),
      step({
        toolCallId: 'c2',
        toolName: 'mongodb-server__aggregate',
        stepIndex: 1,
        totalSteps: 2,
      }),
    ]
    const result = formatFinalMessage(medium, steps, 'Here is your data.')
    expect(result).toContain('✓ 2 tools used')
    expect(result).toMatch(/\n\nHere is your data\.$/)
  })

  it('returns just the response for zero-tool tasks', () => {
    const result = formatFinalMessage('teams', [], 'Just a text response.')
    expect(result).toBe('Just a text response.')
  })

  it('shows warning icon when errors occurred', () => {
    const result = formatFinalMessage('teams', [step({ state: 'error' })], 'Partial response.')
    expect(result).toContain('⚠')
  })

  it.each(['teams', 'telegram'] as const)(
    '%s: drops the summary when both do not fit 4096 chars, and never cuts the response',
    medium => {
      const line = formatFinalMessage(medium, [step()], 'A').slice(0, -1)
      const longestWithLine = 4096 - line.length
      expect(line.length).toBeGreaterThan(0)
      expect(formatFinalMessage(medium, [step()], 'A'.repeat(longestWithLine))).toBe(
        `${line}${'A'.repeat(longestWithLine)}`
      )
      for (const length of [longestWithLine + 1, 4092, 4093, 4096, 4097, 26_000, 100_000]) {
        const response = 'A'.repeat(length)
        expect(formatFinalMessage(medium, [step()], response)).toBe(response)
      }
    }
  )

  it('slack: returns the response alone and whole', () => {
    expect(formatFinalMessage('slack', [step()], 'Here is your data.')).toBe('Here is your data.')
    expect(formatFinalMessage('slack', [step()], 'A'.repeat(5000))).toBe('A'.repeat(5000))
  })
})

describe('statusTextForSteps', () => {
  const running = (overrides: Partial<ProgressStep> = {}) =>
    step({
      state: 'running',
      displayName: 'GitHub',
      intentSummary: 'Looking for the open issues',
      ...overrides,
    })

  it('shows the sentence of the model in a private conversation only', () => {
    expect(statusTextForSteps([running()], 'private')).toBe('Looking for the open issues')
    expect(statusTextForSteps([running()], 'shared')).toBe('Using GitHub')
  })

  it.each(['', ' \n '])('names the tool in a private conversation for the sentence %j', blank => {
    expect(statusTextForSteps([running({ intentSummary: blank })], 'private')).toBe('Using GitHub')
  })

  it('puts a sentence and a tool name with line breaks on one line', () => {
    const steps = [
      running({ intentSummary: 'First line\nsecond\r\n\r\nthird', displayName: 'Git\nHub' }),
    ]
    expect(statusTextForSteps(steps, 'private')).toBe('First line second third')
    expect(statusTextForSteps(steps, 'shared')).toBe('Using Git Hub')
  })

  it('cuts both texts to 50 characters and keeps one of exactly 50 whole', () => {
    const long = [running({ intentSummary: 'a'.repeat(51), displayName: 'b'.repeat(45) })]
    expect(statusTextForSteps(long, 'private')).toBe('a'.repeat(50))
    expect(statusTextForSteps(long, 'shared')).toBe(`Using ${'b'.repeat(44)}`)
    const exact = [running({ intentSummary: 'a'.repeat(50) })]
    expect(statusTextForSteps(exact, 'private')).toBe('a'.repeat(50))
  })

  it('does not cut a surrogate pair in two', () => {
    const across = [running({ intentSummary: `${'a'.repeat(49)}😀 tail` })]
    expect(statusTextForSteps(across, 'private')).toBe('a'.repeat(49))
    const before = [running({ intentSummary: `${'a'.repeat(48)}😀 tail` })]
    expect(statusTextForSteps(before, 'private')).toBe(`${'a'.repeat(48)}😀`)
  })

  it('takes the newest running step, and gives no text when none runs', () => {
    const steps = [
      running({ toolCallId: 'a', displayName: 'First' }),
      running({ toolCallId: 'b', displayName: 'Second' }),
      running({ toolCallId: 'c', displayName: 'Third', state: 'completed' }),
    ]
    expect(statusTextForSteps(steps, 'shared')).toBe('Using Second')
    expect(statusTextForSteps(steps.slice(2), 'shared')).toBeNull()
    expect(statusTextForSteps([], 'private')).toBeNull()
  })

  it.each(['private', 'shared'] as const)('never reads the tool input preview (%s)', mode => {
    let reads = 0
    // The Host sends the preview beside the fields the reader keeps.
    const withPreview = Object.defineProperty(running({ intentSummary: '' }), 'inputPreview', {
      enumerable: true,
      get: () => {
        reads += 1
        return 'password=fixture'
      },
    })
    expect(statusTextForSteps([withPreview], mode)).toBe('Using GitHub')
    expect(reads).toBe(0)
  })
})
