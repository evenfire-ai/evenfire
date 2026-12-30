/**
 * What the agent is told about itself: its name, the state of its identity
 * files, what the administrator wrote about its context and the connectors
 * configured for it. Both prompt paths show the text built here.
 */
import { quotePromptValue } from '@clerum/gfs-interaction-policy'
import type { ConfiguredConnector } from '../../mcp/manager'
import type { IdentityFileState, IdentityFilesRead } from '../../workspace/service'

/** Limits, in code points, of a description once it is quoted. */
export const CONNECTOR_DESCRIPTION_LIMIT = 300
export const CONTEXT_DESCRIPTION_LIMIT = 1_000

/**
 * The description Control UI writes when a Host is created. It holds an
 * internal identifier and says nothing about the agent.
 */
const GENERATED_CONTEXT_DESCRIPTION = /^(Connector context|Context) for agent \S+$/

const IDENTITY_FILE_NAMES: ReadonlyArray<[keyof IdentityFilesRead, string]> = [
  ['identity', 'IDENTITY.md'],
  ['soul', 'SOUL.md'],
  ['agents', 'AGENTS.md'],
  ['user', 'USER.md'],
]

const IDENTITY_NOT_FILLED_TEXT =
  'Your identity is not filled in yet. If someone asks who you are or what you do, answer with your name and what you can help with, based on your other identity files, what the administrator wrote about your context, your connectors and your tools. ' +
  "Then say in one sentence that an administrator can complete your identity in Control UI, in the agent's Identity section. " +
  'Do not invent a purpose, and do not bring this up otherwise.'

const PERSONAL_CONNECTORS_TEXT =
  'The connectors marked "personal account" run with each person\'s own account. They are not available in this chat; people can use them from Evenfire Desktop.'

const GUIDE_TEXT =
  'When you explain how you can help, use everyday words and talk about what people can get done, based on your identity, your connectors and your tools. ' +
  'Explain your identity files in your own words. Never show internal codes.'

const ADMINISTRATOR_TEXT =
  'Limits, policies and connector settings are not visible to you, and you cannot change them. For those, refer people to the administrator.'

export interface AgentFactsInput {
  /** The name of the Host, or undefined while there is no Host. */
  agentName: string | undefined
  /** What the administrator wrote about the context of this agent. */
  contextDescription: string | undefined
  connectors: readonly ConfiguredConnector[]
  /** True on a turn from Slack, Teams or Telegram. */
  externalChannel: boolean
}

/** The rendered parts that can change between two turns; empty when there is nothing to show. */
export interface AgentFactParts {
  name: string
  description: string
  connectors: string
}

/** Quotes the longest beginning of `text`, by code points, whose quoted form fits `limit`. */
export function quoteWithin(text: string, limit: number): string {
  let length = 2 // the quotes
  let kept = ''
  for (const char of text) {
    // Quoting escapes each code point on its own, so the lengths add up.
    length += [...quotePromptValue(char)].length - 2
    if (length > limit) break
    kept += char
  }
  return quotePromptValue(kept)
}

function renderConnectors(
  connectors: readonly ConfiguredConnector[],
  externalChannel: boolean
): string {
  if (connectors.length === 0) return ''
  const lines = connectors.map(({ name, description, personal }) => {
    const about = description?.trim()
      ? `: ${quoteWithin(description, CONNECTOR_DESCRIPTION_LIMIT)}`
      : ''
    return `- ${quotePromptValue(name)}${about}${personal ? ' (personal account)' : ''}`
  })
  const section =
    'These connectors are configured for you. Their names are internal identifiers: explain each connector by what it does.\n' +
    lines.join('\n')
  return externalChannel && connectors.some(connector => connector.personal)
    ? `${section}\n\n${PERSONAL_CONNECTORS_TEXT}`
    : section
}

export function renderAgentFactParts(input: AgentFactsInput): AgentFactParts {
  const agentName = input.agentName ?? ''
  const description = input.contextDescription ?? ''
  const showDescription =
    description.trim().length > 0 && !GENERATED_CONTEXT_DESCRIPTION.test(description)
  return {
    name: agentName.trim() ? `Your name is ${quotePromptValue(agentName)}.` : '',
    description: showDescription
      ? `What the administrator wrote about this agent's context: ${quoteWithin(description, CONTEXT_DESCRIPTION_LIMIT)}`
      : '',
    connectors: renderConnectors(input.connectors, input.externalChannel),
  }
}

function renderIdentityFileStates(files: IdentityFilesRead): string[] {
  const inState = (...states: IdentityFileState[]) =>
    IDENTITY_FILE_NAMES.filter(([key]) => states.includes(files[key].state)).map(([, name]) => name)
  const blank = inState('empty', 'missing')
  const otherBlank = blank.filter(name => name !== 'IDENTITY.md')
  const unreadable = inState('unreadable')
  const texts: string[] = []
  if (blank.includes('IDENTITY.md')) texts.push(IDENTITY_NOT_FILLED_TEXT)
  if (otherBlank.length > 0) {
    texts.push(
      `These identity files have no content: ${otherBlank.join(', ')}. Do not invent their content.`
    )
  }
  if (unreadable.length > 0) {
    texts.push(
      `These identity files cannot be read now: ${unreadable.join(', ')}. Do not say they are empty.`
    )
  }
  return texts
}

/**
 * The text for the prompt. `identityFiles` is the read that the same prompt
 * shows; undefined when the turn has no workspace, and then nothing is said
 * about files.
 */
export function renderAgentFacts(
  parts: AgentFactParts,
  identityFiles: IdentityFilesRead | undefined
): string {
  return [
    '## About You',
    parts.name,
    ...(identityFiles ? renderIdentityFileStates(identityFiles) : []),
    parts.description,
    parts.connectors,
    GUIDE_TEXT,
    ADMINISTRATOR_TEXT,
  ]
    .filter(text => text.length > 0)
    .join('\n\n')
}
