/**
 * What the agent told a person about a channel stays searchable for that person
 * and for nobody else, on a real database file.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { requestText } from '../../../agent/__tests__/channelTurnHarness'
import {
  OTHER_SENDER,
  type Pod,
  calls,
  closePod,
  lookUp,
  openPod,
  remember,
  script,
  toolResults,
  useDirectoryHost,
} from '../../../agent/__tests__/directoryTurnHarness'

const DONE = { content: 'done' }
const TOLD = 'Planted Name can use this channel'
const LATER = 'C0LATER'
const SEARCH: [string, Record<string, unknown>] = ['clerum__session_search', { query: 'Planted' }]

const host = useDirectoryHost()
let dir: string
let pod: Pod

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'directory-search-'))
  pod = openPod(path.join(dir, 'state.db'))
  await host.turn(pod.manager, script(calls(lookUp()), { content: TOLD }), {
    content: 'who is here',
  })
  await pod.persistQueue.drain()
})

afterEach(async () => {
  await closePod(pod)
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('session search after a marked turn', () => {
  // Accepted: the names came back without a lookup, so shared memory is open.
  it('finds the text for the same person, and leaves shared memory open there', async () => {
    const run = await host.turn(
      pod.manager,
      script(calls(SEARCH), calls(remember('a fact from the search', 'memory')), DONE),
      { channelId: LATER, sessionSearchService: pod.search }
    )
    expect(requestText(run.requests[0])).not.toContain('Planted')
    const [found, written] = toolResults(run.requests)
    expect(found).toContain('can use this channel')
    expect(written).toContain('Written to MEMORY.md')
    expect(host.shared('MEMORY.md')).toContain('a fact from the search')
  })

  it('finds nothing for another person', async () => {
    const run = await host.turn(pod.manager, script(calls(SEARCH), DONE), {
      sender: OTHER_SENDER,
      channelId: LATER,
      sessionSearchService: pod.search,
    })
    const [found] = toolResults(run.requests)
    // Witness: the search ran and answered with an empty list.
    expect(found).toMatch(/"results":\s*\[\]/)
    expect(found).not.toContain('can use this channel')
  })
})
