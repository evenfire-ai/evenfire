/**
 * An identity file that cannot be read is not an empty one: the agent would
 * say it has no identity while the administrator sees it filled in. The files
 * here are real, on a real directory.
 */
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { logger } from '../../logger'
import { ScopedWorkspaceProvider } from '../scopedWorkspace'
import { WorkspaceService } from '../service'

describe('identity file states', () => {
  let root: string
  let dir: string
  let warn: MockInstance<typeof logger.warn>

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'identity-states-'))
    dir = path.join(root, 'workspace')
    await fs.mkdir(dir)
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.chmod(dir, 0o700)
    await fs.rm(root, { recursive: true, force: true })
  })

  const file = (name: string) => path.join(dir, name)
  const failures = () =>
    warn.mock.calls
      .filter(([, message]) => message === 'Identity file cannot be read')
      .map(([fields]) => fields)

  it('tells content, an empty file, a blank file and a missing file apart', async () => {
    await fs.writeFile(file('IDENTITY.md'), 'Support agent.\n')
    await fs.writeFile(file('SOUL.md'), '')
    await fs.writeFile(file('AGENTS.md'), ' \n\t\n')

    expect(await new WorkspaceService(dir).readIdentityFiles()).toEqual({
      identity: { content: 'Support agent.\n', state: 'content' },
      soul: { content: '', state: 'empty' },
      agents: { content: '', state: 'empty' },
      user: { content: '', state: 'missing' },
    })
    // None of those is a failure to report.
    expect(failures()).toEqual([])
  })

  it('reports files that cannot be read and logs only their name and the error code', async () => {
    await fs.writeFile(file('IDENTITY.md'), 'Support agent.')
    await fs.chmod(file('IDENTITY.md'), 0o000)
    await fs.mkdir(file('SOUL.md'))
    await fs.symlink('AGENTS.md', file('AGENTS.md'))
    await fs.writeFile(path.join(root, 'outside.md'), 'Not of this agent.')
    await fs.symlink(path.join(root, 'outside.md'), file('USER.md'))

    const unreadable = { content: '', state: 'unreadable' }
    expect(await new WorkspaceService(dir).readIdentityFiles()).toEqual({
      identity: unreadable,
      soul: unreadable,
      agents: unreadable,
      user: unreadable,
    })
    expect(failures()).toHaveLength(4)
    expect(failures()).toEqual(
      expect.arrayContaining([
        { component: 'Workspace', file: 'IDENTITY.md', errorCode: 'EACCES' },
        { component: 'Workspace', file: 'SOUL.md', errorCode: 'EISDIR' },
        { component: 'Workspace', file: 'AGENTS.md', errorCode: 'ELOOP' },
        { component: 'Workspace', file: 'USER.md', errorCode: 'PATH_REJECTED' },
      ])
    )
  })

  it('reports every file when the directory gives no permission', async () => {
    await fs.writeFile(file('IDENTITY.md'), 'Support agent.')
    await fs.chmod(dir, 0o000)

    const files = await new WorkspaceService(dir).readIdentityFiles()

    expect(Object.values(files).map(({ state }) => state)).toEqual(Array(4).fill('unreadable'))
    expect(failures()).toHaveLength(4)

    // The same service reads the file once the permission is back.
    await fs.chmod(dir, 0o700)
    expect((await new WorkspaceService(dir).readIdentityFiles()).identity.state).toBe('content')
  })

  it.each([
    ['the collective workspace', () => new WorkspaceService(dir)],
    [
      'the workspace of one person',
      () =>
        new ScopedWorkspaceProvider(dir).forSource({ sender: 'U0SENDER', channelType: 'slack' }),
    ],
  ])('the assembled prompt of %s comes with the states of the same read', async (_name, open) => {
    await fs.writeFile(file('IDENTITY.md'), 'Support agent.')
    await fs.writeFile(file('SOUL.md'), '')
    await fs.mkdir(file('AGENTS.md'))
    const readFile = vi.spyOn(WorkspaceService.prototype, 'readIdentityFiles')

    const { prompt, identityFiles } = await open().assembleSystemPrompt()

    expect(prompt).toContain('## Identity\n\nSupport agent.')
    expect(prompt).not.toContain('## Core Values')
    expect(prompt).not.toContain('## Agent Instructions')
    expect(identityFiles.identity.state).toBe('content')
    expect(identityFiles.soul.state).toBe('empty')
    expect(identityFiles.agents.state).toBe('unreadable')
    expect(identityFiles.user.state).toBe('missing')
    expect(readFile).toHaveBeenCalledTimes(1)
  })
})
