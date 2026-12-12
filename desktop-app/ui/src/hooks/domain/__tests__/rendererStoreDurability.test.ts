// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatStore } from '../../../../../src/chatStore'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'renderer-store-durability-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

it('does not flush to the disk in a renderer test', async () => {
  const handle = await open(process.execPath, 'r')
  await handle.close()
  // The real call rejects with EBADF on a closed handle.
  await expect(handle.sync()).resolves.toBeUndefined()
})

it('still writes the chat store files', async () => {
  const store = new ChatStore(dir)
  await store.createChat('durability-agent', 'c1')
  await store.renameChat('durability-agent', 'c1', 'Title on disk')

  const contents = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
  expect(contents.some(content => content.includes('Title on disk'))).toBe(true)
})
