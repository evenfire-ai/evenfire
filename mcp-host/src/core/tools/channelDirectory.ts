import { logger } from '../../logger'
import type { ProviderIdentity } from '../../server/types'
import {
  ChannelDirectoryAnswerError,
  type ChannelDirectoryList,
  requestChannelDirectory,
} from '../../workflow/channelDirectoryClient'
import type { Tool } from '../interfaces'
import type { ToolOutput, ValidationResult } from '../types'
import { requiredArgumentsValidator } from './requiredArguments'
import { WorkflowBrokerRequestError } from './workflowBrokerClient'

export const CHANNEL_DIRECTORY_TOOL_NAME = 'clerum__channel_directory'

/** What the Host knows about the turn; the model supplies none of it. */
export interface ChannelDirectoryTurn {
  /** The sender and the channel of the message this turn answers. */
  providerIdentity: ProviderIdentity
  /** The person the turn was admitted for. */
  admittedUserId: string
  /**
   * Records that this turn looked up the directory. Called before each request
   * goes out, so that a lookup that times out or is cancelled counts too.
   */
  onLookup: () => void
}

const SEARCH_MAX_LENGTH = 100

const NO_ACCESS_TEXT =
  'The person you are talking to has no access to this channel now, so the list is not available to them.'
const NOT_AVAILABLE_TEXT =
  'The channel directory is not available on this installation yet. This says nothing about who has access.'
// The limit counts everyone who has the agent, before the channel's access rule.
const TOO_LARGE_TEXT =
  'The directory of people who have this agent is too large to list. This says nothing about how many people can use this channel, or who they are.'
const TRY_LATER_TEXT = 'The channel directory could not answer now. Try again later.'

const NOT_DONE_TEXT =
  'The channel directory lookup could not be done. This says nothing about who has access.'
const INVALID_QUERY_TEXT = `${NOT_DONE_TEXT} Start again without the cursor.`

interface LookupFailure {
  outcome: 'no_access' | 'not_available' | 'too_large' | 'try_later' | 'not_done'
  text: string
  status?: number
  code?: string | null
}

/**
 * The failures a person can be told about. Anything else (a missing gateway
 * setting) returns null and is thrown.
 */
function lookupFailure(error: unknown): LookupFailure | null {
  if (error instanceof WorkflowBrokerRequestError) {
    const { status, code } = error
    if (status === 403 && code === 'communication_channel_access_denied') {
      return { outcome: 'no_access', text: NO_ACCESS_TEXT, status, code }
    }
    // A gateway without the route answers 403 with no code, and a control-api
    // without it answers 404: neither is a decision about access.
    if (status === 404 || (status === 403 && code === null)) {
      return { outcome: 'not_available', text: NOT_AVAILABLE_TEXT, status, code }
    }
    if (status === 503 && code === 'directory_too_large') {
      return { outcome: 'too_large', text: TOO_LARGE_TEXT, status, code }
    }
    if (status === 429 || status >= 500) {
      return { outcome: 'try_later', text: TRY_LATER_TEXT, status, code }
    }
    const text = code === 'invalid_directory_query' ? INVALID_QUERY_TEXT : NOT_DONE_TEXT
    return { outcome: 'not_done', text, status, code }
  }
  if (error instanceof ChannelDirectoryAnswerError) {
    return { outcome: 'try_later', text: TRY_LATER_TEXT, code: 'unexpected_directory_body' }
  }
  // fetch rejects with TimeoutError at the deadline and TypeError when the
  // connection fails.
  if (error instanceof Error && (error.name === 'TimeoutError' || error instanceof TypeError)) {
    return { outcome: 'try_later', text: TRY_LATER_TEXT, code: error.name }
  }
  return null
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

/**
 * Lists the people or the teams that can use the agent in the channel of this
 * turn. The channel, the sender and the admitted person come from the Host.
 */
export class ChannelDirectoryTool implements Tool {
  constructor(private readonly turn: ChannelDirectoryTurn) {}

  name(): string {
    return CHANNEL_DIRECTORY_TOOL_NAME
  }

  description(): string {
    return (
      'List the people or the teams that can use you in this channel. ' +
      'Use it only when someone asks who can use this channel. ' +
      'Set include_email only when someone asks for an email. ' +
      'When someone does not appear, say that you have no information about them in this channel; ' +
      'do not say whether that person exists. ' +
      'A null name is a person or a team without a name to show. ' +
      'Do not save the answer to shared memory. ' +
      "When the person wants it kept, use memory_write with target 'memory_private'."
    )
  }

  parametersSchema() {
    return {
      type: 'object',
      properties: {
        list: { type: 'string', enum: ['people', 'teams'], description: 'What to list.' },
        search: {
          type: 'string',
          maxLength: SEARCH_MAX_LENGTH,
          description: 'Part of a name. Only names are compared.',
        },
        include_email: {
          type: 'boolean',
          default: false,
          description: 'Also return the email of each person. Only when someone asks for an email.',
        },
        cursor: {
          type: 'string',
          description:
            'nextCursor of the previous page, with the same list, search and include_email.',
        },
      },
      required: ['list'],
    }
  }

  requiresSanitization(): boolean {
    return true
  }

  requiresApproval(): boolean {
    return false
  }

  /** A page is bounded by the route, and the answer must not be copied to disk. */
  spilloverExempt(): boolean {
    return true
  }

  private readonly checkParams = requiredArgumentsValidator(this.parametersSchema())
  validateParams(params: Record<string, unknown>): ValidationResult {
    const required = this.checkParams(params)
    if (!required.is_valid) return required
    const errors: string[] = []
    if (params.list !== 'people' && params.list !== 'teams') {
      errors.push("list must be 'people' or 'teams'")
    }
    // An optional field of another type would be dropped and change the answer.
    for (const key of ['search', 'cursor']) {
      const value = params[key]
      if (value !== undefined && value !== null && typeof value !== 'string') {
        errors.push(`${key} must be string`)
      }
    }
    if (typeof params.search === 'string' && params.search.length > SEARCH_MAX_LENGTH) {
      errors.push(`search must NOT have more than ${SEARCH_MAX_LENGTH} characters`)
    }
    const email = params.include_email
    if (email !== undefined && email !== null && typeof email !== 'boolean') {
      errors.push('include_email must be boolean')
    }
    return { is_valid: errors.length === 0, errors }
  }

  async execute(params: Record<string, unknown>): Promise<ToolOutput> {
    const startTime = Date.now()
    const list = params.list as ChannelDirectoryList
    const search = optionalText(params.search)
    const cursor = optionalText(params.cursor)
    // Never the search text or the answer: both can name a person.
    const log = (fields: Record<string, unknown>) =>
      logger.info(
        { event: 'channel_directory_lookup', list, durationMs: Date.now() - startTime, ...fields },
        'Channel directory lookup finished'
      )
    this.turn.onLookup()
    try {
      const page = await requestChannelDirectory({
        providerIdentity: this.turn.providerIdentity,
        admittedUserId: this.turn.admittedUserId,
        list,
        ...(search !== undefined ? { search } : {}),
        includeEmail: params.include_email === true,
        ...(cursor !== undefined ? { cursor } : {}),
      })
      log({ outcome: 'listed' })
      return {
        content: JSON.stringify(page),
        duration_ms: Date.now() - startTime,
        is_error: false,
      }
    } catch (error) {
      const failure = lookupFailure(error)
      if (!failure) throw error
      const { text, ...fields } = failure
      log(fields)
      return { content: text, duration_ms: Date.now() - startTime, is_error: true }
    }
  }
}
