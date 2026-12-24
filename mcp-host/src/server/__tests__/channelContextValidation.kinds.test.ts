import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { renderChannelContextBlock } from '../../agent/channelContext'
import {
  CHANNEL_CONTEXT_MAX_QUOTED,
  CHANNEL_MENTIONS_MAX,
  CHANNEL_NAME_MAX_CODE_POINTS,
  isChannelContextNoticeKind,
  validateChannelContext,
} from '../channelContextValidation'
import { slackChannelContext } from './fixtures/channelContextBody'

// The producer's lists come from channel-reader's source, and mcp-host's closed sets from
// channelContextValidation.ts, so a kind added to one side only fails here. Neither list is
// derived from the set under test, which would shrink with it. Paths are values, not
// imports, so this package's type check does not pull in another package's sources.
const CHANNEL_READER_CONTEXT_READ = resolve(
  __dirname,
  '../../../../channel-reader/src/slackContextRead.ts'
)
const CHANNEL_READER_NAMES = resolve(__dirname, '../../../../channel-reader/src/slackNames.ts')
const CHANNEL_READER_TEAMS_TYPES = resolve(
  __dirname,
  '../../../../channel-reader/src/teamsContextTypes.ts'
)
const CONTROL_API_SENDERS_ROUTE = resolve(
  __dirname,
  '../../../../control-api/src/routes/mcp-host/user-approval-requests.routes.ts'
)
const MCP_HOST_VALIDATION = resolve(__dirname, '../channelContextValidation.ts')

/** The text between `start` and the first `end` after it; throws when either is missing. */
function sourceSection(path: string, start: string, end: string): string {
  const source = readFileSync(path, 'utf8')
  const from = source.indexOf(start)
  if (from < 0) throw new Error(`${start} not found in ${path}`)
  const to = source.indexOf(end, from + start.length)
  if (to < 0) throw new Error(`end of ${start} not found in ${path}`)
  return source.slice(from + start.length, to)
}

/** The single-quoted string literals of a section, in order; throws when there are none. */
function quotedLiterals(section: string, label: string): string[] {
  const values = [...section.matchAll(/'([^'\n]+)'/g)].map(match => match[1])
  if (values.length === 0) throw new Error(`no literals found for ${label}`)
  return values
}

// channel-reader SLACK_NOTICE_KINDS labels these kinds from the markers their producers post:
//   approval_requested      channel-reader slackNoticeSections('approval_requested', …) in
//                           workflowApprovalNotificationFormatter.ts, and control-api
//                           SLACK_NOTICE_MARKER_APPROVAL_REQUESTED
//                           (services/workflowApprovalNotificationDeliveryWorker.ts)
//   workflow_event          control-api SLACK_NOTICE_MARKER_WORKFLOW_EVENT
//                           (services/workflowApprovalNotificationDeliveryWorker.ts)
//   approval_decision       control-api SLACK_NOTICE_MARKER_APPROVAL_DECISION
//                           (routes/internal/workflowApprovalReader.ts)
//   sender_notice           control-api SLACK_NOTICE_MARKER_SENDER_NOTICE
//                           (routes/internal/workflowApprovalReader.ts)
//   workflow_run_completed  channel-reader slackNoticeSections('workflow_run_completed', …)
//                           in workflowApprovalNotificationFormatter.ts
//   plugin_notification     channel-reader slackNoticeSections('plugin_notification', …)
//                           in workflowApprovalNotificationFormatter.ts
const READER_NOTICE_KINDS = quotedLiterals(
  sourceSection(CHANNEL_READER_CONTEXT_READ, 'export const SLACK_NOTICE_KINDS = [', ']'),
  'channel-reader SLACK_NOTICE_KINDS'
)
const READER_AUTHORS = quotedLiterals(
  sourceSection(CHANNEL_READER_CONTEXT_READ, 'export type SlackContextAuthor =', '\n\n'),
  'channel-reader SlackContextAuthor'
)
// SlackMentionKind is SlackUserKind and more kinds, so both types are read.
const READER_MENTION_KINDS = ['SlackUserKind', 'SlackMentionKind'].flatMap(name =>
  quotedLiterals(
    sourceSection(CHANNEL_READER_NAMES, `export type ${name} =`, '\n\n'),
    `channel-reader ${name}`
  )
)
const READER_TEAMS_AUTHORS = quotedLiterals(
  sourceSection(CHANNEL_READER_TEAMS_TYPES, 'export type TeamsContextAuthor =', '\n\n'),
  'channel-reader TeamsContextAuthor'
)
const READER_TEAMS_MENTION_KINDS = quotedLiterals(
  sourceSection(CHANNEL_READER_TEAMS_TYPES, 'export type TeamsMentionKind =', '\n\n'),
  'channel-reader TeamsMentionKind'
)
const HOST_NOTICE_KINDS = quotedLiterals(
  sourceSection(MCP_HOST_VALIDATION, 'const NOTICE_KINDS: ReadonlySet', '])'),
  'mcp-host NOTICE_KINDS'
)
const HOST_AUTHORS = quotedLiterals(
  sourceSection(MCP_HOST_VALIDATION, 'const AUTHORS: ReadonlySet', '])'),
  'mcp-host AUTHORS'
)
const HOST_TEAMS_AUTHORS = quotedLiterals(
  sourceSection(MCP_HOST_VALIDATION, 'const TEAMS_AUTHORS: ReadonlySet', '])'),
  'mcp-host TEAMS_AUTHORS'
)
const HOST_MENTION_KINDS = quotedLiterals(
  sourceSection(MCP_HOST_VALIDATION, 'const MENTION_KINDS: ReadonlySet', '])'),
  'mcp-host MENTION_KINDS'
)

// Every character of CHANNEL_CONTEXT_LINE_BREAK that JSON does not escape.
const UNESCAPED_LINE_BREAKS = [
  ['U+0085', '\u0085'],
  ['U+2028', '\u2028'],
  ['U+2029', '\u2029'],
] as const

/** The recorded producer body with fields of message 1 (its evenfire_notice line) changed. */
function withNoticeFields(fields: Record<string, unknown>): Record<string, unknown> {
  const context = slackChannelContext()
  const messages: Record<string, unknown>[] = context.messages.map(entry => ({ ...entry }))
  expect(messages[1].author).toBe('evenfire_notice')
  Object.assign(messages[1], fields)
  return { ...context, messages }
}

describe("mcp-host's closed sets match channel-reader's kinds", () => {
  it('reads the same notice kinds as channel-reader exports at runtime', async () => {
    const module = pathToFileURL(CHANNEL_READER_CONTEXT_READ).href
    const { SLACK_NOTICE_KINDS } = await import(/* @vite-ignore */ module)
    expect(READER_NOTICE_KINDS).toEqual([...SLACK_NOTICE_KINDS])
  })

  it('NOTICE_KINDS holds exactly the notice kinds channel-reader emits', () => {
    expect([...HOST_NOTICE_KINDS].sort()).toEqual([...READER_NOTICE_KINDS].sort())
  })

  it('AUTHORS holds exactly the author kinds channel-reader emits', () => {
    expect([...HOST_AUTHORS].sort()).toEqual([...READER_AUTHORS].sort())
  })

  it('MENTION_KINDS holds exactly the mention kinds channel-reader emits', () => {
    expect([...HOST_MENTION_KINDS].sort()).toEqual([...READER_MENTION_KINDS].sort())
  })

  it('accepts as many mentions and as long a name as channel-reader sends at most', async () => {
    const module = pathToFileURL(CHANNEL_READER_NAMES).href
    const names = await import(/* @vite-ignore */ module)
    expect(names.SLACK_MENTIONS_MAX).toBeGreaterThan(0)
    expect(names.SLACK_NAME_MAX_CODE_POINTS).toBeGreaterThan(0)
    expect(CHANNEL_MENTIONS_MAX).toBe(names.SLACK_MENTIONS_MAX)
    expect(CHANNEL_NAME_MAX_CODE_POINTS).toBe(names.SLACK_NAME_MAX_CODE_POINTS)
  })

  it('TEAMS_AUTHORS and MENTION_KINDS hold exactly the kinds of a Teams context', () => {
    expect([...HOST_TEAMS_AUTHORS].sort()).toEqual([...READER_TEAMS_AUTHORS].sort())
    expect([...HOST_MENTION_KINDS].sort()).toEqual([...READER_TEAMS_MENTION_KINDS].sort())
  })

  it('accepts as many quotes, and control-api as many senders, as a Teams read sends at most', async () => {
    const module = pathToFileURL(CHANNEL_READER_TEAMS_TYPES).href
    const teams = await import(/* @vite-ignore */ module)
    expect(teams.TEAMS_CONTEXT_MAX_QUOTED).toBeGreaterThan(0)
    expect(CHANNEL_CONTEXT_MAX_QUOTED).toBe(teams.TEAMS_CONTEXT_MAX_QUOTED)
    const senders = sourceSection(
      CONTROL_API_SENDERS_ROUTE,
      'const TEAMS_CONTEXT_SENDER_IDS_MAX = ',
      '\n'
    )
    expect(Number(senders)).toBe(teams.TEAMS_CONTEXT_MAX_SENDER_IDS)
  })

  it.each(READER_AUTHORS)('accepts the author kind %s', author => {
    const fields: Record<string, unknown> = { author }
    if (author !== 'evenfire_notice') fields.noticeKind = undefined
    expect(validateChannelContext(withNoticeFields(fields))).toMatchObject({ ok: true })
  })
})

describe('validateChannelContext: notice kinds', () => {
  it.each(READER_NOTICE_KINDS)('accepts and renders the notice kind %s', kind => {
    expect(isChannelContextNoticeKind(kind)).toBe(true)

    const validation = validateChannelContext(
      withNoticeFields({ author: 'evenfire_notice', noticeKind: kind })
    )
    expect(validation.ok).toBe(true)
    if (!validation.ok) return
    const block = renderChannelContextBlock(validation.value, 1_000_000, [])
    expect(block).toContain(`evenfire_notice (${kind}) `)
  })

  it('refuses an unknown notice kind', () => {
    expect(isChannelContextNoticeKind('approve_now')).toBe(false)
    expect(
      validateChannelContext(
        withNoticeFields({ author: 'evenfire_notice', noticeKind: 'approve_now' })
      )
    ).toEqual({ ok: false, reason: 'channelContext message noticeKind is not a known notice kind' })
  })
})

describe('validateChannelContext: line breaks in ts and authorId', () => {
  // Without these characters in CHANNEL_CONTEXT_LINE_BREAK the Slack id check right after
  // refuses the same value, so here only the reason would change. That the renderer refuses
  // them is pinned in agent/__tests__/channelContext.escapes.test.ts.
  const rows = UNESCAPED_LINE_BREAKS.flatMap(([label, ch]) => [
    ['ts', label, `1765000005${ch}000200`] as const,
    ['authorId', label, `U0THIS${ch}BOT01`] as const,
  ])

  it.each(rows)('refuses a %s holding %s as a line break', (field, _label, value) => {
    expect(validateChannelContext(withNoticeFields({ [field]: value }))).toEqual({
      ok: false,
      reason: 'channelContext message ts and authorId must not contain line breaks',
    })
  })
})
