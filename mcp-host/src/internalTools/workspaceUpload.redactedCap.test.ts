import { afterAll, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// GFS_FILE_LIMITS is read once at import, so the small limit is set before
// the modules load.
vi.hoisted(() => {
  process.env.MCP_HOST_GFS_MAX_FILE_BYTES = '100'
})

const SECRET = { name: 'FIXTURE_KEY', value: 'k3y!' }
const host = fs.mkdtempSync(join(tmpdir(), 'workspace-upload-redacted-cap-'))
const root = join(host, 'users', 'caller-a')
fs.mkdirSync(root, { recursive: true })

afterAll(() => {
  delete process.env.MCP_HOST_GFS_MAX_FILE_BYTES
  fs.rmSync(host, { recursive: true, force: true })
})

describe('the upload size cap after redaction', () => {
  it('refuses a file at the cap whose redaction makes it larger', async () => {
    const { readWorkspaceFileForUpload } = await import('./workspaceUpload')
    const content = `key=${SECRET.value}\n`.padEnd(100, '.')
    fs.writeFileSync(join(root, 'plain.txt'), content.replace(SECRET.value, 'none'))
    fs.writeFileSync(join(root, 'env.txt'), content)

    // The same size without a secret is accepted: the cap is the limit, not the file.
    const plain = await readWorkspaceFileForUpload('plain.txt', { workspaceRoot: root }, [SECRET])
    expect(plain).toMatchObject({ ok: true, redaction: 'scanned' })

    const read = await readWorkspaceFileForUpload('env.txt', { workspaceRoot: root }, [SECRET])
    expect(read).toEqual({
      ok: false,
      error: 'the file is larger than the 100 bytes an upload accepts once secrets are redacted.',
    })
  })
})
