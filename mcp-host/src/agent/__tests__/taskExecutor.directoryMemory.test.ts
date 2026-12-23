/**
 * Shared memory around a channel directory lookup, through the real loop with a
 * scripted model and the memory files on disk: closed from the moment a request
 * goes out, closed for the turns that read the marked turn back, open otherwise.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { config as appConfig } from '../../config'
import { ConversationManager } from '../../core/conversation/conversation'
import { SHARED_MEMORY_CLOSED_TEXT } from '../../core/tools/memory'
import {
  type Respond,
  SENDER_ID,
  type TurnRun,
  channelTask,
  requestText,
  runTurn,
  slackMessage,
} from './channelTurnHarness'
import {
  DIRECTORY_TOOL,
  type DirectoryAnswer,
  calls,
  lookUp,
  remember,
  script,
  timedOut,
  toolResults,
  unavailable,
  useDirectoryHost,
} from './directoryTurnHarness'

const DONE = { content: 'done' }
const OTHER_SENDER = 'U0OTHER'

const host = useDirectoryHost()

let manager: ConversationManager
let turns = 0
beforeEach(() => {
  manager = new ConversationManager()
})

/** One turn of a person in the conversation of the test. */
function turn(
  respond: Respond,
  options: { sender?: string; content?: string; contextWindowTokens?: number } = {}
): Promise<TurnRun> {
  const sender = options.sender ?? SENDER_ID
  turns += 1
  const message = slackMessage({
    sender,
    content: options.content ?? 'hello',
    messageId: `17650000${turns}.000400`,
    providerIdentity: { ...slackMessage().providerIdentity!, providerUserId: sender },
  })
  return runTurn(channelTask(message, `directory-turn-${turns}`), respond, {
    ...host.deps(sender),
    conversationManager: manager,
    ...(options.contextWindowTokens ? { contextWindowTokens: options.contextWindowTokens } : {}),
  })
}

/** The tool calls stored on each turn of the conversation, by name. */
function storedCalls(run: TurnRun): string[][] {
  return run.executor['conversation']!.turns.map(entry => entry.tool_calls.map(call => call.name))
}

describe('inside one turn', () => {
  it('writes shared memory when nothing looked the directory up', async () => {
    const run = await turn(script(calls(remember('a shared fact', 'memory')), DONE))
    expect(host.shared('MEMORY.md')).toContain('a shared fact')
    expect(toolResults(run.requests)).toEqual([expect.stringContaining('Written to MEMORY.md')])
    expect(storedCalls(run)).toEqual([[]])
  })

  it('writes shared memory when the write comes before the lookup', async () => {
    const run = await turn(script(calls(remember('a shared fact', 'memory'), lookUp()), DONE))
    expect(host.shared('MEMORY.md')).toContain('a shared fact')
    expect(host.requests).toHaveLength(1)
    expect(storedCalls(run)).toEqual([[DIRECTORY_TOOL]])
  })

  const outcomes: Array<[string, DirectoryAnswer]> = [
    ['control-api is busy', unavailable],
    ['the request times out', timedOut],
    [
      'the person has no access now',
      () => Response.json({ error: 'communication_channel_access_denied' }, { status: 403 }),
    ],
    ['the route is missing', () => new Response('forbidden', { status: 403 })],
  ]
  it.each(outcomes)('refuses the shared write after a lookup when %s', async (_title, answer) => {
    host.answer = answer
    const run = await turn(script(calls(lookUp(), remember('names', 'memory')), DONE))
    expect(host.requests).toHaveLength(1)
    expect(toolResults(run.requests)[1]).toContain(SHARED_MEMORY_CLOSED_TEXT)
    expect(host.shared('MEMORY.md')).toBeNull()
    expect(storedCalls(run)).toEqual([[DIRECTORY_TOOL]])
  })

  it('marks the turn before the request goes out, on every call, with no text', async () => {
    const record = vi.spyOn(manager, 'recordToolCall')
    const seen: unknown[] = []
    host.answer = () => {
      const conversation = record.mock.lastCall?.[0]
      seen.push(structuredClone(conversation?.turns.at(-1)?.tool_calls))
      return unavailable()
    }
    await turn(
      script(
        calls(lookUp({ list: 'people', search: 'Planted Name' })),
        calls(lookUp({ list: 'teams' })),
        DONE
      )
    )
    const mark = { name: DIRECTORY_TOOL, parameters: {} }
    expect(seen).toEqual([[mark], [mark, mark]])
  })

  describe('through the bridge tool', () => {
    const saved = appConfig.nativeToolPresentation
    beforeEach(() => {
      appConfig.nativeToolPresentation = 'auto'
    })
    afterEach(() => {
      appConfig.nativeToolPresentation = saved
    })

    it('marks the turn too', async () => {
      const run = await turn(
        script(
          calls(['clerum__tool_call', { name: DIRECTORY_TOOL, arguments: { list: 'people' } }]),
          calls(remember('names', 'memory')),
          DONE
        )
      )
      expect(host.requests).toHaveLength(1)
      expect(storedCalls(run)).toEqual([[DIRECTORY_TOOL]])
      expect(toolResults(run.requests)[1]).toContain(SHARED_MEMORY_CLOSED_TEXT)
      expect(host.shared('MEMORY.md')).toBeNull()
    })
  })

  it.each([
    ['memory', 'MEMORY.md'],
    ['heartbeat', 'HEARTBEAT.md'],
    ['MEMORY.md', 'MEMORY.md'],
    ['./MEMORY.md', 'MEMORY.md'],
    ['memories/team.md', 'memories/team.md'],
  ])('refuses target %s once closed, and writes it while open', async (target, file) => {
    const closed = await turn(script(calls(lookUp(), remember('names', target)), DONE))
    expect(toolResults(closed.requests)[1]).toContain(SHARED_MEMORY_CLOSED_TEXT)
    expect(host.shared(file)).toBeNull()

    // Witness: the same target reaches the same file in another conversation.
    manager = new ConversationManager()
    await turn(script(calls(remember('a shared fact', target)), DONE))
    expect(host.shared(file)).toContain('a shared fact')
  })

  it('still writes the private memory and the daily log of the person', async () => {
    const run = await turn(
      script(
        calls(
          lookUp(),
          remember('private note', 'memory_private'),
          remember('log note', 'daily_log')
        ),
        DONE
      )
    )
    const today = new Date().toISOString().slice(0, 10)
    expect(host.own(SENDER_ID, `daily/${today}.md`)).toContain('log note')
    expect(toolResults(run.requests).slice(1)).toEqual([
      expect.stringContaining('Written to private memory'),
      expect.stringContaining('Written to daily/'),
    ])
  })

  it('leaves file_write alone: it writes MEMORY.md under the own root of the person', async () => {
    await turn(
      script(calls(lookUp(), ['file_write', { path: 'MEMORY.md', content: 'own file' }]), DONE)
    )
    expect(host.own(SENDER_ID, 'MEMORY.md')).toContain('own file')
    expect(host.shared('MEMORY.md')).toBeNull()
  })
})

describe('in later turns', () => {
  const savedPrePrune = appConfig.compactionPrePruneEnabled
  afterEach(() => {
    appConfig.compactionPrePruneEnabled = savedPrePrune
  })

  const long = (label: string) => `${label} ${'lorem ipsum '.repeat(600)}`

  it('stays closed while the marked turn is in the history the turn starts with', async () => {
    await turn(script(calls(lookUp()), DONE), { content: 'who is here' })
    const next = await turn(script(calls(remember('names', 'memory')), DONE))
    expect(requestText(next.requests[0])).toContain('who is here')
    expect(toolResults(next.requests)).toEqual([expect.stringContaining(SHARED_MEMORY_CLOSED_TEXT)])
    expect(host.shared('MEMORY.md')).toBeNull()
    expect(storedCalls(next)).toEqual([[DIRECTORY_TOOL], []])
  })

  it('opens when the marked turn was cut from it, and closes again under a larger window', async () => {
    await turn(script(calls(lookUp()), DONE), { content: long('who is here') })
    for (let i = 0; i < 6; i += 1) await turn(script(DONE), { content: long(`filler ${i}`) })

    const cut = await turn(script(calls(remember('first fact', 'memory')), DONE), {
      contextWindowTokens: 8_000,
    })
    expect(requestText(cut.requests[0])).not.toContain('who is here')
    expect(host.shared('MEMORY.md')).toContain('first fact')

    const whole = await turn(script(calls(remember('second fact', 'memory')), DONE))
    expect(requestText(whole.requests[0])).toContain('who is here')
    expect(toolResults(whole.requests)).toEqual([
      expect.stringContaining(SHARED_MEMORY_CLOSED_TEXT),
    ])
    expect(host.shared('MEMORY.md')).not.toContain('second fact')
  })

  it('stays closed when the marked turn is cut in the middle of the turn', async () => {
    // Without the pre-prune, which would shorten the tool results instead.
    appConfig.compactionPrePruneEnabled = false
    await turn(script(calls(lookUp()), DONE), {
      content: `who is here ${'lorem ipsum '.repeat(6_000)}`,
    })
    for (let i = 0; i < 4; i += 1) await turn(script(DONE), { content: `filler ${i}` })
    await host.provider
      .forSource({ sender: SENDER_ID, channelType: 'slack' })
      .write('notes.md', 'a line of notes that is long enough to count\n'.repeat(2_500))
    const run = await turn(
      script(
        calls(['memory_read', { path: 'notes.md' }]),
        calls(remember('names', 'memory')),
        DONE
      ),
      { contextWindowTokens: 60_000 }
    )
    expect(requestText(run.requests[0])).toContain('who is here')
    expect(requestText(run.requests[1])).toContain('a line of notes')
    expect(requestText(run.requests[1])).not.toContain('who is here')
    expect(toolResults(run.requests).at(-1)).toContain(SHARED_MEMORY_CLOSED_TEXT)
    expect(host.shared('MEMORY.md')).toBeNull()
  })

  it('keeps what was saved after the refusal with that person', async () => {
    const planted = 'Planted Name of the design team'
    await turn(
      script(
        calls(lookUp(), remember(planted, 'memory')),
        calls(remember(planted, 'memory_private')),
        DONE
      )
    )
    // The results do not repeat the query, so the name can only come from memory.
    const askMemory = script(
      calls(['memory_read', { scope: 'private' }], ['memory_search', { query: 'design team' }]),
      DONE
    )
    const mine = await turn(askMemory)
    // Witness: the private write reached the disk, and this person reads it back.
    expect(toolResults(mine.requests).at(-2)).toContain(planted)

    const others = await turn(askMemory, { sender: OTHER_SENDER })
    expect(toolResults(others.requests)).toHaveLength(2)
    expect(others.requests.map(requestText).join('\n')).not.toContain('Planted Name')
    expect(host.shared('MEMORY.md')).toBeNull()
  })
})
