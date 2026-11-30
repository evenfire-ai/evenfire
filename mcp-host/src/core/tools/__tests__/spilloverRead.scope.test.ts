/**
 * S105 (R111-R114): a spillover blob without a linked id is unbound (or was
 * written by an older version) and is readable under a bound scope; a blob
 * bound to one linked id is refused for another id, for no scope and for
 * another session.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { SpilloverStorage } from '../../spillover'
import { type SpilloverReadScope, SpilloverReadTool } from '../spilloverRead'

const KEY = 'u-spill:telegram:chat-1:default'
const OTHER_KEY = 'u-spill:telegram:chat-2:default'

describe('S105: spillover read scope', () => {
  let workspace: string
  let storage: SpilloverStorage
  let unboundRef: string
  let boundARef: string

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'spillover-scope-'))
    storage = new SpilloverStorage({
      workspacePath: workspace,
      thresholdBytes: 8,
      ttlMs: 60_000,
      gcIntervalMs: 0,
    })
    const unbound = await storage.maybePersist({
      taskId: 'task-unbound',
      toolCallId: 'call-1',
      toolName: 'file_read',
      content: 'UNBOUND-BLOB-CONTENT',
      isError: false,
      sessionKey: KEY,
    })
    const boundA = await storage.maybePersist({
      taskId: 'task-a',
      toolCallId: 'call-1',
      toolName: 'file_read',
      content: 'A-BOUND-BLOB-CONTENT',
      isError: false,
      linkedUserId: 'linked-a',
      sessionKey: KEY,
    })
    unboundRef = unbound!.spillover_ref
    boundARef = boundA!.spillover_ref
  })

  afterEach(async () => {
    storage.stopGc()
    await fs.rm(workspace, { recursive: true, force: true })
  })

  async function read(ref: string, scope?: SpilloverReadScope) {
    return new SpilloverReadTool(storage, scope).execute({ ref })
  }

  it('reads an unbound blob under a bound scope (R111)', async () => {
    const out = await read(unboundRef, { linkedUserId: 'linked-b', sessionKey: KEY })
    expect(out.is_error).toBe(false)
    expect(out.content).toBe('UNBOUND-BLOB-CONTENT')
  })

  it.each<[string, SpilloverReadScope | undefined]>([
    ['another linked id (R112)', { linkedUserId: 'linked-b', sessionKey: KEY }],
    ['no scope (R113)', undefined],
    [
      'the same linked id on another session (R114)',
      { linkedUserId: 'linked-a', sessionKey: OTHER_KEY },
    ],
  ])('refuses an A-bound blob for %s', async (_label, scope) => {
    // Witness: the same blob is readable under its own scope.
    const own = await read(boundARef, { linkedUserId: 'linked-a', sessionKey: KEY })
    expect(own.is_error).toBe(false)
    expect(own.content).toBe('A-BOUND-BLOB-CONTENT')

    const out = await read(boundARef, scope)
    expect(out.is_error).toBe(true)
    expect(out.content).not.toContain('A-BOUND-BLOB-CONTENT')
  })
})
