/**
 * A sidecar read failure must never quarantine a readable (if lossy) index:
 * the index still holds the chats, the last active chat and tombstones the
 * sidecar may not have.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChatStore } from '../chatStore.js'
import type { ChatAuthorityScope } from '../types.js'

const SCOPE: ChatAuthorityScope = { environmentKey: 'env-1', userId: 'user-a', teamId: 'team-a' }
let dir: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-lossy-sidecar-io-'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(dir, { recursive: true, force: true })
})

it('throws without quarantining a lossy index when the sidecar cannot be read', async () => {
  const store = new ChatStore(dir)
  store.setAuthorityScope(SCOPE)
  await store.createChat('agent-a', 'kept')
  await store.createChat('agent-a', 'gone')
  await store.deleteChat('agent-a', 'gone', SCOPE)
  const indexPath = path.join(dir, 'agent-a', 'index.json')
  const lossy = JSON.parse(await fs.readFile(indexPath, 'utf-8'))
  lossy.deletedChatTombstones.push({ bad: 1 })
  const lossyBytes = JSON.stringify(lossy)
  await fs.writeFile(indexPath, lossyBytes)
  const sidecarPath = path.join(dir, 'agent-a', '.tombstones.json')
  await fs.rm(sidecarPath)
  await fs.mkdir(sidecarPath)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)

  const fresh = new ChatStore(dir)
  fresh.setAuthorityScope(SCOPE)
  await expect(fresh.getIndex('agent-a')).rejects.toMatchObject({ code: 'EISDIR' })

  await expect(fs.readFile(indexPath, 'utf-8')).resolves.toBe(lossyBytes)
  await expect(fs.readdir(path.join(dir, 'agent-a'))).resolves.not.toContain('.corrupt')
})
