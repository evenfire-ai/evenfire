import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { officePackageHasText } from '../artifacts/officePackageText'
import { runGenerateDocx } from '../workflow/docxGenerator'
import { GFS_FILE_LIMITS } from './gfsFilePolicy'
import { UPLOAD_MAX_BYTES, readWorkspaceFileForUpload } from './workspaceUpload'

/**
 * The upload's workspace reader against a real caller root on disk: every
 * refusal, the open-by-descriptor guarantees, and the redaction it applies.
 */

// The docx generator keeps a free-space floor on the volume it writes to; a
// volume sized to its own free space never meets it, so the developer's disk
// occupancy does not decide the test.
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>()
  return {
    ...actual,
    statfsSync: (target: string, options: { bigint: true }) => {
      const reading = actual.statfsSync(target, options)
      return { ...reading, blocks: reading.bavail, bfree: reading.bavail }
    },
  }
})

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
  fs.writeFileSync(join(outputs, 'doc.docx'), Buffer.from('PK\u0003\u0004generated package'))
  fs.writeFileSync(join(outputs, 'leak.docx'), Buffer.from(`PK\u0003\u0004${SECRET.value}`))
  // A file, so a reader that took any `<name>/...` as `<name>` would send it.
  fs.writeFileSync(join(outputs, 'a'), 'generated')
})

afterAll(() => {
  fs.rmSync(host, { recursive: true, force: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

/**
 * Runs `change` once, between the reader's path validation and its open, which
 * then runs for real.
 */
function beforeNextOpen(change: (file: string) => void) {
  const open = fs.promises.open
  return vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (file, ...rest) => {
    change(String(file))
    return open(file, ...rest)
  })
}

const roots = () => ({ workspaceRoot: root, outputRoot: root })

const RESERVED_BY_VALIDATION = 'Reserved workspace path is not agent-accessible'
const RESERVED_OUTPUTS = 'this workspace path is reserved and cannot be uploaded.'
const IDENTITY = 'admin-managed identity files cannot be uploaded.'
const BINARY_WITH_SECRET = 'the file holds a configured secret and binary files cannot be redacted.'

describe('readWorkspaceFileForUpload refusals', () => {
  it('reads an ordinary workspace file (witness for the refusals below)', async () => {
    const read = await readWorkspaceFileForUpload('notes.txt', roots(), NO_SECRETS)
    expect(read).toMatchObject({ ok: true, redaction: 'scanned' })
  })

  it.each([
    ['parent traversal', '../outside.txt', 'Directory traversal (..) not allowed'],
    ['absolute path', '/etc/hostname', 'Absolute paths not allowed'],
    ['governed downloads', '.gfs-downloads/copy.txt', RESERVED_BY_VALIDATION],
    ['platform state', '.clerum-state/session.json', RESERVED_BY_VALIDATION],
    ['state database', 'state.db', RESERVED_BY_VALIDATION],
    ['identity file', 'IDENTITY.md', IDENTITY],
    ['link to an identity file', 'notes.md', IDENTITY],
    ['link outside the workspace', 'out.txt', 'Path resolves outside workspace (symlink)'],
    ['directory', 'dir', 'not a regular file.'],
    ['missing file', 'nope.txt', 'file not found in the workspace.'],
  ])('refuses a %s', async (_label, requested, error) => {
    const read = await readWorkspaceFileForUpload(requested, roots(), NO_SECRETS)
    // The exact text also proves no host path reaches the model.
    expect(read).toEqual({ ok: false, error })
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
    const opened = beforeNextOpen(file => {
      expect(file.endsWith('swap.txt')).toBe(true)
      fs.rmSync(swapped)
      fs.symlinkSync(join(host, 'outside.txt'), swapped)
    })
    const read = await readWorkspaceFileForUpload('swap.txt', roots(), NO_SECRETS)
    expect(opened).toHaveBeenCalledTimes(1)
    expect(read).toEqual({ ok: false, error: 'the file changed while it was being read.' })
  })

  it('refuses a file whose parent folder became a link between validation and open', async () => {
    write('sub/f.txt', 'validated content')
    write('.clerum-state/f.txt', 'platform state')
    const opened = beforeNextOpen(() => {
      fs.renameSync(join(root, 'sub'), join(root, 'sub-validated'))
      fs.symlinkSync(join(root, '.clerum-state'), join(root, 'sub'))
    })
    const read = await readWorkspaceFileForUpload('sub/f.txt', roots(), NO_SECRETS)
    expect(opened).toHaveBeenCalledTimes(1)
    expect(read).toEqual({ ok: false, error: 'the file changed while it was being read.' })
  })

  it('refuses a file whose parent folder became a regular file between validation and open', async () => {
    write('d/f.txt', 'validated content')
    const opened = beforeNextOpen(() => {
      fs.renameSync(join(root, 'd'), join(root, 'd-validated'))
      fs.writeFileSync(join(root, 'd'), 'not a folder')
    })
    const read = await readWorkspaceFileForUpload('d/f.txt', roots(), NO_SECRETS)
    expect(opened).toHaveBeenCalledTimes(1)
    expect(read).toEqual({ ok: false, error: 'the file changed while it was being read.' })
  })

  it.each([
    ['grows', 'validated content, and more'],
    ['shrinks', 'valid'],
  ])('refuses a file that %s between the size check and the read', async (_label, changed) => {
    const file = write('resized.txt', 'validated content')
    const open = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args)
      const stat = handle.stat.bind(handle)
      vi.spyOn(handle, 'stat').mockImplementationOnce(async () => {
        const checked = await stat()
        // Rewritten in place: same inode, so only the size tells.
        fs.writeFileSync(file, changed)
        return checked
      })
      return handle
    })
    const read = await readWorkspaceFileForUpload('resized.txt', roots(), NO_SECRETS)
    expect(fs.readFileSync(file, 'utf8')).toBe(changed)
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

  it('refuses a docx-named file that holds a secret uncompressed', async () => {
    const read = await readWorkspaceFileForUpload('.clerum-outputs/leak.docx', roots(), [SECRET])
    expect(read).toEqual({ ok: false, error: BINARY_WITH_SECRET })
  })

  // Declared limitation, not coverage: a real Office package deflates its
  // parts, so a secret in the document text is not in the file's bytes and the
  // upload sends it as it is.
  it('sends a real generated docx with a secret in its text, as the match does not inflate', async () => {
    const generated = await runGenerateDocx(
      { filename: 'secret-report.docx', body: `Deploy key: ${SECRET.value}` },
      outputs
    )
    expect(generated).toMatchObject({ success: true })
    const docx = fs.readFileSync(join(outputs, 'secret-report.docx'))
    expect(officePackageHasText(docx, text => text.includes(SECRET.value))).toBe(true)
    expect(docx.includes(SECRET.value)).toBe(false)

    const read = await readWorkspaceFileForUpload('.clerum-outputs/secret-report.docx', roots(), [
      SECRET,
    ])
    if (!read.ok) throw new Error(read.error)
    expect(read.redaction).toBe('skipped:binary')
    expect(read.bytes.equals(docx)).toBe(true)
  })

  it.each([
    [
      'a traversal out of it',
      '.clerum-outputs/../notes.txt',
      'Directory traversal (..) not allowed',
    ],
    // `a` is a generated file: only the exact `<name>` shape keeps it from being sent.
    ['a path under a generated file', '.clerum-outputs/a/b', RESERVED_OUTPUTS],
    ['the folder itself', '.clerum-outputs', RESERVED_OUTPUTS],
  ])('refuses %s', async (_label, requested, error) => {
    const read = await readWorkspaceFileForUpload(requested, roots(), [SECRET])
    expect(read).toEqual({ ok: false, error })
  })

  it('refuses a link inside the folder, even to a file of the same workspace', async () => {
    fs.symlinkSync(join(root, 'notes.txt'), join(outputs, 'linked.md'))
    try {
      const read = await readWorkspaceFileForUpload('.clerum-outputs/linked.md', roots(), [SECRET])
      expect(read).toEqual({ ok: false, error: RESERVED_OUTPUTS })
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

  const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  it('refuses a png that holds a secret byte for byte, whatever the extension case', async () => {
    write('env.png', Buffer.concat([PNG_SIGNATURE, Buffer.from(`KEY=${SECRET.value}\n`)]))
    write('env.PNG', Buffer.concat([PNG_SIGNATURE, Buffer.from(`KEY=${SECRET.value}\n`)]))
    expect(await readWorkspaceFileForUpload('env.png', roots(), [SECRET])).toEqual({
      ok: false,
      error: BINARY_WITH_SECRET,
    })
    expect(await readWorkspaceFileForUpload('env.PNG', roots(), [SECRET])).toEqual({
      ok: false,
      error: BINARY_WITH_SECRET,
    })
  })

  it('takes the format from the file a link names, not from the link', async () => {
    write('real.png', Buffer.concat([PNG_SIGNATURE, Buffer.from(`KEY=${SECRET.value}\n`)]))
    fs.symlinkSync('real.png', join(root, 'x.txt'))
    expect(await readWorkspaceFileForUpload('x.txt', roots(), [SECRET])).toEqual({
      ok: false,
      error: BINARY_WITH_SECRET,
    })
  })

  it('sends a png without a secret byte for byte', async () => {
    const png = Buffer.concat([PNG_SIGNATURE, Buffer.from('pixels')])
    write('chart.png', png)
    const read = await readWorkspaceFileForUpload('chart.png', roots(), [SECRET])
    if (!read.ok) throw new Error(read.error)
    expect(read.bytes.equals(png)).toBe(true)
    expect(read.redaction).toBe('skipped:binary')
  })

  it('sends a png holding a secret shorter than four characters, as the text redaction ignores it', async () => {
    const png = Buffer.concat([PNG_SIGNATURE, Buffer.from('id=abc')])
    write('short.png', png)
    const read = await readWorkspaceFileForUpload('short.png', roots(), [
      { name: 'FIXTURE_SHORT', value: 'abc' },
    ])
    if (!read.ok) throw new Error(read.error)
    expect(read.bytes.equals(png)).toBe(true)
    expect(read.redaction).toBe('skipped:binary')
  })
})
