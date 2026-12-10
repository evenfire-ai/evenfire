import { afterAll, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// GFS_FILE_LIMITS is read once at import, so the larger limit is set before
// the modules load.
vi.hoisted(() => {
  process.env.MCP_HOST_GFS_MAX_FILE_BYTES = String(64 * 1024 * 1024)
})

const host = fs.mkdtempSync(join(tmpdir(), 'workspace-upload-cap-'))
const root = join(host, 'users', 'caller-a')
fs.mkdirSync(root, { recursive: true })

afterAll(() => {
  delete process.env.MCP_HOST_GFS_MAX_FILE_BYTES
  fs.rmSync(host, { recursive: true, force: true })
})

describe('the upload size cap', () => {
  it('is the writer payload when the GFS file limit is larger', async () => {
    const { GFS_FILE_LIMITS } = await import('./gfsFilePolicy')
    const { UPLOAD_MAX_BYTES, readWorkspaceFileForUpload } = await import('./workspaceUpload')
    expect(GFS_FILE_LIMITS.maxFileBytes).toBeGreaterThan(UPLOAD_MAX_BYTES)
    fs.writeFileSync(join(root, 'big.bin'), '')
    fs.truncateSync(join(root, 'big.bin'), UPLOAD_MAX_BYTES + 1)
    const read = await readWorkspaceFileForUpload('big.bin', { workspaceRoot: root }, [])
    // Checked alone first: a regression returns the whole file, too large to diff.
    expect(read.ok).toBe(false)
    expect(read).toEqual({
      ok: false,
      error: `the file is larger than the ${UPLOAD_MAX_BYTES} bytes an upload accepts.`,
    })
  })
})
