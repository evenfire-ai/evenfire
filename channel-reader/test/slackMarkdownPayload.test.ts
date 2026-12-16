import { describe, expect, it, vi } from 'vitest'
import { SlackAdapter } from '../src/channels/slack'
import { planSlackReply } from '../src/channels/slackText'
import type { SlackBlock } from '../src/types'

// Importing SlackAdapter pulls in ../src/config, which throws at module-load
// time when CLERUM_HOST_REF is unset. vi.hoisted runs before that import.
vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const CHANNEL = 'C0BQ94Y3MS4'
const THREAD = '1710000000.000001'
const MESSAGE = '1710000000.000002'

const ANSWER = [
  '# Report',
  '',
  '- first',
  '- second',
  '',
  '| a | b |',
  '|---|---|',
  '| 1 | 2 |',
  '',
  '[docs](https://docs.example.com/guide)',
].join('\n')

const BUTTONS: SlackBlock[] = [
  { type: 'section', text: { type: 'mrkdwn', text: 'Tool `shell_exec` requires approval.' } },
]

function connectedAdapter() {
  const postMessage = vi.fn(async (_args: unknown) => ({ ok: true, ts: MESSAGE }))
  const update = vi.fn(async (_args: unknown) => ({ ok: true }))
  const adapter = new SlackAdapter()
  // @ts-expect-error test seam: inject a minimal WebClient
  adapter.client = { chat: { postMessage, update } }
  return { adapter, postMessage, update }
}

/** The one message a short answer is planned as. */
function onlyMessage(answer: string): { markdown: string; text: string } {
  const pieces = planSlackReply(answer)
  const piece = pieces[0]
  if (pieces.length !== 1 || piece?.kind !== 'message') throw new Error('expected one message')
  return piece
}

describe('Slack Markdown payload', () => {
  it('posts headings, lists, tables and normalized links as one Markdown block beside the plain text', async () => {
    const { adapter, postMessage } = connectedAdapter()
    const piece = onlyMessage(ANSWER)
    const normalized = ANSWER.replace(
      '[docs](https://docs.example.com/guide)',
      'docs (https://docs.example.com/guide)'
    )

    const ts = await adapter.sendMessage(CHANNEL, piece.text, THREAD, undefined, {
      slackMarkdown: piece.markdown,
      runId: 'task-1',
    })

    expect(ts).toBe(MESSAGE)
    expect(postMessage.mock.calls).toEqual([
      [
        {
          channel: CHANNEL,
          text: normalized,
          thread_ts: THREAD,
          blocks: [{ type: 'markdown', text: normalized }],
        },
      ],
    ])
  })

  it('posts a text without the option as plain text with no blocks', async () => {
    const { adapter, postMessage } = connectedAdapter()

    await adapter.sendMessage(CHANNEL, 'Request cancelled.', THREAD)

    expect(postMessage.mock.calls).toEqual([
      [{ channel: CHANNEL, text: 'Request cancelled.', thread_ts: THREAD }],
    ])
  })

  it('replaces the blocks of an edited message with the Markdown block', async () => {
    const { adapter, update } = connectedAdapter()

    await adapter.editMessage(CHANNEL, MESSAGE, 'Report, plain', { slackMarkdown: ANSWER })

    expect(update.mock.calls).toEqual([
      [
        {
          channel: CHANNEL,
          ts: MESSAGE,
          text: 'Report, plain',
          blocks: [{ type: 'markdown', text: ANSWER }],
        },
      ],
    ])
  })

  it('clears the blocks of an edited message unless the edit brings its own', async () => {
    const { adapter, update } = connectedAdapter()

    await adapter.editMessage(CHANNEL, MESSAGE, 'Still processing')
    await adapter.editMessage(CHANNEL, MESSAGE, 'Approve?', { slackBlocks: BUTTONS })

    expect(update.mock.calls.map(call => call[0])).toEqual([
      { channel: CHANNEL, ts: MESSAGE, text: 'Still processing', blocks: [] },
      { channel: CHANNEL, ts: MESSAGE, text: 'Approve?', blocks: BUTTONS },
    ])
  })

  it('sends signs as written and mentions inert in the block, and escapes the plain text', async () => {
    const { adapter, postMessage, update } = connectedAdapter()
    const piece = onlyMessage(
      'ping <!channel> <@U123> <https://docs.example.com|docs> `a < b && c > d`'
    )
    const markdown = 'ping <⁠!channel> <⁠@U123> docs (https://docs.example.com) `a < b && c > d`'
    const escaped =
      'ping &lt;!channel&gt; &lt;@U123&gt; docs (https://docs.example.com) ' +
      '`a &lt; b &amp;&amp; c &gt; d`'

    await adapter.sendMessage(CHANNEL, piece.text, THREAD, undefined, {
      slackMarkdown: piece.markdown,
    })
    await adapter.editMessage(CHANNEL, MESSAGE, piece.text, { slackMarkdown: piece.markdown })

    const sent = { text: escaped, blocks: [{ type: 'markdown', text: markdown }] }
    expect(postMessage.mock.calls).toEqual([[{ channel: CHANNEL, thread_ts: THREAD, ...sent }]])
    expect(update.mock.calls).toEqual([[{ channel: CHANNEL, ts: MESSAGE, ...sent }]])
  })
})
