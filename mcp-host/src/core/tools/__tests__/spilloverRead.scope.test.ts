/**
 * S105 / R2-L2: a linked channel scope reads only blobs bound to its own
 * linked id and session; an unbound blob (written by a Desktop, rpc, cron or
 * unlinked turn, or by an older version) is refused to it and stays readable
 * with no scope; a bound blob is refused for another id, for no scope and for
 * another session.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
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
    // Written the way the tool loop writes a blob for a turn without a linked
    // id: neither linkedUserId nor sessionKey is passed.
    const unbound = await storage.maybePersist({
      taskId: 'task-desktop',
      toolCallId: 'call-1',
      toolName: 'file_read',
      content: 'UNBOUND-BLOB-CONTENT',
      isError: false,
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

  it('R2-L2 · refuses an unbound blob under a linked scope', async () => {
    const out = await read(unboundRef, { linkedUserId: 'linked-b', sessionKey: KEY })
    expect(out.is_error).toBe(true)
    expect(out.content).toBe(`Error: spillover blob ${unboundRef} not found or expired.`)
    expect(out.content).not.toContain('UNBOUND-BLOB-CONTENT')

    // Witness: the scope's own bound blob is still served.
    const own = await read(boundARef, { linkedUserId: 'linked-a', sessionKey: KEY })
    expect(own.is_error).toBe(false)
    expect(own.content).toBe('A-BOUND-BLOB-CONTENT')
  })

  it('R2-L2 · refuses an unbound blob under a linked scope without a session key', async () => {
    const out = await read(unboundRef, { linkedUserId: 'linked-b', sessionKey: null })
    expect(out.is_error).toBe(true)
    expect(out.content).toBe(`Error: spillover blob ${unboundRef} not found or expired.`)
    expect(out.content).not.toContain('UNBOUND-BLOB-CONTENT')

    // Witness: the same blob is served with no scope.
    const unscoped = await read(unboundRef, undefined)
    expect(unscoped.is_error).toBe(false)
    expect(unscoped.content).toBe('UNBOUND-BLOB-CONTENT')
  })

  it('R2-L2 · refuses a blob written by an older version under a linked scope and serves it with no scope', async () => {
    // The blob shape an older version wrote: no linked_user_id, no session_key.
    const content = 'OLD-VERSION-BLOB-CONTENT'
    const blob = {
      version: 1,
      tool_call_id: 'call-1',
      tool_name: 'file_read',
      task_id: 'task-old',
      created_at_ms: Date.now(),
      byte_size: Buffer.byteLength(content, 'utf8'),
      line_count: 1,
      content_type: 'text',
      fingerprint_sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
      content,
    }
    await fs.mkdir(path.join(workspace, 'spillover', 'task-old'), { recursive: true })
    await fs.writeFile(
      path.join(workspace, 'spillover', 'task-old', 'call-1.json'),
      JSON.stringify(blob)
    )
    const oldRef = 'spillover://task-old/call-1.json'

    const linked = await read(oldRef, { linkedUserId: 'linked-a', sessionKey: KEY })
    expect(linked.is_error).toBe(true)
    expect(linked.content).toBe(`Error: spillover blob ${oldRef} not found or expired.`)

    // Witness: the blob is on disk and readable with no scope.
    const unscoped = await read(oldRef, undefined)
    expect(unscoped.is_error).toBe(false)
    expect(unscoped.content).toBe(content)
  })

  it('serves an unbound blob with no scope (Desktop, rpc, cron and unlinked turns)', async () => {
    const out = await read(unboundRef, undefined)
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
