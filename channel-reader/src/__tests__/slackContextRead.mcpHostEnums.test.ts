import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SLACK_NOTICE_KINDS } from '../slackContextRead'

// mcp-host refuses the whole message when a context entry names an author or a
// notice kind outside its closed sets (AUTHORS and NOTICE_KINDS in
// mcp-host/src/server/channelContextValidation.ts). Every value channel-reader
// can send must therefore be in them; mcp-host may know more, because a release
// that adds one deploys mcp-host first (the comment on SLACK_NOTICE_KINDS).

const VALIDATION = resolve(__dirname, '../../../mcp-host/src/server/channelContextValidation.ts')
const READER = resolve(__dirname, '../slackContextRead.ts')

/** The quoted strings of the one block of `source` that starts at `start` and ends at `end`. */
function quotedIn(source: string, start: string, end: string, where: string): string[] {
  const from = source.indexOf(start)
  if (from < 0 || source.indexOf(start, from + 1) >= 0) {
    throw new Error(`${where}: expected exactly one "${start}"`)
  }
  const to = source.indexOf(end, from + start.length)
  if (to < 0) throw new Error(`${where}: no "${end}" after "${start}"`)
  const values = [...source.slice(from + start.length, to).matchAll(/'([a-z_]+)'/g)].map(m => m[1]!)
  if (values.length === 0) throw new Error(`${where}: no values in "${start}"`)
  return values
}

describe('channel-reader sends only authors and notice kinds mcp-host accepts', () => {
  const validation = readFileSync(VALIDATION, 'utf8')
  const mcpHostAuthors = quotedIn(validation, 'const AUTHORS:', '])', 'mcp-host AUTHORS')
  const mcpHostNoticeKinds = quotedIn(
    validation,
    'const NOTICE_KINDS:',
    '])',
    'mcp-host NOTICE_KINDS'
  )
  const readerAuthors = quotedIn(
    readFileSync(READER, 'utf8'),
    'export type SlackContextAuthor =',
    '\n\n',
    'channel-reader SlackContextAuthor'
  )

  it('every SlackContextAuthor is in mcp-host AUTHORS', () => {
    expect(readerAuthors).toContain('workspace_member')
    expect(readerAuthors.filter(author => !mcpHostAuthors.includes(author))).toEqual([])
  })

  it('every SLACK_NOTICE_KINDS value is in mcp-host NOTICE_KINDS', () => {
    expect(SLACK_NOTICE_KINDS.length).toBeGreaterThan(0)
    expect(SLACK_NOTICE_KINDS.filter(kind => !mcpHostNoticeKinds.includes(kind))).toEqual([])
  })
})
