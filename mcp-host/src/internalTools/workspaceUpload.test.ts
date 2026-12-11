import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GFS_FILE_LIMITS } from './gfsFilePolicy'
import { UPLOAD_MAX_BYTES, readWorkspaceFileForUpload } from './workspaceUpload'

/**
 * The upload's workspace reader against a real caller root on disk: every
 * refusal, the open-by-descriptor guarantees, and the redaction it applies.
 */

const SECRET = { name: 'FIXTURE_API_KEY', value: 'fixture-secret-value-9f3a' }
const NO_SECRETS: Array<{ name: string; value: string }> = []

let host: string
let root: string
let outputs: string

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function write(relative: string, content: string | Buffer): string {
  const file = join(root, relative)
  fs.mkdirSync(join(file, '..'), { recursive: true })
  fs.writeFileSync(file, content)
  return file
}

beforeAll(() => {
  host = fs.mkdtempSync(join(tmpdir(), 'workspace-upload-'))
  root = join(host, 'users', 'caller-a')
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  outputs = join(root, '.clerum-outputs')
  fs.mkdirSync(outputs, { mode: 0o700 })
  write('notes.txt', 'plain notes\n')
  write('IDENTITY.md', '# identity\n')
  fs.symlinkSync('IDENTITY.md', join(root, 'notes.md'))
  write('state.db', 'db')
  write('.gfs-downloads/copy.txt', 'downloaded')
  write('.clerum-state/session.json', '{}')
  fs.writeFileSync(join(host, 'outside.txt'), 'outside the workspace')
  fs.symlinkSync(join(host, 'outside.txt'), join(root, 'out.txt'))
  fs.mkdirSync(join(root, 'dir'))
  execFileSync('mkfifo', [join(root, 'pipe')])
  fs.writeFileSync(join(outputs, 'report.md'), `token: ${SECRET.value}\n`)
  fs.writeFileSync(join(outputs, 'doc.docx'), Buffer.from(`PK\u0003\u0004${SECRET.value}`))
  fs.mkdirSync(join(outputs, 'a'))
  fs.writeFileSync(join(outputs, 'a', 'b'), 'nested')
})

afterAll(() => {
  fs.rmSync(host, { recursive: true, force: true })
})

const roots = () => ({ workspaceRoot: root, outputRoot: root })

describe('readWorkspaceFileForUpload refusals', () => {
  it('reads an ordinary workspace file (witness for the refusals below)', async () => {
    const read = await readWorkspaceFileForUpload('notes.txt', roots(), NO_SECRETS)
    expect(read).toMatchObject({ ok: true, redaction: 'scanned' })
  })

  it.each([
    ['parent traversal', '../outside.txt', 'Directory traversal'],
    ['absolute path', '/etc/hostname', 'Absolute paths'],
    ['governed downloads', '.gfs-downloads/copy.txt', 'Reserved'],
    ['platform state', '.clerum-state/session.json', 'Reserved'],
    ['state database', 'state.db', 'Reserved'],
    ['identity file', 'IDENTITY.md', 'admin-managed'],
    ['link to an identity file', 'notes.md', 'admin-managed'],
    ['link outside the workspace', 'out.txt', 'outside workspace'],
    ['directory', 'dir', 'not a regular file'],
    ['missing file', 'nope.txt', 'not found'],
  ])('refuses a %s', async (_label, requested, message) => {
    const read = await readWorkspaceFileForUpload(requested, roots(), NO_SECRETS)
    expect(read.ok).toBe(false)
    expect(!read.ok && read.error).toContain(message)
    // No host path reaches the model.
    expect(!read.ok && read.error).not.toContain(host)
  })

  it('refuses a FIFO at once instead of waiting for a writer', async () => {
    const fifo = join(root, 'pipe')
    // Unblocks a reader that waits for a writer, so a regression fails on time
    // instead of hanging the worker.
    const unblock = setTimeout(() => {
      fs.open(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK, (err, fd) => {
        if (!err) fs.closeSync(fd)
      })
    }, 1500)
    const started = Date.now()
    try {
      const read = await readWorkspaceFileForUpload('pipe', roots(), NO_SECRETS)
      expect(read).toEqual({ ok: false, error: 'not a regular file.' })
      expect(Date.now() - started).toBeLessThan(1000)
    } finally {
      clearTimeout(unblock)
    }
  })

  it('refuses a file larger than the upload accepts without reading it', async () => {
    const maxBytes = Math.min(GFS_FILE_LIMITS.maxFileBytes, UPLOAD_MAX_BYTES)
    const big = join(root, 'big.bin')
    fs.writeFileSync(big, '')
    fs.truncateSync(big, maxBytes + 1)
    try {
      const read = await readWorkspaceFileForUpload('big.bin', roots(), NO_SECRETS)
      // Checked alone first: a regression returns the whole file, too large to diff.
      expect(read.ok).toBe(false)
      expect(read).toEqual({
        ok: false,
        error: `the file is larger than the ${maxBytes} bytes an upload accepts.`,
      })
    } finally {
      fs.rmSync(big)
    }
  })

  it('refuses a file replaced by a link between validation and open', async () => {
    const swapped = write('swap.txt', 'validated content')
    const read = await readWorkspaceFileForUpload('swap.txt', roots(), NO_SECRETS, {
      beforeOpen: realPath => {
        expect(realPath.endsWith('swap.txt')).toBe(true)
        fs.rmSync(swapped)
        fs.symlinkSync(join(host, 'outside.txt'), swapped)
      },
    })
    expect(read).toEqual({ ok: false, error: 'the file changed while it was being read.' })
  })

  it('refuses a file whose parent folder became a link between validation and open', async () => {
    write('sub/f.txt', 'validated content')
    write('.clerum-state/f.txt', 'platform state')
    const read = await readWorkspaceFileForUpload('sub/f.txt', roots(), NO_SECRETS, {
      beforeOpen: () => {
        fs.renameSync(join(root, 'sub'), join(root, 'sub-validated'))
        fs.symlinkSync(join(root, '.clerum-state'), join(root, 'sub'))
      },
    })
    expect(read).toEqual({ ok: false, error: 'the file changed while it was being read.' })
  })

  it('refuses a file whose parent folder became a regular file between validation and open', async () => {
    write('d/f.txt', 'validated content')
    const read = await readWorkspaceFileForUpload('d/f.txt', roots(), NO_SECRETS, {
      beforeOpen: () => {
        fs.renameSync(join(root, 'd'), join(root, 'd-validated'))
        fs.writeFileSync(join(root, 'd'), 'not a folder')
      },
    })
    expect(read).toEqual({ ok: false, error: 'the file changed while it was being read.' })
  })
})

describe('readWorkspaceFileForUpload in the generated documents folder', () => {
  it('sends a generated text document redacted, as the artifact download does', async () => {
    const read = await readWorkspaceFileForUpload('.clerum-outputs/report.md', roots(), [SECRET])
    if (!read.ok) throw new Error(read.error)
    expect(read.bytes.toString()).toBe(`token: [REDACTED:${SECRET.name}]\n`)
    expect(read.redaction).toBe('applied')
    expect(read.sha256).toBe(sha256(read.bytes))
  })

  it('sends a generated docx byte for byte', async () => {
    const original = fs.readFileSync(join(outputs, 'doc.docx'))
    const read = await readWorkspaceFileForUpload('.clerum-outputs/doc.docx', roots(), [SECRET])
    if (!read.ok) throw new Error(read.error)
    expect(read.bytes.equals(original)).toBe(true)
    expect(read.redaction).toBe('skipped:binary')
  })

  it.each([
    ['a traversal out of it', '.clerum-outputs/../notes.txt'],
    ['a subfolder', '.clerum-outputs/a/b'],
    ['the folder itself', '.clerum-outputs'],
  ])('refuses %s', async (_label, requested) => {
    const read = await readWorkspaceFileForUpload(requested, roots(), [SECRET])
    expect(read.ok).toBe(false)
  })

  it('refuses a link inside the folder, even to a file of the same workspace', async () => {
    fs.symlinkSync(join(root, 'notes.txt'), join(outputs, 'linked.md'))
    try {
      const read = await readWorkspaceFileForUpload('.clerum-outputs/linked.md', roots(), [SECRET])
      expect(read).toEqual({
        ok: false,
        error: 'this workspace path is reserved and cannot be uploaded.',
      })
    } finally {
      fs.rmSync(join(outputs, 'linked.md'))
    }
  })

  it('refuses every file when the folder itself cannot be verified', async () => {
    // A caller whose `.clerum-outputs` is a link to another directory.
    const other = join(host, 'users', 'caller-b')
    fs.mkdirSync(join(other, 'elsewhere'), { recursive: true })
    fs.writeFileSync(join(other, 'elsewhere', 'report.md'), 'not generated here')
    fs.symlinkSync(join(other, 'elsewhere'), join(other, '.clerum-outputs'))
    const read = await readWorkspaceFileForUpload(
      '.clerum-outputs/report.md',
      { workspaceRoot: other, outputRoot: other },
      [SECRET]
    )
    expect(read).toEqual({
      ok: false,
      error:
        'generated documents are unavailable: this Host could not verify your private output folder.',
    })
  })

  it('reports a missing file in a missing folder as not found', async () => {
    const fresh = join(host, 'users', 'caller-c')
    fs.mkdirSync(fresh, { recursive: true })
    const read = await readWorkspaceFileForUpload(
      '.clerum-outputs/report.md',
      { workspaceRoot: fresh, outputRoot: fresh },
      []
    )
    expect(read).toEqual({ ok: false, error: 'file not found in the workspace.' })
  })

  it('refuses it without an outputs root', async () => {
    const read = await readWorkspaceFileForUpload(
      '.clerum-outputs/report.md',
      { workspaceRoot: root },
      [SECRET]
    )
    expect(read).toEqual({
      ok: false,
      error: 'generated documents are not available in this execution.',
    })
  })
})

describe('readWorkspaceFileForUpload redaction outside the generated documents folder', () => {
  it('redacts a text file and reports applied', async () => {
    write('env.txt', `KEY=${SECRET.value}\nOTHER=1\n`)
    const read = await readWorkspaceFileForUpload('env.txt', roots(), [SECRET])
    if (!read.ok) throw new Error(read.error)
    expect(read.bytes.toString()).toBe(`KEY=[REDACTED:${SECRET.name}]\nOTHER=1\n`)
    expect(read.redaction).toBe('applied')
  })

  it('reports scanned for a text file without a match', async () => {
    const read = await readWorkspaceFileForUpload('notes.txt', roots(), [SECRET])
    if (!read.ok) throw new Error(read.error)
    expect(read.bytes.toString()).toBe('plain notes\n')
    expect(read.redaction).toBe('scanned')
  })

  it('sends a png that holds a secret byte for byte', async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from(SECRET.value),
    ])
    write('chart.png', png)
    const read = await readWorkspaceFileForUpload('chart.png', roots(), [SECRET])
    if (!read.ok) throw new Error(read.error)
    expect(read.bytes.equals(png)).toBe(true)
    expect(read.redaction).toBe('skipped:binary')
  })
})
