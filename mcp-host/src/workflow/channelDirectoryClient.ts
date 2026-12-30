import { WorkflowBrokerClient } from '../core/tools/workflowBrokerClient'
import { type EnvGetter, asRecord, defaultEnv } from '../core/tools/workflowShared'
import { createWorkflowControlTokenProvider } from '../core/tools/workflowTokenProvider'
import type { ProviderIdentity } from '../server/types'

export const CHANNEL_DIRECTORY_CONTROL_PATH = '/api/v1/workflow-approval-mediums/channel-directory'

export type ChannelDirectoryList = 'people' | 'teams'

export interface ChannelDirectoryRequest {
  providerIdentity: ProviderIdentity
  admittedUserId: string
  list: ChannelDirectoryList
  search?: string
  includeEmail?: boolean
  cursor?: string
}

export interface ChannelDirectoryPerson {
  name: string | null
  teams: (string | null)[]
  moreTeams: boolean
  email?: string
}

export type ChannelDirectoryPage =
  | { list: 'people'; people: ChannelDirectoryPerson[]; nextCursor?: string }
  | { list: 'teams'; teams: { name: string | null }[]; nextCursor?: string }

/**
 * A 200 whose body is not a directory page. The message is fixed: a parser's
 * own message can quote the body, which holds people's names.
 */
export class ChannelDirectoryAnswerError extends Error {
  constructor() {
    super('The channel directory answered with an unexpected body')
    this.name = 'ChannelDirectoryAnswerError'
  }
}

function nameOf(value: unknown): string | null {
  if (value === null || typeof value === 'string') return value
  throw new ChannelDirectoryAnswerError()
}

function listOf(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new ChannelDirectoryAnswerError()
  return value
}

function personOf(value: unknown): ChannelDirectoryPerson {
  const person = asRecord(value)
  if (!person || typeof person.moreTeams !== 'boolean') throw new ChannelDirectoryAnswerError()
  if (person.email !== undefined && typeof person.email !== 'string') {
    throw new ChannelDirectoryAnswerError()
  }
  return {
    name: nameOf(person.name),
    teams: listOf(person.teams).map(nameOf),
    moreTeams: person.moreTeams,
    ...(person.email !== undefined ? { email: person.email } : {}),
  }
}

/** Reads the known fields of a page; any other shape throws. */
export function decodeChannelDirectoryPage(
  body: unknown,
  list: ChannelDirectoryList
): ChannelDirectoryPage {
  const page = asRecord(body)
  if (!page || page.list !== list) throw new ChannelDirectoryAnswerError()
  if (page.nextCursor !== undefined && typeof page.nextCursor !== 'string') {
    throw new ChannelDirectoryAnswerError()
  }
  const next = page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}
  if (list === 'people') return { list, people: listOf(page.people).map(personOf), ...next }
  return {
    list,
    teams: listOf(page.teams).map(value => {
      const team = asRecord(value)
      if (!team) throw new ChannelDirectoryAnswerError()
      return { name: nameOf(team.name) }
    }),
    ...next,
  }
}

/** Asks control-api, with the Host's control client, who can use the agent in a channel. */
export async function requestChannelDirectory(
  request: ChannelDirectoryRequest,
  getEnv: EnvGetter = defaultEnv
): Promise<ChannelDirectoryPage> {
  const client = new WorkflowBrokerClient(getEnv, createWorkflowControlTokenProvider(getEnv))
  let body: unknown
  try {
    body = await client.request(CHANNEL_DIRECTORY_CONTROL_PATH, {
      method: 'POST',
      body: JSON.stringify(request),
    })
  } catch (error) {
    // The 200 body was not JSON; the parser's message can quote it.
    if (error instanceof SyntaxError) throw new ChannelDirectoryAnswerError()
    throw error
  }
  return decodeChannelDirectoryPage(body, request.list)
}
