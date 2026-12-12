import { open } from 'node:fs/promises'

/**
 * Renderer tests run against a real ChatStore, which flushes every write to the
 * physical disk. One test can ask for thousands of flushes, so its duration
 * depends on what else is using the disk, and a wait or the test itself times
 * out on a busy machine.
 *
 * A renderer test never reads the file back after a power loss, so the flush is
 * replaced with nothing in files that have a DOM. The durability tests under
 * src/ run without one and keep the real call.
 *
 * Plain assignment, because vi.restoreAllMocks() would bring back a spied call.
 */
if (typeof document !== 'undefined') {
  const handle = await open(process.execPath, 'r')
  const prototype = Object.getPrototypeOf(handle) as { sync: () => Promise<void> }
  await handle.close()
  if (typeof Object.getOwnPropertyDescriptor(prototype, 'sync')?.value !== 'function') {
    throw new Error('FileHandle.prototype.sync is missing: renderer tests would flush to disk')
  }
  prototype.sync = async () => undefined
}
