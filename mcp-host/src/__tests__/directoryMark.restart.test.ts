/**
 * The mark of a channel directory lookup across eviction, restart and approval,
 * on a real database file: shared memory stays closed, and the stored mark holds
 * nothing about the lookup.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  LINKED_USER_ID,
  type Respond,
  SENDER_ID,
  type TurnRun,
  approve,
  askShell,
  coldExecutor,
  pendingApprovalOf,
  requestText,
} from '../agent/__tests__/channelTurnHarness'
import {
  DIRECTORY_TOOL,
  type Pod,
  type TurnOptions,
  answers,
  calls,
  closePod,
  lookUp,
  openPod,
  recorded,
  remember,
  runOn,
  script,
  slackSource,
  toolResults,
  useDirectoryHost,
} from '../agent/__tests__/directoryTurnHarness'
import { config as appConfig } from '../config'
import { SHARED_MEMORY_CLOSED_TEXT } from '../core/tools/memory'

const DONE = { content: 'done' }
const CLOSED = expect.stringContaining(SHARED_MEMORY_CLOSED_TEXT)
const PAGE = 'people with emails and a next page'
const LISTED = (recorded(PAGE).body as { people: Array<{ name: string; email: string }> }).people

const host = useDirectoryHost()
const savedPrePrune = appConfig.compactionPrePruneEnabled

let dir: string
let dbPath: string
let pods: Pod[]
let pod: Pod

function start(cacheSize?: number, file = dbPath): Pod {
  const opened = openPod(file, cacheSize)
  pods.push(opened)
  return opened
}

async function stop(target: Pod): Promise<void> {
  pods.splice(pods.indexOf(target), 1)
  await closePod(target)
}

async function restart(): Promise<void> {
  await stop(pod)
  pod = start()
}

const turn = (respond: Respond, options?: TurnOptions) => host.turn(pod.manager, respond, options)

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'directory-mark-'))
  dbPath = path.join(dir, 'state.db')
  pods = []
  pod = start()
  host.answer = answers(PAGE)
})

afterEach(async () => {
  appConfig.compactionPrePruneEnabled = savedPrePrune
  for (const open of [...pods]) await stop(open)
  fs.rmSync(dir, { recursive: true, force: true })
})

/** A later turn that read the marked one back, and could not write shared memory. */
async function expectNextTurnClosed(): Promise<void> {
  const next = await turn(script(calls(remember('names', 'memory')), DONE))
  // Witness: the reloaded conversation has the marked turn, not an empty history.
  expect(requestText(next.requests[0])).toContain('who is here')
  expect(toolResults(next.requests)).toEqual([CLOSED])
  expect(host.shared('MEMORY.md')).toBeNull()
}

describe('the stored mark', () => {
  it('closes the next turn after the conversation left the cache', async () => {
    await stop(pod)
    pod = start(1)
    const first = await turn(script(calls(lookUp()), DONE), { content: 'who is here' })
    await pod.persistQueue.drain()
    await turn(script(DONE), { channelId: 'C0ANOTHER' })
    expect(pod.store.get(first.executor.sessionKey!)).toBeUndefined()
    await expectNextTurnClosed()
  })

  it('closes the next turn after a restart', async () => {
    await turn(script(calls(lookUp()), DONE), { content: 'who is here' })
    await restart()
    await expectNextTurnClosed()
  })

  it('has no text, and search finds the turn only by what was said', async () => {
    await turn(script(calls(lookUp({ list: 'people', search: 'Planted' })), DONE), {
      content: 'who is here',
    })
    await pod.persistQueue.drain()
    const rows = pod.worker.db
      .prepare(
        'SELECT content, content_parts, tool_calls FROM messages WHERE tool_calls IS NOT NULL'
      )
      .all() as Array<{ content: string | null; content_parts: string | null; tool_calls: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0].content ?? '').toBe('')
    expect(rows[0].content_parts).toBeNull()
    expect(JSON.parse(rows[0].tool_calls)).toEqual([{ name: DIRECTORY_TOOL, arguments: {} }])

    const found = async (query: string) =>
      (await pod.search.search({ query, userId: SENDER_ID, limit: 20 }, 'llm')).results.length
    expect(await found('"who is here"')).toBe(1)
    for (const query of ['Planted', `"${DIRECTORY_TOOL}"`, `"${LISTED[1].name}"`]) {
      expect(await found(query), query).toBe(0)
    }
  })

  it('is stored before the answer, so a process that dies in between keeps no answer', async () => {
    const copy = path.join(dir, 'crashed.db')
    host.answer = async () => {
      await pod.persistQueue.drain()
      await pod.worker.db.backup(copy)
      return answers(PAGE)()
    }
    const run = await turn(script(calls(lookUp({ list: 'people', search: 'Planted' })), DONE), {
      content: 'who is here',
    })
    expect(toolResults(run.requests)[0]).toContain(LISTED[1].email)

    const crashed = fs.readFileSync(copy)
    expect(crashed.includes(DIRECTORY_TOOL)).toBe(true)
    for (const text of ['Planted', LISTED[1].name, LISTED[1].email]) {
      expect(crashed.includes(text), text).toBe(false)
    }
    await stop(pod)
    pod = start(8, copy)
    // What the Host does at start-up with a turn that never ended.
    expect(await pod.store.reapProcessingSessions(Date.now())).toHaveLength(1)
    await expectNextTurnClosed()
  })

  it('reads as no mark when the stored calls are damaged', async () => {
    await turn(script(calls(lookUp()), DONE), { content: 'who is here' })
    await pod.persistQueue.drain()
    const damaged = pod.worker.db
      .prepare("UPDATE messages SET tool_calls = '[{' WHERE tool_calls IS NOT NULL")
      .run()
    expect(damaged.changes).toBe(1)
    await restart()
    const next = await turn(script(calls(remember('a shared fact', 'memory')), DONE))
    expect(requestText(next.requests[0])).toContain('who is here')
    expect(host.shared('MEMORY.md')).toContain('a shared fact')
  })
})

const RESUMES: Array<[string, (run: TurnRun) => Promise<void>]> = [
  ['the same executor', run => approve(run)],
  ['a new executor', async run => approve(run, await coldExecutor(run))],
  [
    'a new process',
    async run => {
      await restart()
      const elsewhere = runOn(pod, run)
      await approve(elsewhere, await coldExecutor(elsewhere))
    },
  ],
]

describe.each(RESUMES)('after an approval, in %s', (_title, resume) => {
  it('stays closed when the lookup came before it', async () => {
    const run = await turn(
      script(calls(lookUp()), askShell, calls(remember('names', 'memory')), DONE),
      { content: 'who is here' }
    )
    expect(pendingApprovalOf(run).tool_name).toBe('shell_exec')
    await resume(run)
    expect(run.requests).toHaveLength(4)
    expect(toolResults(run.requests).at(-1)).toEqual(CLOSED)
    expect(host.shared('MEMORY.md')).toBeNull()
  })

  it('stays closed when the marked turn was cut before it', async () => {
    // Without the pre-prune, which would shorten the tool results instead.
    appConfig.compactionPrePruneEnabled = false
    await turn(script(calls(lookUp()), DONE), {
      content: `who is here ${'lorem ipsum '.repeat(6_000)}`,
    })
    for (let i = 0; i < 4; i += 1) await turn(script(DONE), { content: `filler ${i}` })
    await host.provider
      .forSource(slackSource(SENDER_ID))
      .write('notes.md', 'a line of notes that is long enough to count\n'.repeat(2_500))
    const run = await turn(
      script(
        calls(['memory_read', { path: 'notes.md' }]),
        askShell,
        calls(remember('names', 'memory')),
        DONE
      ),
      { contextWindowTokens: 60_000 }
    )
    expect(requestText(run.requests[0])).toContain('who is here')
    const snapshot = JSON.stringify(pendingApprovalOf(run).context_snapshot)
    expect(snapshot).toContain('a line of notes')
    expect(snapshot).not.toContain('who is here')
    await resume(run)
    expect(run.requests).toHaveLength(4)
    expect(toolResults(run.requests).at(-1)).toEqual(CLOSED)
    expect(host.shared('MEMORY.md')).toBeNull()
  })

  it('stays open when nothing was looked up', async () => {
    const run = await turn(script(askShell, calls(remember('a shared fact', 'memory')), DONE))
    pendingApprovalOf(run)
    await resume(run)
    expect(run.requests).toHaveLength(3)
    expect(host.shared('MEMORY.md')).toContain('a shared fact')
  })
})

describe('a pending approval after a lookup', () => {
  const stored = () =>
    pod.worker.db.prepare('SELECT context_snapshot FROM pending_approvals').all() as Array<{
      context_snapshot: string
    }>

  // Known gap: the resume needs the messages of the turn, so they are stored.
  it('stores the search text and the answer until it is decided', async () => {
    const run = await turn(
      script(calls(lookUp({ list: 'people', search: 'Planted' })), askShell, DONE)
    )
    expect(pendingApprovalOf(run).sourceMessage?.linkedUserId).toBe(LINKED_USER_ID)
    await pod.persistQueue.drain()
    expect(stored()).toHaveLength(1)
    for (const text of ['Planted', LISTED[1].name, LISTED[1].email]) {
      expect(stored()[0].context_snapshot).toContain(text)
    }
    await approve(run)
    await pod.persistQueue.drain()
    expect(stored()).toEqual([])
  })
})
