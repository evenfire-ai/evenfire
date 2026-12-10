/**
 * `git_read remote` is a names-only call (no card in auto), and git prints
 * the configured URLs, credentials included. git_read replaces the userinfo
 * of every URL it prints for `remote`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { GIT_READ_TRUNCATED_LINE, GitReadTool, withoutUrlCredentials } from '../gitReadTool'
import { type GitSpawn, spawnGit } from '../runner'
import { type Fixture, controlGit, gitw, makeFixture, makeRepo, requireGit } from './gitFixtures'

const SECRET = 'fixture-remote-token-7f'

let fx: Fixture
let tool: GitReadTool

beforeAll(() => {
  const gitPath = requireGit()
  fx = makeFixture()
  const repo = path.join(fx.root, 'r')
  makeRepo(repo, 'a.txt', 'a\n')
  gitw(repo, 'remote', 'add', 'origin', `https://deploy:${SECRET}@git.example.invalid/o/r.git`)
  gitw(repo, 'remote', 'add', 'token', `https://${SECRET}@git.example.invalid/o/t.git`)
  gitw(repo, 'remote', 'add', 'at', `https://user@corp:${SECRET}@git.example.invalid/o/a.git`)
  gitw(repo, 'remote', 'add', 'scp', 'git@git.example.invalid:o/s.git')
  gitw(repo, 'remote', 'add', 'scptoken', `${SECRET}@git.example.invalid:o/k.git`)
  gitw(repo, 'remote', 'add', 'scppass', `deploy:${SECRET}@git.example.invalid:o/p.git`)
  tool = new GitReadTool({ root: fx.root, gitPath, timeoutMs: 20_000, verifyCallerRoot: false })
})

afterAll(() => fx?.cleanup())

describe('git_read remote strips URL credentials', () => {
  it('remote -v lists every remote with its userinfo replaced', async () => {
    // Control: git itself prints the credential.
    expect(controlGit(fx.root, path.join(fx.root, 'r'), 'remote', '-v').out).toContain(SECRET)
    const out = await tool.execute({ directory: 'r', subcommand: 'remote' })
    expect(out.is_error).toBe(false)
    expect(out.content).not.toContain(SECRET)
    expect(out.content.split('\n').filter(Boolean).sort()).toEqual(
      [
        'at\thttps://***@git.example.invalid/o/a.git (fetch)',
        'at\thttps://***@git.example.invalid/o/a.git (push)',
        'origin\thttps://***@git.example.invalid/o/r.git (fetch)',
        'origin\thttps://***@git.example.invalid/o/r.git (push)',
        'scp\t***@git.example.invalid:o/s.git (fetch)',
        'scp\t***@git.example.invalid:o/s.git (push)',
        'scppass\t***@git.example.invalid:o/p.git (fetch)',
        'scppass\t***@git.example.invalid:o/p.git (push)',
        'scptoken\t***@git.example.invalid:o/k.git (fetch)',
        'scptoken\t***@git.example.invalid:o/k.git (push)',
        'token\thttps://***@git.example.invalid/o/t.git (fetch)',
        'token\thttps://***@git.example.invalid/o/t.git (push)',
      ].sort()
    )
  })

  it('remote get_url strips it too', async () => {
    for (const [name, expected] of [
      ['origin', 'https://***@git.example.invalid/o/r.git\n'],
      ['at', 'https://***@git.example.invalid/o/a.git\n'],
      ['scp', '***@git.example.invalid:o/s.git\n'],
      ['scptoken', '***@git.example.invalid:o/k.git\n'],
    ] as const) {
      const out = await tool.execute({
        directory: 'r',
        subcommand: 'remote',
        options: ['get_url'],
        revisions: [name],
      })
      expect({ content: out.content, is_error: out.is_error }).toEqual({
        content: expected,
        is_error: false,
      })
    }
  })

  it('remote output past the buffer is cut at a line and stripped (N03)', async () => {
    const repo = path.join(fx.root, 'many')
    makeRepo(repo, 'a.txt', 'a\n')
    // About 1.5 MiB of `remote -v`: past git_read's 1 MiB buffer.
    const remotes = Array.from(
      { length: 9000 },
      (_, i) => `[remote "r${i}"]\n\turl = ${SECRET}@git.example.invalid:o/r${i}.git\n`
    ).join('')
    fs.appendFileSync(path.join(repo, '.git', 'config'), remotes)
    const out = await tool.execute({ directory: 'many', subcommand: 'remote' })
    expect(out.is_error).toBe(false)
    expect(out.content.endsWith(`\n${GIT_READ_TRUNCATED_LINE}`)).toBe(true)
    expect(out.content).toContain('r0\t***@git.example.invalid:o/r0.git (fetch)')
    expect(out.content).not.toContain(SECRET)
    expect(out.content).not.toMatch(/fixture-r/)
  })

  it('an overflow that stops inside a credential returns no part of it (R3)', async () => {
    // git's output cut at the buffer inside the last line's user field,
    // before the `@` that marks it as one.
    const cutInside: GitSpawn = (git, argv, options) =>
      argv.includes('remote')
        ? Promise.resolve({
            exitCode: null,
            stdout: `r0\thttps://***@h.example.invalid/r0 (fetch)\nr1\tdeploy:${SECRET}`,
            stderr: '',
            outcome: 'overflow' as const,
          })
        : spawnGit(git, argv, options)
    const cutTool = new GitReadTool({
      root: fx.root,
      gitPath: requireGit(),
      timeoutMs: 20_000,
      verifyCallerRoot: false,
      spawn: cutInside,
    })
    const out = await cutTool.execute({ directory: 'r', subcommand: 'remote' })
    expect(out).toMatchObject({ is_error: false })
    expect(out.content).toBe(
      `r0\thttps://***@h.example.invalid/r0 (fetch)\n${GIT_READ_TRUNCATED_LINE}`
    )
    expect(out.content).not.toContain(SECRET.slice(0, 8))
  })

  it('withoutUrlCredentials strips scp-form and scheme userinfo (N03)', () => {
    expect(withoutUrlCredentials(`${SECRET}@host.example.invalid:o/r.git`)).toBe(
      '***@host.example.invalid:o/r.git'
    )
    expect(withoutUrlCredentials(`r\tu:${SECRET}@h.example.invalid:o/r.git (push)`)).toBe(
      'r\t***@h.example.invalid:o/r.git (push)'
    )
    expect(withoutUrlCredentials(`a\thttps://u:${SECRET}@h/r\nb\tu@h:r (fetch)`)).toBe(
      'a\thttps://***@h/r\nb\t***@h:r (fetch)'
    )
  })

  it('withoutUrlCredentials leaves a URL with no userinfo unchanged', () => {
    for (const text of [
      'https://git.example.invalid/o/r.git',
      'file:///srv/r.git',
      'plain text @ here',
      'r\t/srv/user@host/r.git (fetch)',
      'r\thttps://h.example.invalid/@scope/r.git (fetch)',
    ]) {
      expect(withoutUrlCredentials(text)).toBe(text)
    }
    expect(withoutUrlCredentials('ssh://git@h/r https://a:b@h/r')).toBe(
      'ssh://***@h/r https://***@h/r'
    )
  })
})
