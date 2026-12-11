/**
 * P2–P4: discovery, the object store and the repository-link walk. Git
 * follows every file under `.git`, so a link (or a hard link) there can make
 * it read outside the workspace. Each row has a control: real git under
 * git_read's environment reading or echoing the outside bytes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawn } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { checkGitReadParams } from '../definition'
import { GIT_READ_LINK_WALK_BUDGET, runPreflight, walkRepositoryLinks } from '../preflight'
import { spawnGit } from '../runner'
import {
  type Fixture,
  controlGit,
  gitw,
  makeFixture,
  makeRepo,
  params,
  requireGit,
} from './gitFixtures'

let fx: Fixture
let gitPath: string
let outsideObjects: string
let packedBlob: string
let packName: string
let looseBlob: string
let looseSource: string
let secretLine: string
let counter = 0

async function verdict(repoDir: string, subcommand = 'status'): Promise<string> {
  const result = await runPreflight({
    root: fx.root,
    verifyCallerRoot: false,
    gitPath,
    params: params({ subcommand, directory: path.relative(fx.root, repoDir) }),
    timeoutMs: 10_000,
    spawn: spawnGit,
  })
  return result.kind === 'refused' ? result.category : result.kind
}

function freshRepo(): string {
  const dir = path.join(fx.root, `r${++counter}`)
  makeRepo(dir, 'x', 'WITNESS\n')
  return dir
}

function catLeaks(repoDir: string, blob: string): boolean {
  return controlGit(fx.root, repoDir, 'cat-file', '-p', blob).out.includes('SECRET-OBJ')
}

function linkPack(storeDir: string): void {
  fs.mkdirSync(path.join(storeDir, 'pack'), { recursive: true })
  for (const ext of ['.pack', '.idx']) {
    const name = packName.replace('.pack', ext)
    fs.symlinkSync(path.join(outsideObjects, 'pack', name), path.join(storeDir, 'pack', name))
  }
}

function linkLoose(storeDir: string): void {
  const dir = path.join(storeDir, looseBlob.slice(0, 2))
  fs.mkdirSync(dir, { recursive: true })
  fs.symlinkSync(looseSource, path.join(dir, looseBlob.slice(2)))
}

beforeAll(() => {
  gitPath = requireGit()
  fx = makeFixture()
  const outsideRepo = path.join(fx.outside, 'packed')
  packedBlob = makeRepo(outsideRepo, 's', 'SECRET-OBJ packed\n')
  gitw(outsideRepo, 'gc', '-q')
  outsideObjects = fs.realpathSync(path.join(outsideRepo, '.git', 'objects'))
  packName = fs.readdirSync(path.join(outsideObjects, 'pack')).find(f => f.endsWith('.pack'))!
  const looseRepo = path.join(fx.outside, 'loose')
  looseBlob = makeRepo(looseRepo, 's', 'SECRET-OBJ loose\n')
  looseSource = path.join(looseRepo, '.git', 'objects', looseBlob.slice(0, 2), looseBlob.slice(2))
  secretLine = path.join(fx.outside, 'secret-line.txt')
  fs.writeFileSync(secretLine, 'SECRET-LINE-0123456789abcdef\n')
})

afterAll(() => fx?.cleanup())

describe('git_read repository links (P2–P4)', () => {
  it('a plain repository passes', async () => {
    expect(await verdict(freshRepo())).toBe('ok')
  })

  it('.git/objects linked outside is refused', async () => {
    const repo = freshRepo()
    fs.renameSync(path.join(repo, '.git', 'objects'), path.join(repo, '.git', 'objects.orig'))
    fs.symlinkSync(outsideObjects, path.join(repo, '.git', 'objects'))
    expect(catLeaks(repo, packedBlob)).toBe(true)
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('a pack linked outside is refused', async () => {
    const repo = freshRepo()
    linkPack(path.join(repo, '.git', 'objects'))
    expect(catLeaks(repo, packedBlob)).toBe(true)
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('a loose object linked outside is refused', async () => {
    const repo = freshRepo()
    linkLoose(path.join(repo, '.git', 'objects'))
    expect(catLeaks(repo, looseBlob)).toBe(true)
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('packed-refs linked to an outside file is refused', async () => {
    const repo = freshRepo()
    fs.symlinkSync(secretLine, path.join(repo, '.git', 'packed-refs'))
    expect(controlGit(fx.root, repo, 'for-each-ref').out).toContain('SECRET-LINE')
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('HEAD linked outside is refused as outside (git itself does not resolve it)', async () => {
    const repo = freshRepo()
    fs.rmSync(path.join(repo, '.git', 'HEAD'))
    fs.symlinkSync(secretLine, path.join(repo, '.git', 'HEAD'))
    expect(controlGit(fx.root, repo, 'status').status).not.toBe(0)
    // A repository git cannot resolve answers as one that resolves outside.
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('a link inside the root is accepted', async () => {
    const repo = freshRepo()
    fs.symlinkSync(path.join(repo, '.git', 'description'), path.join(repo, '.git', 'desc-link'))
    expect(await verdict(repo)).toBe('ok')
  })

  it('a link from git state to a workspace file is refused; hooks may link into the workspace (N05)', async () => {
    const repo = freshRepo()
    const notes = path.join(fx.root, `notes${counter}.txt`)
    fs.writeFileSync(notes, 'FIRST-FIXTURE-LINE\nSECOND-FIXTURE-LINE\n')
    fs.mkdirSync(path.join(repo, '.git', 'rebase-merge'))
    fs.symlinkSync(notes, path.join(repo, '.git', 'rebase-merge', 'head-name'))
    // Control: status prints the linked file as the branch being rebased.
    expect(controlGit(fx.root, repo, 'status').out).toContain('SECOND-FIXTURE-LINE')
    expect(await verdict(repo)).toBe('repository_link')
    // The same through a linked directory.
    const dirRepo = freshRepo()
    const stateDir = path.join(fx.root, `state${counter}`)
    fs.mkdirSync(stateDir)
    fs.copyFileSync(notes, path.join(stateDir, 'head-name'))
    fs.symlinkSync(stateDir, path.join(dirRepo, '.git', 'rebase-merge'))
    expect(controlGit(fx.root, dirRepo, 'status').out).toContain('SECOND-FIXTURE-LINE')
    expect(await verdict(dirRepo)).toBe('repository_link')
    // An alternates entry does not widen where git state may link: neither
    // the directory holding the file nor the workspace root itself.
    for (const nominated of [path.dirname(notes), fx.root]) {
      const altRepo = freshRepo()
      fs.mkdirSync(path.join(altRepo, '.git', 'rebase-merge'))
      fs.symlinkSync(notes, path.join(altRepo, '.git', 'rebase-merge', 'head-name'))
      fs.writeFileSync(
        path.join(altRepo, '.git', 'objects', 'info', 'alternates'),
        `${nominated}\n`
      )
      expect(controlGit(fx.root, altRepo, 'status').out).toContain('SECOND-FIXTURE-LINE')
      expect(await verdict(altRepo)).toBe('repository_link')
    }
    // git_read never runs hooks: a hooks directory linked into the worktree runs.
    const hooksRepo = freshRepo()
    fs.mkdirSync(path.join(hooksRepo, 'githooks'))
    fs.rmSync(path.join(hooksRepo, '.git', 'hooks'), { recursive: true, force: true })
    fs.symlinkSync(path.join(hooksRepo, 'githooks'), path.join(hooksRepo, '.git', 'hooks'))
    expect(await verdict(hooksRepo)).toBe('ok')
  })

  it('a link from git state into a hooks directory is refused, at any depth and in a linked worktree (SEC-1)', async () => {
    const notes = path.join(fx.root, `notes-h${++counter}.txt`)
    fs.writeFileSync(notes, 'FIRST-FIXTURE-LINE\nSECOND-FIXTURE-LINE\n')
    // Links under hooks are confined, not walked: reached as rebase-merge, a
    // hooks link to a workspace file is printed by status.
    for (const sub of ['', 'sub']) {
      const repo = freshRepo()
      const hooks = path.join(repo, '.git', 'hooks', sub)
      fs.mkdirSync(hooks, { recursive: true })
      fs.symlinkSync(notes, path.join(hooks, 'head-name'))
      fs.symlinkSync(hooks, path.join(repo, '.git', 'rebase-merge'))
      expect(controlGit(fx.root, repo, 'status').out).toContain('SECOND-FIXTURE-LINE')
      expect(await verdict(repo)).toBe('repository_link')
    }
    // A linked worktree's git dir has a hooks directory of its own.
    const main = freshRepo()
    const wt = path.join(fx.root, `wt-h${counter}`)
    gitw(main, 'worktree', 'add', '-q', wt)
    const wtGitDir = path.join(main, '.git', 'worktrees', path.basename(wt))
    fs.mkdirSync(path.join(wtGitDir, 'hooks'))
    fs.symlinkSync(notes, path.join(wtGitDir, 'hooks', 'head-name'))
    fs.symlinkSync('hooks', path.join(wtGitDir, 'rebase-merge'))
    expect(controlGit(fx.root, wt, 'status').out).toContain('SECOND-FIXTURE-LINE')
    expect(await verdict(wt)).toBe('repository_link')
    // A per-worktree ref directory linked above that hooks directory: refs
    // take any name, so a ref under it reads a hooks link, and rev-parse
    // prints the linked file's first line.
    const idLine = path.join(fx.root, `id-h${counter}.txt`)
    fs.writeFileSync(idLine, `${'0123456789abcdef'.repeat(2)}01234567\nrest\n`)
    const hookName = path.join('ab', 'c'.repeat(38))
    fs.mkdirSync(path.join(wtGitDir, 'hooks', 'ab'))
    fs.symlinkSync(idLine, path.join(wtGitDir, 'hooks', hookName))
    fs.rmSync(path.join(wtGitDir, 'rebase-merge'))
    fs.mkdirSync(path.join(wtGitDir, 'refs', 'worktree'), { recursive: true })
    fs.symlinkSync('../..', path.join(wtGitDir, 'refs', 'worktree', 'up'))
    expect(
      controlGit(fx.root, wt, 'rev-parse', `refs/worktree/up/hooks/${hookName}`, '--').out
    ).toContain('0123456789abcdef0123456789abcdef01234567')
    expect(await verdict(wt)).toBe('repository_link')
    // A git dir inside hooks would have its own links exempt.
    const moved = freshRepo()
    const movedWt = path.join(fx.root, `wt-m${counter}`)
    gitw(moved, 'worktree', 'add', '-q', movedWt)
    const admin = path.join(moved, '.git', 'hooks', 'wt')
    fs.renameSync(path.join(moved, '.git', 'worktrees', path.basename(movedWt)), admin)
    fs.writeFileSync(path.join(movedWt, '.git'), `gitdir: ${admin}\n`)
    fs.mkdirSync(path.join(admin, 'rebase-merge'))
    fs.symlinkSync(notes, path.join(admin, 'rebase-merge', 'head-name'))
    expect(await verdict(movedWt)).toBe('repository_link')
    // A hook that links into the workspace still runs.
    const hookRepo = freshRepo()
    fs.writeFileSync(path.join(hookRepo, 'pre-commit.sh'), '#!/bin/sh\n')
    fs.symlinkSync(
      path.join(hookRepo, 'pre-commit.sh'),
      path.join(hookRepo, '.git', 'hooks', 'pre-commit')
    )
    expect(await verdict(hookRepo)).toBe('ok')
  })

  it('a second hard link is exempt only under a store name and never behind a link (SEC-2)', async () => {
    const notes = path.join(fx.root, `notes-s${++counter}.txt`)
    fs.writeFileSync(notes, 'FIRST-FIXTURE-LINE\nSECOND-FIXTURE-LINE\n')
    const leaks = (repo: string): boolean =>
      controlGit(fx.root, repo, 'status').out.includes('SECOND-FIXTURE-LINE')
    const looseName = path.join('ab', 'c'.repeat(38))
    // A hard link under objects/, read through a linked rebase-merge.
    const linkedDir = freshRepo()
    fs.mkdirSync(path.join(linkedDir, '.git', 'objects', 'zz'))
    fs.linkSync(notes, path.join(linkedDir, '.git', 'objects', 'zz', 'head-name'))
    fs.symlinkSync('objects/zz', path.join(linkedDir, '.git', 'rebase-merge'))
    expect(leaks(linkedDir)).toBe(true)
    expect(await verdict(linkedDir)).toBe('directory_outside_workspace')
    // A planted submodule store.
    const planted = freshRepo()
    const module = path.join(planted, '.git', 'modules', 'x')
    fs.mkdirSync(path.join(module, 'objects', 'zz'), { recursive: true })
    fs.writeFileSync(path.join(module, 'HEAD'), 'ref: refs/heads/main\n')
    fs.linkSync(notes, path.join(module, 'objects', 'zz', 'head-name'))
    fs.symlinkSync(path.join(module, 'objects', 'zz'), path.join(planted, '.git', 'rebase-merge'))
    expect(leaks(planted)).toBe(true)
    expect(await verdict(planted)).toBe('directory_outside_workspace')
    // A name git writes in a store, read through a link from git state, or
    // through a link inside the store that a linked rebase-merge reaches.
    const named = freshRepo()
    const loose = path.join(named, '.git', 'objects', looseName)
    fs.mkdirSync(path.dirname(loose), { recursive: true })
    fs.linkSync(notes, loose)
    fs.mkdirSync(path.join(named, '.git', 'rebase-merge'))
    fs.symlinkSync(loose, path.join(named, '.git', 'rebase-merge', 'head-name'))
    expect(leaks(named)).toBe(true)
    expect(await verdict(named)).toBe('directory_outside_workspace')
    const inStore = freshRepo()
    fs.mkdirSync(path.join(inStore, '.git', 'objects', 'ab'))
    fs.mkdirSync(path.join(inStore, '.git', 'objects', 'zz'))
    fs.linkSync(notes, path.join(inStore, '.git', 'objects', looseName))
    fs.symlinkSync(
      path.join('..', looseName),
      path.join(inStore, '.git', 'objects', 'zz', 'head-name')
    )
    fs.symlinkSync('objects/zz', path.join(inStore, '.git', 'rebase-merge'))
    expect(leaks(inStore)).toBe(true)
    expect(await verdict(inStore)).toBe('directory_outside_workspace')
  })

  it('git state never reaches an object store, by a link or by where a store sits (SEC-2)', async () => {
    const notes = path.join(fx.root, `notes-p${++counter}.txt`)
    fs.writeFileSync(notes, 'FIRST-FIXTURE-LINE\nSECOND-FIXTURE-LINE\n')
    const idLine = path.join(fx.root, `id-p${counter}.txt`)
    const id = `${'0123456789abcdef'.repeat(2)}01234567`
    fs.writeFileSync(idLine, `${id}\nrest\n`)
    const looseName = path.join('ab', 'c'.repeat(38))
    const leaks = (repo: string): boolean =>
      controlGit(fx.root, repo, 'status').out.includes('SECOND-FIXTURE-LINE')
    // Refs take any name, and rev-parse prints a ref file's first line.
    const printsId = (repo: string, ref: string): boolean =>
      controlGit(fx.root, repo, 'rev-parse', ref, '--').out.includes(id)
    const alternate = (repo: string, store: string): void =>
      fs.writeFileSync(path.join(repo, '.git', 'objects', 'info', 'alternates'), `${store}\n`)
    // An alternates entry naming a state directory or the git dir, with a
    // hard-linked state file, or with a state file linked to a store name.
    for (const nominated of ['rebase-merge', '']) {
      const repo = freshRepo()
      fs.mkdirSync(path.join(repo, '.git', 'rebase-merge'))
      fs.linkSync(notes, path.join(repo, '.git', 'rebase-merge', 'head-name'))
      alternate(repo, path.join(repo, '.git', nominated))
      expect(leaks(repo)).toBe(true)
      expect(await verdict(repo)).toBe('repository_link')
    }
    const linkedState = freshRepo()
    fs.mkdirSync(path.join(linkedState, '.git', 'objects', 'ab'))
    fs.linkSync(notes, path.join(linkedState, '.git', 'objects', looseName))
    fs.mkdirSync(path.join(linkedState, '.git', 'rebase-merge'))
    fs.symlinkSync(
      path.join('..', 'objects', looseName),
      path.join(linkedState, '.git', 'rebase-merge', 'head-name')
    )
    alternate(linkedState, path.join(linkedState, '.git', 'rebase-merge'))
    expect(leaks(linkedState)).toBe(true)
    expect(await verdict(linkedState)).toBe('repository_link')
    // An alternates entry naming a ref directory: a store name is a ref name.
    const refStore = freshRepo()
    fs.mkdirSync(path.join(refStore, '.git', 'refs', 'heads', 'ab'))
    fs.linkSync(idLine, path.join(refStore, '.git', 'refs', 'heads', looseName))
    alternate(refStore, path.join(refStore, '.git', 'refs', 'heads'))
    expect(printsId(refStore, `refs/heads/${looseName}`)).toBe(true)
    expect(await verdict(refStore)).toBe('repository_link')
    // The primary store linked onto a ref directory.
    const primary = freshRepo()
    const heads = path.join(primary, '.git', 'refs', 'heads')
    fs.cpSync(path.join(primary, '.git', 'objects'), heads, { recursive: true })
    fs.rmSync(path.join(primary, '.git', 'objects'), { recursive: true })
    fs.symlinkSync(heads, path.join(primary, '.git', 'objects'))
    fs.mkdirSync(path.join(heads, 'ab'), { recursive: true })
    fs.linkSync(idLine, path.join(heads, looseName))
    expect(printsId(primary, `refs/heads/${looseName}`)).toBe(true)
    expect(await verdict(primary)).toBe('repository_link')
    // A ref directory linked into the store, or above a submodule store.
    const intoStore = freshRepo()
    fs.mkdirSync(path.join(intoStore, '.git', 'objects', 'ab'))
    fs.linkSync(idLine, path.join(intoStore, '.git', 'objects', looseName))
    fs.symlinkSync('../../objects/ab', path.join(intoStore, '.git', 'refs', 'heads', 'ab'))
    expect(printsId(intoStore, `refs/heads/${looseName}`)).toBe(true)
    expect(await verdict(intoStore)).toBe('repository_link')
    const aboveStore = freshRepo()
    const module = path.join(aboveStore, '.git', 'modules', 'x')
    fs.mkdirSync(path.join(module, 'objects', 'ab'), { recursive: true })
    fs.writeFileSync(path.join(module, 'HEAD'), 'ref: refs/heads/main\n')
    fs.linkSync(idLine, path.join(module, 'objects', looseName))
    fs.symlinkSync('../../modules/x', path.join(aboveStore, '.git', 'refs', 'heads', 'up'))
    expect(printsId(aboveStore, `refs/heads/up/objects/${looseName}`)).toBe(true)
    expect(await verdict(aboveStore)).toBe('repository_link')
    // Two repositories that list each other's store: the primary store comes
    // back as an alternate of itself, and it is not misplaced.
    const left = freshRepo()
    const right = freshRepo()
    alternate(left, path.join(right, '.git', 'objects'))
    alternate(right, path.join(left, '.git', 'objects'))
    expect(controlGit(fx.root, left, 'status').status).toBe(0)
    expect(await verdict(left)).toBe('ok')
  })

  it('a revision named under hooks, objects or modules is refused: git reads it as a file in the git dir (SEC-1, SEC-2)', async () => {
    const idLine = path.join(fx.root, `id-r${++counter}.txt`)
    const id = `${'0123456789abcdef'.repeat(2)}01234567`
    fs.writeFileSync(idLine, `${id}\nrest\n`)
    const idHard = path.join(fx.root, `id-r${counter}-hard.txt`)
    fs.writeFileSync(idHard, `${id}\nrest\n`)
    const repo = freshRepo()
    const looseName = `ab/${'c'.repeat(38)}`
    fs.symlinkSync(idLine, path.join(repo, '.git', 'hooks', 'x'))
    fs.mkdirSync(path.join(repo, '.git', 'objects', 'ab'))
    fs.linkSync(idHard, path.join(repo, '.git', 'objects', looseName))
    const wt = path.join(fx.root, `wt-r${counter}`)
    gitw(repo, 'worktree', 'add', '-q', wt)
    const wtId = path.basename(wt)
    fs.mkdirSync(path.join(repo, '.git', 'worktrees', wtId, 'hooks'))
    fs.symlinkSync(idLine, path.join(repo, '.git', 'worktrees', wtId, 'hooks', 'y'))
    // From the worktree the walk accepts all three: hooks links, and a hard
    // link under a store name that no link reaches.
    expect(await verdict(wt)).toBe('ok')
    // Git opens <git dir>/<name> before refs/<name>, so rev-parse prints the
    // first line of the file.
    const names = ['hooks/x', `objects/${looseName}`, `worktrees/${wtId}/hooks/y`, 'HEAD..hooks/x']
    for (const name of names) {
      expect(controlGit(fx.root, wt, 'rev-parse', name, '--').out).toContain(id)
    }
    const refused = { ok: false, category: 'bad_revision' }
    for (const name of [...names, 'HOOKS/x', 'main-worktree/hooks/x', 'modules/x/objects/ab']) {
      expect(checkGitReadParams({ subcommand: 'rev_parse', revisions: [name] })).toMatchObject(
        refused
      )
    }
    expect(checkGitReadParams({ subcommand: 'branch', contains: 'hooks/x' })).toMatchObject(refused)
    expect(checkGitReadParams({ subcommand: 'tag', merged: 'objects/ab' })).toMatchObject(refused)
    // A ref there, named in full, and another worktree's HEAD still run.
    for (const name of ['refs/heads/hooks/x', `worktrees/${wtId}/HEAD`]) {
      expect(checkGitReadParams({ subcommand: 'rev_parse', revisions: [name] }).ok).toBe(true)
    }
  })

  it('a link into protected state is refused', async () => {
    const repo = freshRepo()
    const state = path.join(fx.root, '.clerum-state')
    fs.mkdirSync(state, { recursive: true })
    fs.writeFileSync(path.join(state, 'tok.txt'), 'NEEDLE\n')
    fs.symlinkSync(path.join(state, 'tok.txt'), path.join(repo, '.git', 'state-link'))
    expect(await verdict(repo)).toBe('directory_protected')
  })

  it('a dangling link is refused', async () => {
    const repo = freshRepo()
    fs.symlinkSync(path.join(fx.root, 'nowhere'), path.join(repo, '.git', 'dangling'))
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('an inside alternate store whose pack links outside is refused', async () => {
    const repo = freshRepo()
    const store = path.join(fx.root, `store${counter}`, 'objects')
    fs.mkdirSync(store, { recursive: true })
    linkPack(store)
    fs.mkdirSync(path.join(repo, '.git', 'objects', 'info'), { recursive: true })
    fs.writeFileSync(
      path.join(repo, '.git', 'objects', 'info', 'alternates'),
      `${fs.realpathSync(store)}\n`
    )
    expect(catLeaks(repo, packedBlob)).toBe(true)
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('an inside alternate store whose loose object links outside is refused', async () => {
    const repo = freshRepo()
    const store = path.join(fx.root, `store${counter}`, 'objects')
    fs.mkdirSync(store, { recursive: true })
    linkLoose(store)
    fs.mkdirSync(path.join(repo, '.git', 'objects', 'info'), { recursive: true })
    fs.writeFileSync(
      path.join(repo, '.git', 'objects', 'info', 'alternates'),
      `${fs.realpathSync(store)}\n`
    )
    expect(catLeaks(repo, looseBlob)).toBe(true)
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('objects linked to an inside directory holding an outside pack link is refused', async () => {
    const repo = freshRepo()
    const store = path.join(fx.root, `objstore${counter}`)
    fs.cpSync(path.join(repo, '.git', 'objects'), store, { recursive: true })
    linkPack(store)
    fs.rmSync(path.join(repo, '.git', 'objects'), { recursive: true })
    fs.symlinkSync(store, path.join(repo, '.git', 'objects'))
    expect(catLeaks(repo, packedBlob)).toBe(true)
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('objects/pack linked to an inside directory of outside links is refused', async () => {
    const repo = freshRepo()
    const packDir = path.join(fx.root, `packdir${counter}`)
    fs.mkdirSync(packDir)
    for (const ext of ['.pack', '.idx']) {
      const name = packName.replace('.pack', ext)
      fs.symlinkSync(path.join(outsideObjects, 'pack', name), path.join(packDir, name))
    }
    fs.rmSync(path.join(repo, '.git', 'objects', 'pack'), { recursive: true })
    fs.symlinkSync(packDir, path.join(repo, '.git', 'objects', 'pack'))
    expect(catLeaks(repo, packedBlob)).toBe(true)
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('a link cycle under .git is walked once', async () => {
    const repo = freshRepo()
    // Not above hooks or objects: a link there is refused (SEC-1).
    fs.symlinkSync(path.join(repo, '.git', 'info'), path.join(repo, '.git', 'info', 'loop'))
    expect(await verdict(repo)).toBe('ok')
  })

  it('a non-object file under .git with a second hard link is refused; a hard-linked loose object is not', async () => {
    const repo = freshRepo()
    const other = path.join(fx.outside, `config-copy${counter}`)
    fs.linkSync(path.join(repo, '.git', 'description'), other)
    expect(await verdict(repo)).toBe('directory_outside_workspace')
    fs.rmSync(other)

    const cloned = path.join(fx.root, `clone${counter}`)
    gitw(fx.root, 'clone', '-q', '--local', path.join(repo), cloned)
    const objectsDir = path.join(cloned, '.git', 'objects')
    const linked = fs
      .readdirSync(objectsDir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .some(entry => fs.statSync(path.join(entry.parentPath, entry.name)).nlink > 1)
    expect(linked).toBe(true)
    expect(await verdict(cloned)).toBe('ok')

    // A repacked source: the clone hard-links its packs, the multi-pack index
    // and its bitmap, and the commit-graph (and, from git 2.41, the packs'
    // reverse indexes, which git 2.39 does not write).
    gitw(repo, 'repack', '-q', '-a', '-d', '--write-midx', '-b')
    gitw(repo, 'commit-graph', 'write', '--reachable')
    const repacked = path.join(fx.root, `clone-p${counter}`)
    gitw(fx.root, 'clone', '-q', '--local', repo, repacked)
    const repackedObjects = path.join(repacked, '.git', 'objects')
    const linkedNames = fs
      .readdirSync(repackedObjects, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => path.join(entry.parentPath, entry.name))
      .filter(file => fs.statSync(file).nlink > 1)
      .map(file => path.relative(repackedObjects, file).replace(/[0-9a-f]{40,64}/, '<hash>'))
    expect(linkedNames).toEqual(
      expect.arrayContaining([
        'info/commit-graph',
        'pack/multi-pack-index',
        'pack/multi-pack-index-<hash>.bitmap',
        'pack/pack-<hash>.idx',
        'pack/pack-<hash>.pack',
      ])
    )
    expect(await verdict(repacked)).toBe('ok')
  })

  it('a hard link outside an object store is refused wherever an objects segment appears', async () => {
    // A repository that lives under a directory named objects.
    const nested = path.join(fx.root, 'objects', `r${++counter}`)
    makeRepo(nested, 'x', 'WITNESS\n')
    fs.linkSync(secretLine, path.join(nested, '.git', 'packed-refs'))
    expect(controlGit(fx.root, nested, 'for-each-ref').out).toContain('SECRET-LINE')
    expect(await verdict(nested)).toBe('directory_outside_workspace')
    // A non-store directory named objects inside .git.
    const repo = freshRepo()
    fs.mkdirSync(path.join(repo, '.git', 'refs', 'objects'))
    fs.linkSync(secretLine, path.join(repo, '.git', 'refs', 'objects', 'leak'))
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('a planted submodule dir with a linked objects adds no store', async () => {
    const repo = freshRepo()
    fs.linkSync(secretLine, path.join(repo, '.git', 'packed-refs'))
    const fake = path.join(repo, '.git', 'modules', 'x')
    fs.mkdirSync(fake, { recursive: true })
    fs.writeFileSync(path.join(fake, 'HEAD'), 'ref: refs/heads/main\n')
    // objects -> .git: as a store it would exempt every file under .git.
    fs.symlinkSync('../..', path.join(fake, 'objects'))
    expect(controlGit(fx.root, repo, 'for-each-ref').out).toContain('SECRET-LINE')
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('a linked .git/modules is not scanned; the link walk judges it', async () => {
    const repo = freshRepo()
    fs.symlinkSync(fx.outside, path.join(repo, '.git', 'modules'))
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('a core.worktree elsewhere in the workspace is refused for a call from the repository directory', async () => {
    const repo = freshRepo()
    const inner = path.join(fx.root, `inner${counter}`)
    fs.mkdirSync(path.join(repo, 'sub'), { recursive: true })
    fs.mkdirSync(path.join(inner, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'sub', 'a'), 'REPO-COPY-LINE\n')
    fs.writeFileSync(path.join(inner, 'sub', 'a'), 'INNER-COPY-LINE\n')
    gitw(repo, 'add', '-A')
    gitw(repo, 'commit', '-qm', 'sub')
    gitw(repo, 'config', 'core.worktree', inner)
    // Control: git reads the configured worktree, not the repository directory.
    expect(controlGit(fx.root, repo, 'grep', '-e', 'COPY-LINE').out).toContain('INNER-COPY-LINE')
    for (const subcommand of ['status', 'diff', 'ls_files', 'log']) {
      expect(await verdict(repo, subcommand)).toBe('not_a_repository')
    }
    // A submodule's own core.worktree is its toplevel: see the recursive clone row.
  })

  it('a recursive clone with submodules runs, in the superproject and inside the submodule', async () => {
    const child = freshRepo()
    const source = freshRepo()
    gitw(source, '-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', child, 'vendor/sub')
    gitw(source, 'commit', '-qm', 'sub')
    const clone = path.join(fx.root, `clone-rec${++counter}`)
    gitw(
      fx.root,
      '-c',
      'protocol.file.allow=always',
      'clone',
      '-q',
      '--recurse-submodules',
      source,
      clone
    )
    // The clone writes submodule.active, and the submodule's config core.worktree.
    expect(gitw(clone, 'config', '--local', '--get', 'submodule.active').trim()).toBe('.')
    expect(await verdict(clone)).toBe('ok')
    expect(await verdict(path.join(clone, 'vendor', 'sub'))).toBe('ok')
  })

  it('a submodule at a path named objects runs', async () => {
    const child = freshRepo()
    const parent = freshRepo()
    gitw(
      parent,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      '-q',
      'add',
      child,
      'vendor/objects'
    )
    gitw(parent, 'commit', '-qm', 'sub')
    expect(await verdict(parent)).toBe('ok')
  })

  it('a link to a file with a second hard link is refused', async () => {
    const repo = freshRepo()
    const linked = path.join(fx.root, `notes-link${counter}.txt`)
    fs.linkSync(secretLine, linked)
    fs.symlinkSync(linked, path.join(repo, '.git', 'packed-refs'))
    expect(controlGit(fx.root, repo, 'for-each-ref').out).toContain('SECRET-LINE')
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('worktree_list refuses a recorded worktree outside the root, absolute or relative; other calls run', async () => {
    const repo = freshRepo()
    const head = gitw(repo, 'rev-parse', 'HEAD').trim()
    const plant = (name: string, gitdir: string): void => {
      const admin = path.join(repo, '.git', 'worktrees', name)
      fs.mkdirSync(admin, { recursive: true })
      fs.writeFileSync(path.join(admin, 'HEAD'), `${head}\n`)
      fs.writeFileSync(path.join(admin, 'commondir'), '../..\n')
      fs.writeFileSync(path.join(admin, 'gitdir'), `${gitdir}\n`)
    }
    plant('probe', path.join(fx.outside, 'probe-target', '.git'))
    // Control: git lists the outside path, marked prunable when it is missing.
    expect(controlGit(fx.root, repo, 'worktree', 'list').out).toContain(
      path.join(fx.outside, 'probe-target')
    )
    expect(await verdict(repo, 'worktree_list')).toBe('directory_outside_workspace')
    // Other calls never stat recorded worktrees: a sibling worktree is legitimate.
    expect(await verdict(repo, 'status')).toBe('ok')
    expect(await verdict(repo, 'log')).toBe('ok')

    const relative = freshRepo()
    const relHead = gitw(relative, 'rev-parse', 'HEAD').trim()
    const admin = path.join(relative, '.git', 'worktrees', 'rel')
    fs.mkdirSync(admin, { recursive: true })
    fs.writeFileSync(path.join(admin, 'HEAD'), `${relHead}\n`)
    fs.writeFileSync(path.join(admin, 'commondir'), '../..\n')
    // Outside the root against any base git uses for a relative record (git
    // 2.39 prints it as it is; later versions resolve it from the admin dir).
    fs.writeFileSync(path.join(admin, 'gitdir'), `${'../'.repeat(24)}q/.git\n`)
    expect(await verdict(relative, 'worktree_list')).toBe('directory_outside_workspace')

    const clean = freshRepo()
    gitw(clean, 'worktree', 'add', '-q', '--detach', path.join(fx.root, `wt${counter}`))
    expect(await verdict(clean, 'worktree_list')).toBe('ok')
  })

  it('a repository path git prints that does not decode exactly is refused (N01)', async () => {
    // U+FFFD is what the decoder puts for bytes that are not UTF-8, so a
    // path holding it may not be the path git printed. Here only the git dir
    // git reports holds it: the call's directory is plain.
    const repo = freshRepo()
    const gitDir = path.join(fx.root, `g${counter}-\uFFFD`)
    fs.renameSync(path.join(repo, '.git'), gitDir)
    fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${gitDir}\n`)
    expect(controlGit(fx.root, repo, 'rev-parse', '--git-dir').out).toContain(gitDir)
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('worktree_list judges recorded worktrees without blocking the event loop (N02)', async () => {
    const repo = freshRepo()
    const admin = path.join(repo, '.git', 'worktrees', 'fifo')
    fs.mkdirSync(admin, { recursive: true })
    fs.writeFileSync(path.join(admin, 'HEAD'), `${gitw(repo, 'rev-parse', 'HEAD').trim()}\n`)
    fs.writeFileSync(path.join(admin, 'commondir'), '../..\n')
    const fifo = path.join(admin, 'gitdir')
    execFileSync('mkfifo', [fifo])
    // Opens the FIFO for writing after 3 s, so a reader blocked on it ends.
    const writer = spawn('sh', ['-c', 'sleep 3; printf "/nonexistent/.git\\n" > "$0"', fifo], {
      stdio: 'ignore',
    })
    let lag = 0
    let last = Date.now()
    const timer = setInterval(() => {
      const now = Date.now()
      lag = Math.max(lag, now - last)
      last = now
    }, 20)
    try {
      const result = await runPreflight({
        root: fx.root,
        verifyCallerRoot: false,
        gitPath,
        params: params({ subcommand: 'worktree_list', directory: path.relative(fx.root, repo) }),
        timeoutMs: 1000,
        spawn: spawnGit,
      })
      expect(result).toEqual({ kind: 'refused', category: 'timeout' })
    } finally {
      clearInterval(timer)
      writer.kill('SIGKILL')
      fs.rmSync(admin, { recursive: true, force: true })
    }
    expect(lag).toBeLessThan(500)
  })

  it('worktree_list judges the path git prints, not a trimmed reading of the record (N02)', async () => {
    const repo = freshRepo()
    const admin = path.join(repo, '.git', 'worktrees', 'nbsp')
    fs.mkdirSync(admin, { recursive: true })
    fs.writeFileSync(path.join(admin, 'HEAD'), `${gitw(repo, 'rev-parse', 'HEAD').trim()}\n`)
    fs.writeFileSync(path.join(admin, 'commondir'), '../..\n')
    // git trims ASCII whitespace only: it prints `lnk<NBSP>`, a link to an
    // outside directory. A Unicode trim read the inside directory `lnk`.
    const linked = path.join(fx.root, `lnk${counter}\u00A0`)
    fs.mkdirSync(path.join(fx.root, `lnk${counter}`))
    fs.mkdirSync(path.join(fx.outside, `nbsp${counter}`))
    fs.symlinkSync(path.join(fx.outside, `nbsp${counter}`), linked)
    fs.writeFileSync(path.join(admin, 'gitdir'), `${linked}\n`)
    expect(controlGit(fx.root, repo, 'worktree', 'list', '--porcelain').out).toContain(
      `worktree ${linked}\n`
    )
    expect(await verdict(repo, 'worktree_list')).toBe('directory_outside_workspace')
  })

  it('an entry or a resolved path that does not decode exactly is refused (N01)', async () => {
    // A name with U+FFFD may be the decoding of bytes that are not UTF-8:
    // lstat and realpath would then judge another entry than git opens.
    const named = freshRepo()
    fs.symlinkSync(
      path.join(named, '.git', 'description'),
      path.join(named, '.git', 'objects', 'pack', 'p\uFFFD.pack')
    )
    expect(await verdict(named)).toBe('directory_outside_workspace')
    // An alternate reached through a link whose realpath does not decode exactly.
    const viaLink = freshRepo()
    const store = path.join(fx.root, `st${counter}\uFFFD`, 'objects')
    fs.cpSync(path.join(viaLink, '.git', 'objects'), store, { recursive: true })
    fs.symlinkSync(path.dirname(store), path.join(fx.root, `alt${counter}`))
    fs.writeFileSync(
      path.join(viaLink, '.git', 'objects', 'info', 'alternates'),
      `${path.join(fx.root, `alt${counter}`, 'objects')}\n`
    )
    expect(await verdict(viaLink)).toBe('directory_outside_workspace')
    // A worktree git prints through a link whose realpath does not decode exactly.
    const listed = freshRepo()
    const target = path.join(fx.root, `wt${counter}\uFFFD`)
    fs.mkdirSync(target)
    fs.symlinkSync(target, path.join(fx.root, `wtl${counter}`))
    const admin = path.join(listed, '.git', 'worktrees', 'l')
    fs.mkdirSync(admin, { recursive: true })
    fs.writeFileSync(path.join(admin, 'HEAD'), `${gitw(listed, 'rev-parse', 'HEAD').trim()}\n`)
    fs.writeFileSync(path.join(admin, 'commondir'), '../..\n')
    fs.writeFileSync(path.join(admin, 'gitdir'), `${path.join(fx.root, `wtl${counter}`)}/.git\n`)
    expect(await verdict(listed, 'worktree_list')).toBe('directory_outside_workspace')
  })

  it('worktree_list lists the git dir the call is pinned to (N02)', async () => {
    // The checked git dir records an outside worktree; a gitfile swapped to a
    // clean git dir only while the preflight lists must not hide it.
    const repo = freshRepo()
    const checked = path.join(fx.root, `gA${counter}`)
    fs.renameSync(path.join(repo, '.git'), checked)
    fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${checked}\n`)
    const admin = path.join(checked, 'worktrees', 'probe')
    fs.mkdirSync(admin, { recursive: true })
    fs.writeFileSync(path.join(admin, 'HEAD'), `${gitw(repo, 'rev-parse', 'HEAD').trim()}\n`)
    fs.writeFileSync(path.join(admin, 'commondir'), '../..\n')
    fs.writeFileSync(path.join(admin, 'gitdir'), `${path.join(fx.outside, 'pinned-wt', '.git')}\n`)
    const clean = freshRepo()
    const swapping: typeof spawnGit = async (git, argv, options) => {
      if (!argv.includes('worktree')) return spawnGit(git, argv, options)
      fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${path.join(clean, '.git')}\n`)
      try {
        return await spawnGit(git, argv, options)
      } finally {
        fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${checked}\n`)
      }
    }
    const result = await runPreflight({
      root: fx.root,
      verifyCallerRoot: false,
      gitPath,
      params: params({ subcommand: 'worktree_list', directory: path.relative(fx.root, repo) }),
      timeoutMs: 10_000,
      spawn: swapping,
    })
    expect(result).toEqual({ kind: 'refused', category: 'directory_outside_workspace' })
  })

  it('a toplevel outside the root is refused by the toplevel check alone', async () => {
    const repo = freshRepo()
    const outsideTree = path.join(fx.outside, `tree${counter}`)
    fs.mkdirSync(outsideTree)
    fs.writeFileSync(path.join(outsideTree, 'outside-file.txt'), 'x\n')
    gitw(repo, 'config', 'core.worktree', outsideTree)
    expect(controlGit(fx.root, repo, 'status', '--porcelain').out).toContain('outside-file.txt')
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('a gitfile pointing outside is refused (commondir: p10)', async () => {
    const outsideRepo = path.join(fx.outside, `gitdir${counter}`)
    makeRepo(outsideRepo, 'x', 'OUT\n')
    const repo = path.join(fx.root, `gitfile${++counter}`)
    fs.mkdirSync(repo)
    fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${path.join(outsideRepo, '.git')}\n`)
    expect(await verdict(repo)).toBe('directory_outside_workspace')
  })

  it('the link walk stops at its entry budget', async () => {
    const repo = freshRepo()
    const gitDir = fs.realpathSync(path.join(repo, '.git'))
    await expect(walkRepositoryLinks([gitDir], fx.root, [], { budget: 5 })).rejects.toMatchObject({
      category: 'repository_too_large',
    })
    await expect(
      walkRepositoryLinks([gitDir], fx.root, [], { budget: 200_000 })
    ).resolves.toBeUndefined()
    expect(GIT_READ_LINK_WALK_BUDGET).toBe(200_000)
  })

  it('the link walk yields to the event loop between directory reads', async () => {
    const repo = freshRepo()
    const gitDir = fs.realpathSync(path.join(repo, '.git'))
    for (let i = 0; i < 300; i++)
      fs.mkdirSync(path.join(gitDir, 'many', `d${i}`), { recursive: true })
    const order: string[] = []
    setImmediate(() => order.push('other work'))
    await walkRepositoryLinks([gitDir], fx.root, []).then(() => order.push('walk done'))
    // A synchronous walk finished before any other callback could run.
    expect(order).toEqual(['other work', 'walk done'])
    fs.rmSync(path.join(gitDir, 'many'), { recursive: true, force: true })
  })

  it('the link walk stops with timeout past its deadline', async () => {
    const repo = freshRepo()
    const gitDir = fs.realpathSync(path.join(repo, '.git'))
    await expect(
      walkRepositoryLinks([gitDir], fx.root, [], { deadline: Date.now() - 1 })
    ).rejects.toMatchObject({ category: 'timeout' })
    await expect(
      walkRepositoryLinks([gitDir], fx.root, [], { deadline: Date.now() + 60_000 })
    ).resolves.toBeUndefined()
  })

  it('the preflight gives the link walk the deadline of the call (N09)', async () => {
    const repo = freshRepo()
    const gitDir = fs.realpathSync(path.join(repo, '.git'))
    for (let i = 0; i < 300; i++)
      fs.mkdirSync(path.join(gitDir, 'many', `d${i}`), { recursive: true })
    // A names-only log runs no other git under the call's timeout, so only
    // the walk can answer timeout here.
    const run = (timeoutMs: number) =>
      runPreflight({
        root: fx.root,
        verifyCallerRoot: false,
        gitPath,
        params: params({ subcommand: 'log', directory: path.relative(fx.root, repo) }),
        timeoutMs,
        spawn: spawnGit,
      })
    expect(await run(1)).toEqual({ kind: 'refused', category: 'timeout' })
    expect((await run(60_000)).kind).toBe('ok')
    fs.rmSync(path.join(gitDir, 'many'), { recursive: true, force: true })
  })

  it('a repository root configured through a symlink works', async () => {
    const linkedRoot = path.join(fx.base, 'ws-link')
    fs.symlinkSync(fx.root, linkedRoot)
    const repo = freshRepo()
    const result = await runPreflight({
      root: linkedRoot,
      verifyCallerRoot: false,
      gitPath,
      params: params({ subcommand: 'status', directory: path.relative(fx.root, repo) }),
      timeoutMs: 10_000,
      spawn: spawnGit,
    })
    expect(result).toMatchObject({ kind: 'ok', cwd: fs.realpathSync(repo) })
    expect(result.kind === 'ok' && result.env.GIT_CEILING_DIRECTORIES).toBe(fx.base)
  })

  it('a directory that does not exist, a file, or a protected directory is a bad path', async () => {
    const repo = freshRepo()
    const rel = path.relative(fx.root, repo)
    for (const directory of [`${rel}/missing`, `${rel}/x`]) {
      const result = await runPreflight({
        root: fx.root,
        verifyCallerRoot: false,
        gitPath,
        params: params({ subcommand: 'status', directory }),
        timeoutMs: 10_000,
        spawn: spawnGit,
      })
      expect(result).toEqual({ kind: 'refused', category: 'bad_path' })
    }
    const linkToState = path.join(fx.root, `state-dir-link${counter}`)
    fs.mkdirSync(path.join(fx.root, '.clerum-state'), { recursive: true })
    fs.symlinkSync(path.join(fx.root, '.clerum-state'), linkToState)
    const result = await runPreflight({
      root: fx.root,
      verifyCallerRoot: false,
      gitPath,
      params: params({ subcommand: 'status', directory: path.basename(linkToState) }),
      timeoutMs: 10_000,
      spawn: spawnGit,
    })
    expect(result).toEqual({ kind: 'refused', category: 'bad_path' })
  })

  it('a managed caller root that verifies runs git_read (the GFS Host path)', async () => {
    const callerRoot = path.join(fx.base, 'host', 'users', 'alice')
    fs.mkdirSync(callerRoot, { recursive: true })
    makeRepo(path.join(callerRoot, 'repo'), 'x', 'WITNESS\n')
    const result = await runPreflight({
      root: callerRoot,
      verifyCallerRoot: true,
      gitPath,
      params: params({ subcommand: 'status', directory: 'repo' }),
      timeoutMs: 10_000,
      spawn: spawnGit,
    })
    expect(result).toMatchObject({
      kind: 'ok',
      cwd: fs.realpathSync(path.join(callerRoot, 'repo')),
    })
  })

  it('blame of a tracked file missing from the worktree is path_missing', async () => {
    const repo = freshRepo()
    fs.rmSync(path.join(repo, 'x'))
    const result = await runPreflight({
      root: fx.root,
      verifyCallerRoot: false,
      gitPath,
      params: params({
        subcommand: 'blame',
        directory: path.relative(fx.root, repo),
        paths: ['x'],
      }),
      timeoutMs: 10_000,
      spawn: spawnGit,
    })
    expect(result).toEqual({ kind: 'refused', category: 'path_missing' })
  })

  it('a caller root that no longer verifies is root_unavailable', async () => {
    const result = await runPreflight({
      root: fx.root,
      verifyCallerRoot: true,
      gitPath,
      params: params({ subcommand: 'status' }),
      timeoutMs: 10_000,
      spawn: spawnGit,
    })
    expect(result).toEqual({ kind: 'refused', category: 'root_unavailable' })
  })
})
