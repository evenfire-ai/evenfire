/**
 * The `git_read` preflight (design §2.3.5), run on every call before the
 * command: P0 caller root, P1 directory, P2 discovery, P3 object store, P5
 * alternates, P4 repository links, P6 configuration, P7 per-call content
 * checks. Any refusal returns a fixed category and runs no command.
 */
import * as fs from 'fs'
import * as path from 'path'
import { verifyManagedCallerRootPath } from '../../../workspace/callerRootBinding'
import { isProtectedRealPath, isProtectedWorkspacePath } from '../../../workspace/protectedPaths'
import { isWithinDirectory, validatePath } from '../pathValidation'
import type { GitReadParams } from './definition'
import { GIT_READ_FORCED_KEYS, gitReadEnv } from './env'
import { PEEL_SUBCOMMANDS, isContentCall, isRevisionPath } from './protectedContent'
import type { GitSpawn, GitSpawnResult } from './runner'

export type GitReadRefusalCategory =
  | 'root_unavailable'
  | 'bad_path'
  | 'path_missing'
  | 'not_a_repository'
  | 'directory_outside_workspace'
  | 'directory_protected'
  | 'alternates_unsupported'
  | 'alternates_unreadable'
  | 'repository_too_large'
  | 'preflight_failed'
  | 'config_runs_programs'
  | 'not_a_commit'
  | 'protected_history'
  | 'timeout'
  | 'worktree_link'
  | 'index_path_unsafe'
  | 'notes_history'
  | 'repository_link'

export class GitReadRefusal extends Error {
  /** `detail`: the failed step, for the log only (never returned to the model). */
  constructor(
    readonly category: GitReadRefusalCategory,
    readonly detail?: string
  ) {
    super(category)
    this.name = 'GitReadRefusal'
  }
}

/** Preflight git processes: discovery, config and peel checks. */
export const PREFLIGHT_TIMEOUT_MS = 3000
const PREFLIGHT_MAX_BUFFER = 1024 * 1024
/** The follow check lists every name in the walked history. */
const FOLLOW_CHECK_MAX_BUFFER = 8 * 1024 * 1024
export const GIT_READ_LINK_WALK_BUDGET = 200_000
const MAX_ALTERNATES_BYTES = 64 * 1024
const MAX_ALTERNATES_DEPTH = 5

/**
 * Local and worktree config keys that cannot make git run a program. Exact
 * keys after git's lower-casing of section and variable; `<n>` is any
 * subsection. `blame.ignorerevsfile` is deliberately absent.
 */
export const INERT_CONFIG_KEYS: ReadonlySet<string> = new Set([
  ...[
    'repositoryformatversion',
    'filemode',
    'bare',
    'logallrefupdates',
    'ignorecase',
    'precomposeunicode',
    'symlinks',
    'autocrlf',
    'eol',
    'safecrlf',
    'quotepath',
    'untrackedcache',
    'sparsecheckout',
    'sparsecheckoutcone',
    'abbrev',
    'compression',
    'preloadindex',
    'longpaths',
    'whitespace',
    'commentchar',
  ].map(name => `core.${name}`),
  'index.version',
  'index.sparse',
  ...[
    'url',
    'pushurl',
    'fetch',
    'push',
    'tagopt',
    'prune',
    'gh-resolved',
    'promisor',
    'partialclonefilter',
  ].map(name => `remote.<n>.${name}`),
  ...[
    'remote',
    'pushremote',
    'merge',
    'rebase',
    'description',
    'vscode-merge-base',
    'gh-merge-base',
  ].map(name => `branch.<n>.${name}`),
  'user.name',
  'user.email',
  'init.defaultbranch',
  'pull.rebase',
  'pull.ff',
  'push.default',
  'push.autosetupremote',
  'fetch.prune',
  'fetch.writecommitgraph',
  'color.ui',
  'extensions.objectformat',
  'extensions.worktreeconfig',
  'extensions.partialclone',
  'submodule.<n>.url',
  'submodule.<n>.active',
  // `clone --recurse-submodules` writes it.
  'submodule.active',
  // A submodule's own config; the toplevel it gives is confined by P2.
  'core.worktree',
  'lfs.repositoryformatversion',
  'status.showuntrackedfiles',
  'diff.algorithm',
  'diff.renames',
  'diff.colormoved',
  'merge.conflictstyle',
  'rerere.enabled',
  'feature.manyfiles',
  'maintenance.auto',
  'maintenance.strategy',
  'advice.detachedhead',
  'commit.gpgsign',
  'gpg.format',
])

/** Local keys git_read tolerates because the forced keys override them. */
const TOLERATED_LOCAL_KEYS: ReadonlySet<string> = new Set([
  'core.hookspath',
  'core.fsmonitor',
  'submodule.recurse',
  'status.submodulesummary',
])

export interface ConfigEntry {
  scope: string
  name: string
}

/**
 * Parses `git config --list --show-scope --name-only -z`: every field is
 * NUL-terminated, a scope and then a name. Returns null on any surprise.
 */
export function parseConfigListZ(output: string): ConfigEntry[] | null {
  if (output.length === 0) return []
  if (!output.endsWith('\0')) return null
  const fields = output.slice(0, -1).split('\0')
  if (fields.length % 2 !== 0) return null
  const entries: ConfigEntry[] = []
  for (let i = 0; i < fields.length; i += 2) {
    const scope = fields[i]
    const name = fields[i + 1]
    if (scope.length === 0 || name.length === 0 || /[\n\t]/.test(scope)) return null
    entries.push({ scope, name })
  }
  return entries
}

/**
 * The key as matched against `INERT_CONFIG_KEYS`: section and variable
 * lower-cased, any subsection replaced by `<n>`.
 */
function configKeyShape(name: string): string | null {
  const first = name.indexOf('.')
  const last = name.lastIndexOf('.')
  if (first <= 0 || last === name.length - 1) return null
  const section = name.slice(0, first).toLowerCase()
  const variable = name.slice(last + 1).toLowerCase()
  return first === last ? `${section}.${variable}` : `${section}.<n>.${variable}`
}

const FORCED_COMMAND_KEYS = GIT_READ_FORCED_KEYS.map(([key]) => key.toLowerCase()).sort()

/** P6 over parsed entries. */
export function checkConfigEntries(entries: readonly ConfigEntry[]): GitReadRefusalCategory | null {
  const command: string[] = []
  let runsPrograms = false
  for (const { scope, name } of entries) {
    if (scope === 'command') {
      command.push(name.toLowerCase())
      continue
    }
    if (scope !== 'local' && scope !== 'worktree') return 'preflight_failed'
    const shape = configKeyShape(name)
    if (shape === null) return 'preflight_failed'
    if (!INERT_CONFIG_KEYS.has(shape) && !TOLERATED_LOCAL_KEYS.has(shape)) runsPrograms = true
  }
  command.sort()
  if (
    command.length !== FORCED_COMMAND_KEYS.length ||
    command.some((key, i) => key !== FORCED_COMMAND_KEYS[i])
  ) {
    return 'preflight_failed'
  }
  return runsPrograms ? 'config_runs_programs' : null
}

function isInside(real: string, root: string): boolean {
  return real === root || isWithinDirectory(real, root)
}

/**
 * The path the kernel opens for `file`: each link is followed before the `..`
 * after it, as open(2) does, and as git sees the path. `fs.realpathSync`
 * collapses `..` in the text first, so with `lnk -> ../..` it judged
 * `lnk/../x` as the link's own sibling `x`, not as `x` beside the link's
 * target. Every confinement check resolves paths with this. The kernel's
 * answer is bytes: one that does not decode exactly is refused, since the
 * string would name another path when reused (a nested alternates file, the
 * call's `--git-dir`).
 */
function kernelPath(file: string): string {
  const real = fs.realpathSync.native(file)
  if (!decodesExactly(real)) throw new GitReadRefusal('directory_outside_workspace')
  return real
}

/** Whether `cwd` or a directory above it, up to the root, has a `.git` entry. */
function hasGitEntry(cwd: string, realRoot: string): boolean {
  for (let dir = cwd; isInside(dir, realRoot); dir = path.dirname(dir)) {
    try {
      fs.lstatSync(`${dir}/.git`)
      return true
    } catch {
      // No entry here; look one level up.
    }
    if (dir === realRoot) break
  }
  return false
}

/**
 * Whether a path decoded from git's bytes names exactly those bytes. UTF-8
 * decoding puts U+FFFD for bytes that are not UTF-8, so a string without it
 * re-encodes to the bytes git used, and the kernel opens git's path; a string
 * with it may name another file. The character itself is refused too: the
 * two cannot be told apart once decoded.
 */
export function decodesExactly(text: string): boolean {
  return !text.includes('\uFFFD')
}

/**
 * Reads a small regular file through one descriptor, opened without
 * following a final link and without blocking (a FIFO opens at once), and
 * judged by fstat of that descriptor, so a file swapped after an earlier
 * check is never read. Null when it is not a regular file of at most
 * `maxBytes`; open and read errors throw.
 */
function readRegularFile(file: string, maxBytes: number): Buffer | null {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > maxBytes) return null
    const buffer = Buffer.alloc(maxBytes + 1)
    let length = 0
    for (;;) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, length)
      if (read === 0) return buffer.subarray(0, length)
      length += read
      if (length > maxBytes) return null
    }
  } finally {
    fs.closeSync(fd)
  }
}

/** Inside the real root and not into protected state. */
function confine(real: string, realRoot: string): void {
  if (!isInside(real, realRoot)) throw new GitReadRefusal('directory_outside_workspace')
  if (isProtectedRealPath(real, realRoot)) throw new GitReadRefusal('directory_protected')
}

/**
 * P5: a superset of git's alternates reader. Every entry git could link is
 * resolved the way git resolves it and must be confined; anything git might
 * read differently (quoting, bytes that are not UTF-8, unusual whitespace,
 * depth, size) is refused rather than interpreted. Returns the accepted
 * alternate stores.
 */
export function checkAlternates(
  objectsReal: string,
  realRoot: string,
  depth = 0,
  accepted: Set<string> = new Set<string>()
): Set<string> {
  const file = path.join(objectsReal, 'info', 'alternates')
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(file)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return accepted
    throw new GitReadRefusal('alternates_unreadable')
  }
  if (!stat.isFile() || stat.size > MAX_ALTERNATES_BYTES) {
    throw new GitReadRefusal('alternates_unsupported')
  }
  let bytes: Buffer | null
  try {
    bytes = readRegularFile(file, MAX_ALTERNATES_BYTES)
  } catch {
    throw new GitReadRefusal('alternates_unreadable')
  }
  if (bytes === null) throw new GitReadRefusal('alternates_unsupported')
  // git opens each entry's bytes, so an entry is judged only when its string
  // names exactly those bytes.
  const entries: string[] = []
  for (const line of bytes.toString('utf8').split('\n')) {
    if (line === '' || line.startsWith('#')) continue
    if (line.startsWith('"') || !decodesExactly(line)) {
      throw new GitReadRefusal('alternates_unsupported')
    }
    if (/[\r\t\v\f]/.test(line) || line.trim() !== line) {
      throw new GitReadRefusal('alternates_unsupported')
    }
    entries.push(line)
  }
  if (entries.length === 0) return accepted
  if (depth > MAX_ALTERNATES_DEPTH) throw new GitReadRefusal('alternates_unsupported')
  for (const entry of entries) {
    // objectsReal is already a realpath, as git's relative base is.
    const joined = path.isAbsolute(entry) ? entry : `${objectsReal}/${entry}`
    let real: string
    try {
      real = kernelPath(joined)
    } catch {
      // A missing entry and an outside one get the same refusal: a different
      // answer would tell whether an outside path exists.
      throw new GitReadRefusal('directory_outside_workspace')
    }
    confine(real, realRoot)
    if (accepted.has(real)) continue
    accepted.add(real)
    checkAlternates(real, realRoot, depth + 1, accepted)
  }
  return accepted
}

/** A SHA-1 or SHA-256 object name in a store file name. */
const STORE_HASH = '[0-9a-f]{40}(?:[0-9a-f]{24})?'

/**
 * Names git writes in an object store, relative to the store: loose objects,
 * packs and the files beside them, the multi-pack index (single or
 * incremental) and the files git maintains under info/.
 */
const STORE_FILE = new RegExp(
  `^(?:${[
    '[0-9a-f]{2}/[0-9a-f]{38}(?:[0-9a-f]{24})?',
    `pack/pack-${STORE_HASH}\\.(?:pack|idx|rev|bitmap|keep|promisor|mtimes)`,
    `pack/multi-pack-index(?:-${STORE_HASH}\\.(?:bitmap|rev))?`,
    `pack/multi-pack-index\\.d/multi-pack-index-(?:chain|${STORE_HASH}\\.(?:midx|bitmap|rev))`,
    'info/(?:packs|commit-graph)',
    `info/commit-graphs/(?:commit-graph-chain|graph-${STORE_HASH}\\.graph)`,
  ].join('|')})$`
)

/**
 * P4: walks the git dir, the common dir and every object store with `lstat`.
 * Every symlink must resolve inside the root and not into protected state,
 * and then inside the repository's own directories (`repository_link`): git
 * prints some state files (`status` prints `rebase-merge/head-name`), so a
 * link to a workspace file would return it with no `file_read` rule applied.
 * Those directories are `linkRoots` (the git dir, the common dir and the
 * object store); a link inside an alternate store may also resolve inside
 * that store. An alternates entry, which the repository writes itself, never
 * widens where git state may link.
 * `hooks` is the exception: git_read never runs hooks, so a hooks link is
 * only confined and not walked. Git must then never reach hooks by another
 * name: a link from elsewhere that resolves into, onto or above a hooks
 * directory, or a git dir or store inside one, is refused (`repository_link`),
 * since git would read the unjudged hooks links as state (refs take any name
 * under `refs/`). `repository_link` is decided after the whole walk, so every
 * other refusal keeps its answer. Object stores are judged as store data,
 * so the same holds for them: a link from outside every store that resolves
 * into, onto or above a store is refused, except a git dir's own `objects`
 * entry linked onto its store (where a store may sit is checked before the
 * walk: `checkStorePlacement`). A link to a directory is walked by its
 * realpath. A file with more than one hard link is refused: its other names
 * are not visible. A store file under a name git writes there (`STORE_FILE`)
 * is exempt, since `git clone --local` links those, but never behind a link,
 * which gives it another name. One seen-set ends cycles; one budget bounds the
 * whole walk.
 *
 * The walk is asynchronous, one directory read at a time, so a large
 * repository does not block the event loop that serves every other
 * conversation; past `deadline` (epoch ms) it stops with `timeout`.
 */
export async function walkRepositoryLinks(
  dirs: readonly string[],
  realRoot: string,
  objectStores: readonly string[],
  options: { budget?: number; deadline?: number; linkRoots?: readonly string[] } = {}
): Promise<void> {
  const budget = options.budget ?? GIT_READ_LINK_WALK_BUDGET
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY
  const seen = new Set<string>()
  let entries = 0
  const roots = dirs.map(kernelPath)
  const linkRoots = (options.linkRoots ?? dirs).map(kernelPath)
  // Where a link at `file` may resolve: the repository's own directories, and
  // for a link inside an alternate store only, that store too.
  const allowedTargets = (file: string): readonly string[] => {
    if (linkRoots.some(root => isInside(file, root))) return linkRoots
    const store = roots.find(root => isInside(file, root))
    return store === undefined ? linkRoots : [...linkRoots, store]
  }
  const hookDirs = roots
    .filter(root => !objectStores.includes(root))
    .map(root => path.join(root, 'hooks'))
  const underHooks = (file: string): boolean => hookDirs.some(dir => isInside(file, dir))
  // Store files may be hard links (`git clone --local` links objects, packs
  // and objects/info), but only under a name git writes in a store: git may
  // read any other name there as state (an alternates entry can name a state
  // directory as a store, SEC-2).
  const storeFile = (real: string): boolean =>
    objectStores.some(
      store => isWithinDirectory(real, store) && STORE_FILE.test(path.relative(store, real))
    )
  const inStore = (file: string): boolean => objectStores.some(store => isInside(file, store))
  // A realpath at, inside or above `dir`.
  const reaches = (target: string, dir: string): boolean =>
    isInside(target, dir) || isWithinDirectory(dir, target)
  // A link from outside every store into, onto or above a store would give
  // store files a state name, and they are judged as store data (SEC-2). The
  // one exception is a git dir's own `objects` entry linked onto its store.
  const storeEntries = roots
    .filter(root => !objectStores.includes(root))
    .map(root => path.join(root, 'objects'))
  const storeExposedBy = (child: string, target: string): boolean =>
    !inStore(child) &&
    !(storeEntries.includes(child) && objectStores.includes(target)) &&
    objectStores.some(store => reaches(target, store))
  // `repository_link` is decided after the whole walk, so any other refusal
  // the walk finds keeps its answer whatever order the directories list in.
  let linkRefused = false
  const walk = async (dir: string): Promise<void> => {
    if (Date.now() > deadline) throw new GitReadRefusal('timeout')
    const real = kernelPath(dir)
    if (seen.has(real)) return
    seen.add(real)
    for (const dirent of await fs.promises.readdir(real, { withFileTypes: true })) {
      if (++entries > budget) throw new GitReadRefusal('repository_too_large')
      // A name that does not decode exactly would be judged as another entry.
      if (!decodesExactly(dirent.name)) throw new GitReadRefusal('directory_outside_workspace')
      const child = path.join(real, dirent.name)
      if (dirent.isSymbolicLink()) {
        let target: string
        try {
          target = kernelPath(child)
        } catch {
          // As for alternates: missing and outside answer alike.
          throw new GitReadRefusal('directory_outside_workspace')
        }
        confine(target, realRoot)
        if (underHooks(child)) continue
        const stat = await fs.promises.stat(target)
        if (stat.isDirectory()) await walk(target)
        else if (stat.nlink > 1) {
          // A link gives its target another name, which git may read as
          // state, so a store file's exemption never holds behind one (SEC-2).
          throw new GitReadRefusal('directory_outside_workspace')
        }
        // A link into or above hooks would give the links the walk only
        // confined a state name (a worktree's `refs/worktree/x -> ../..`, SEC-1).
        if (
          hookDirs.some(dir => reaches(target, dir)) ||
          storeExposedBy(child, target) ||
          !allowedTargets(child).some(root => isInside(target, root))
        ) {
          linkRefused = true
        }
      } else if (dirent.isDirectory()) {
        await walk(child)
      } else if (!storeFile(child) && (await fs.promises.lstat(child)).nlink > 1) {
        throw new GitReadRefusal('directory_outside_workspace')
      }
    }
  }
  for (const dir of dirs) await walk(dir)
  // A git dir or store inside hooks would have its own links exempt (SEC-1).
  if (linkRefused || roots.some(underHooks)) throw new GitReadRefusal('repository_link')
}

/**
 * P5b: no object store sits on git state. The walk judges store files as
 * store data, so a store at or above the git dir or the common dir, or an
 * alternate on a state directory (`.git/refs/heads`), would let git read a
 * store file by a state name (SEC-2). The primary store is `<common
 * dir>/objects` or outside the git dirs; an alternate inside the git dirs must
 * be inside the primary or a submodule store. Submodule stores are found only
 * as real `objects` directories under `<common dir>/modules`.
 */
export function checkStorePlacement(
  gitDirs: readonly string[],
  commonDir: string,
  objects: string,
  alternates: readonly string[],
  submoduleStores: readonly string[]
): void {
  const onGitState = (store: string): boolean => gitDirs.some(dir => isInside(store, dir))
  const misplaced =
    [objects, ...alternates, ...submoduleStores].some(store =>
      gitDirs.some(dir => isInside(dir, store))
    ) ||
    (onGitState(objects) && objects !== path.join(commonDir, 'objects')) ||
    alternates.some(
      store =>
        onGitState(store) &&
        ![objects, ...submoduleStores].some(owner => isWithinDirectory(store, owner))
    )
  if (misplaced) throw new GitReadRefusal('repository_link')
}

/** Directories the submodule store scan visits at most. */
const MAX_SUBMODULE_SCAN_DIRS = 10_000

/**
 * The object stores of submodule git dirs under `<common dir>/modules`: a real
 * directory holding a `HEAD` file and a real (not linked) `objects` directory,
 * at any depth (nested submodules). Their clones hard-link store files like a
 * local clone. Links are never followed: a linked `modules` or `objects` adds
 * no store, and the link walk then judges the link itself.
 */
export function submoduleObjectStores(commonDir: string): string[] {
  const stores: string[] = []
  let visited = 0
  const lstatOrNull = (file: string): fs.Stats | null => {
    try {
      return fs.lstatSync(file)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return null
      throw new GitReadRefusal('preflight_failed', `submodule_scan: ${code ?? 'error'}`)
    }
  }
  const visit = (dir: string, depth: number): void => {
    if (++visited > MAX_SUBMODULE_SCAN_DIRS) throw new GitReadRefusal('repository_too_large')
    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      throw new GitReadRefusal('preflight_failed', `submodule_scan: ${code ?? 'error'}`)
    }
    // A name that does not decode exactly would be scanned as another entry.
    if (!dirents.every(d => decodesExactly(d.name))) {
      throw new GitReadRefusal('directory_outside_workspace')
    }
    const gitDir = dirents.some(d => d.name === 'HEAD' && d.isFile())
    const objects = dirents.find(d => d.name === 'objects')
    if (gitDir && objects?.isDirectory()) stores.push(path.join(dir, 'objects'))
    if (depth >= 16) return
    for (const dirent of dirents) {
      // Inside a git dir, objects is its store; elsewhere it can be a
      // submodule named objects.
      if (!dirent.isDirectory() || (gitDir && dirent.name === 'objects')) continue
      visit(path.join(dir, dirent.name), depth + 1)
    }
  }
  const modules = path.join(commonDir, 'modules')
  const stat = lstatOrNull(modules)
  if (stat?.isDirectory()) visit(modules, 0)
  return stores
}

export interface PreflightContext {
  root: string
  verifyCallerRoot: boolean
  gitPath: string
  params: GitReadParams
  timeoutMs: number
  spawn: GitSpawn
  signal?: AbortSignal
}

export type PreflightResult =
  | {
      kind: 'ok'
      cwd: string
      env: Readonly<Record<string, string>>
      /** The git dir and worktree the checks confined; the call's git runs on them. */
      gitDir: string
      topLevel: string
    }
  /** `detail` names a `preflight_failed` step for the log; the model sees the category's text. */
  | { kind: 'refused'; category: GitReadRefusalCategory; detail?: string }
  /** A check git itself rejected: its stderr is the result, and nothing else runs. */
  | { kind: 'git_failed'; stderr: string }

function refusalOf(error: unknown): PreflightResult {
  if (!(error instanceof GitReadRefusal)) throw error
  return error.detail === undefined
    ? { kind: 'refused', category: error.category }
    : { kind: 'refused', category: error.category, detail: error.detail }
}

/** The log detail of a preflight step whose git did not exit cleanly. */
function stepDetail(step: string, result: GitSpawnResult): string {
  return result.outcome === 'exited'
    ? `${step}: exited ${result.exitCode}`
    : `${step}: ${result.outcome}`
}

/** A `preflight_failed` refusal naming the step (and git's outcome) for the log. */
function failedAt(step: string, result?: GitSpawnResult): PreflightResult {
  const detail = result === undefined ? step : stepDetail(step, result)
  return { kind: 'refused', category: 'preflight_failed', detail }
}

/** The endpoints of a revision word that must peel to a commit. */
export function peelEndpoints(revision: string): string[] {
  if (isRevisionPath(revision)) {
    const left = revision.slice(0, revision.indexOf(':'))
    return left === '' ? [] : [left]
  }
  const parts = revision.includes('...')
    ? revision.split('...')
    : revision.includes('..')
      ? revision.split('..')
      : [revision]
  return parts.map(part => (part.startsWith('^') ? part.slice(1) : part)).filter(Boolean)
}

/** `ls-files -z` output of a large repository. */
const WORKTREE_INDEX_MAX_BUFFER = 64 * 1024 * 1024

/**
 * True when an index entry names a path git's own tools refuse to write
 * (`verify_path`): absolute, or with an empty, ".", "..", or ".git" segment.
 * Such a name makes git open a file outside the worktree. A name that does
 * not decode exactly is refused too: the checks on it would judge another
 * name than the one git opens.
 */
export function hasUnsafeIndexName(lsFilesZ: string): boolean {
  return lsFilesZ
    .split('\0')
    .filter(entry => entry.length > 0)
    .some(
      entry =>
        !decodesExactly(entry) ||
        entry.startsWith('/') ||
        entry
          .split('/')
          .some(
            segment =>
              segment === '' ||
              segment === '.' ||
              segment === '..' ||
              segment.toLowerCase() === '.git'
          )
    )
}

/**
 * True when a leading directory of any tracked path is a link (or cannot be
 * checked) in the worktree. Each directory is checked once.
 */
export function hasLinkedLeadingDirectory(lsFilesZ: string, topLevel: string): boolean {
  const checked = new Set<string>()
  for (const entry of lsFilesZ.split('\0')) {
    const segments = entry.split('/')
    for (let depth = 1; depth < segments.length; depth++) {
      const dir = segments.slice(0, depth).join('/')
      if (checked.has(dir)) continue
      checked.add(dir)
      try {
        if (fs.lstatSync(path.join(topLevel, dir)).isSymbolicLink()) return true
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        // A deleted directory is not searched; anything else fails closed.
        if (code !== 'ENOENT' && code !== 'ENOTDIR') return true
      }
    }
  }
  return false
}

/**
 * Every name in `git log --name-status -z` output. With `-z` git prints names
 * raw; without it, a name with non-ASCII bytes, a quote or a backslash is
 * C-quoted and its protected segment would not be seen.
 */
function namesInStatusOutput(output: string): string[] {
  return output.split(/[\0\n]/).filter(token => token.length > 0)
}

/** A follow-check name that is protected, or that git still quoted (fail closed). */
function protectedOrQuoted(name: string): boolean {
  return name.startsWith('"') || isProtectedWorkspacePath(name)
}

/** More start commits than this is a repository git_read does not check. */
const MAX_WALK_STARTS = 50_000
/** Start commits per merge-base call: about 41 KiB of argv. */
const MERGE_BASE_BATCH = 1000

type Runner = (
  argv: readonly string[],
  options?: { timeoutMs?: number; maxBuffer?: number }
) => Promise<GitSpawnResult>

function lines(output: string): string[] {
  return output.split('\n').filter(line => line.length > 0)
}

/**
 * The commits a content call reads from: each revision expanded by git
 * itself (`rev-parse --revs-only` resolves `^!`, `^@`, ranges and reflog
 * selectors; a walk drops negative ends, diff keeps both), the left side of
 * `REV:PATH`, git's `--all` set without notes, and HEAD when there is no
 * revision.
 */
async function walkStarts(
  params: GitReadParams,
  run: Runner
): Promise<{ starts: string[] } | PreflightResult> {
  const starts: string[] = []
  if (params.revisions.length === 0) starts.push('HEAD')
  for (const revision of params.revisions) {
    if (isRevisionPath(revision)) {
      const left = revision.slice(0, revision.indexOf(':'))
      if (left !== '') starts.push(left)
      continue
    }
    const expanded = await run(['rev-parse', '--revs-only', '--end-of-options', revision])
    if (expanded.outcome === 'timeout') return { kind: 'refused', category: 'timeout' }
    if (expanded.outcome !== 'exited') return failedAt('revision_expand', expanded)
    if (expanded.exitCode !== 0) return { kind: 'git_failed', stderr: expanded.stderr }
    // diff reads both ends of a range; a walk drops the negative end.
    const ends = lines(expanded.stdout)
    starts.push(
      ...(params.subcommand === 'diff'
        ? ends.map(line => (line.startsWith('^') ? line.slice(1) : line))
        : ends.filter(line => !line.startsWith('^')))
    )
  }
  if (params.options.has('all')) {
    // git's own --all start set, as the call uses it: every ref but notes,
    // HEAD, and other worktrees' HEADs, with tags peeled to their commits.
    const all = await run(['rev-list', '--no-walk', '--exclude=refs/notes/*', '--all'], {
      maxBuffer: 64 * 1024 * 1024,
    })
    if (all.outcome === 'timeout') return { kind: 'refused', category: 'timeout' }
    if (all.outcome === 'overflow') return { kind: 'refused', category: 'repository_too_large' }
    if (all.outcome !== 'exited' || all.exitCode !== 0) return failedAt('all_refs', all)
    starts.push(...lines(all.stdout))
  }
  return { starts: [...new Set(starts)] }
}

/**
 * Refuses (`notes_history`) a content call whose walk shares a commit with
 * any notes ref's history. Notes history is normally its own root, so
 * `merge-base <notes tip> <starts...>` finds nothing; a shared commit means
 * the walk can reach a notes commit (over-refusing only when negative ends
 * would have excluded it). Nothing beyond one spawn without notes refs.
 */
async function checkNotesHistory(
  params: GitReadParams,
  run: Runner,
  timeoutMs: number
): Promise<PreflightResult | undefined> {
  const notes = await run(['for-each-ref', '--format=%(objectname)', 'refs/notes/'])
  if (notes.outcome === 'timeout') return { kind: 'refused', category: 'timeout' }
  if (notes.outcome !== 'exited' || notes.exitCode !== 0) return failedAt('notes_refs', notes)
  const tips = lines(notes.stdout)
  if (tips.length === 0) return undefined
  const walk = await walkStarts(params, run)
  if (!('starts' in walk)) return walk
  if (walk.starts.length === 0) return undefined
  if (walk.starts.length > MAX_WALK_STARTS) {
    return { kind: 'refused', category: 'repository_too_large' }
  }
  for (const tip of tips) {
    // Batches keep each argv well under ARG_MAX.
    for (let i = 0; i < walk.starts.length; i += MERGE_BASE_BATCH) {
      const batch = walk.starts.slice(i, i + MERGE_BASE_BATCH)
      const shared = await run(['merge-base', tip, ...batch], { timeoutMs })
      if (shared.outcome === 'timeout') return { kind: 'refused', category: 'timeout' }
      if (shared.outcome !== 'exited') return failedAt('notes_merge_base', shared)
      if (shared.exitCode === 0) return { kind: 'refused', category: 'notes_history' }
      // Exit 1: no common ancestor. Anything else (a start that is not a
      // commit) fails the call, as the command itself would.
      if (shared.exitCode !== 1) return { kind: 'git_failed', stderr: shared.stderr }
    }
  }
  return undefined
}

/**
 * Every worktree `git worktree list` prints must be inside the root: the call
 * prints each recorded path and marks a missing one, which would tell whether
 * an outside path exists. The paths come from git itself, run as a killable
 * child under the call's deadline on the git dir and worktree the call is
 * pinned to, so the preflight judges exactly what the call prints and never
 * opens git's worktree records itself.
 */
async function checkLinkedWorktrees(
  run: Runner,
  pinned: { gitDir: string; topLevel: string },
  realRoot: string,
  timeoutMs: number
): Promise<void> {
  const list = await run(
    [
      `--git-dir=${pinned.gitDir}`,
      `--work-tree=${pinned.topLevel}`,
      'worktree',
      'list',
      '--porcelain',
      '-z',
    ],
    { timeoutMs }
  )
  if (list.outcome === 'timeout') throw new GitReadRefusal('timeout')
  if (list.outcome === 'overflow') throw new GitReadRefusal('repository_too_large')
  if (list.outcome !== 'exited' || list.exitCode !== 0) {
    throw new GitReadRefusal('preflight_failed', stepDetail('worktree_list', list))
  }
  for (const field of list.stdout.split('\0')) {
    if (!field.startsWith('worktree ')) continue
    const printed = field.slice('worktree '.length)
    // git 2.39 prints a relative record as it is; it resolves against
    // different bases across git versions, so it is refused.
    if (!decodesExactly(printed) || !path.isAbsolute(printed)) {
      throw new GitReadRefusal('directory_outside_workspace')
    }
    // A `.` or `..` segment would make the lexical check below disagree with
    // the kernel for a missing path.
    const lexical = path.resolve(printed)
    if (lexical !== printed.replace(/\/+$/, '')) {
      throw new GitReadRefusal('directory_outside_workspace')
    }
    let real = lexical
    try {
      real = kernelPath(printed)
    } catch (error) {
      // A missing worktree is judged by its printed path; a resolved path
      // that does not decode exactly is refused.
      if (error instanceof GitReadRefusal) throw error
    }
    if (!isInside(lexical, realRoot) || !isInside(real, realRoot)) {
      throw new GitReadRefusal('directory_outside_workspace')
    }
  }
}

/** Runs the preflight; on `ok`, the command may run in `cwd` with `env`. */
export async function runPreflight(ctx: PreflightContext): Promise<PreflightResult> {
  let realRoot: string
  let cwd: string
  try {
    // P0. The caller root of a Host-owned GFS store must still verify.
    if (ctx.verifyCallerRoot && verifyManagedCallerRootPath(ctx.root) === undefined) {
      return { kind: 'refused', category: 'root_unavailable' }
    }
    realRoot = kernelPath(ctx.root)
  } catch {
    return { kind: 'refused', category: 'root_unavailable' }
  }

  // P1. The directory: validatePath's lexical and realpath rules, and a directory.
  const directory = validatePath(ctx.params.directory, ctx.root)
  if (!directory.valid) return { kind: 'refused', category: 'bad_path' }
  try {
    cwd = kernelPath(directory.resolved)
    if (!fs.statSync(cwd).isDirectory()) return { kind: 'refused', category: 'bad_path' }
  } catch {
    return { kind: 'refused', category: 'bad_path' }
  }
  // validatePath judges the text-resolved path; git runs in the kernel's.
  if (!isInside(cwd, realRoot)) return { kind: 'refused', category: 'directory_outside_workspace' }
  if (isProtectedRealPath(cwd, realRoot))
    return { kind: 'refused', category: 'directory_protected' }

  const env = gitReadEnv(path.dirname(realRoot))
  const run = (
    argv: readonly string[],
    options: { timeoutMs?: number; maxBuffer?: number } = {}
  ): Promise<GitSpawnResult> =>
    ctx.spawn(ctx.gitPath, argv, {
      cwd,
      env,
      timeoutMs: options.timeoutMs ?? PREFLIGHT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? PREFLIGHT_MAX_BUFFER,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })

  let topLevel: string
  let checkedGitDir: string
  try {
    // P2. Discovery, under the ceiling.
    const discovery = await run(['rev-parse', '--git-dir', '--git-common-dir', '--show-toplevel'])
    // A repository that git cannot resolve (a gitdir file or core.worktree
    // naming a missing path) answers as one that resolves outside, so the
    // refusal never tells whether an outside path exists. Without any .git
    // entry there is no repository to name a path.
    const unresolved = (): GitReadRefusalCategory =>
      hasGitEntry(cwd, realRoot) ? 'directory_outside_workspace' : 'not_a_repository'
    if (discovery.outcome !== 'exited' || discovery.exitCode !== 0) {
      return { kind: 'refused', category: unresolved() }
    }
    const lines = discovery.stdout.split('\n').filter(line => line.length > 0)
    if (lines.length !== 3) return { kind: 'refused', category: unresolved() }
    // A path that does not decode exactly may not be the one git uses.
    if (!lines.every(decodesExactly)) throw new GitReadRefusal('directory_outside_workspace')
    const [gitDir, commonDir, top] = lines.map(line => {
      try {
        // Joined as text, never normalized: the kernel resolves any `..`.
        return kernelPath(path.isAbsolute(line) ? line : `${cwd}/${line}`)
      } catch {
        throw new GitReadRefusal('directory_outside_workspace')
      }
    })
    for (const real of [gitDir, commonDir, top]) confine(real, realRoot)
    // The call's directory must be inside the worktree git reports. With a
    // core.worktree elsewhere, git reads that worktree, not the paths the
    // call names under its directory, which the guardrail and the blame
    // realpath check judge.
    if (!isInside(cwd, top)) throw new GitReadRefusal('not_a_repository')
    topLevel = top
    checkedGitDir = gitDir

    // P3. The object store.
    let objects: string
    try {
      objects = kernelPath(`${commonDir}/objects`)
    } catch {
      throw new GitReadRefusal('directory_outside_workspace')
    }
    confine(objects, realRoot)

    // P5, then P4 over every store P5 accepted.
    // Only worktree list stats the recorded paths; other calls never do.
    if (ctx.params.subcommand === 'worktree_list') {
      await checkLinkedWorktrees(run, { gitDir, topLevel: top }, realRoot, ctx.timeoutMs)
    }
    const alternates = [...checkAlternates(objects, realRoot)]
    const submoduleStores = submoduleObjectStores(commonDir)
    checkStorePlacement([gitDir, commonDir], commonDir, objects, alternates, submoduleStores)
    const stores = [objects, ...alternates, ...submoduleStores]
    await walkRepositoryLinks([gitDir, commonDir, ...stores], realRoot, stores, {
      deadline: Date.now() + ctx.timeoutMs,
      linkRoots: [gitDir, commonDir, objects],
    })
  } catch (error) {
    return refusalOf(error)
  }

  // P6. Configuration.
  const config = await run(['config', '--list', '--show-scope', '--name-only', '-z'])
  if (config.outcome !== 'exited' || config.exitCode !== 0) return failedAt('config_list', config)
  const entries = parseConfigListZ(config.stdout)
  if (entries === null) return failedAt('config_parse')
  const configProblem = checkConfigEntries(entries)
  if (configProblem === 'preflight_failed') return failedAt('config_entries')
  if (configProblem) return { kind: 'refused', category: configProblem }

  // P7. Per-call content checks.
  const params = ctx.params

  // Calls that open worktree files by index name: status, a grep with no
  // revision, and a diff that is not --cached with at most one revision.
  // The index is repository state and can be written by hand, so its names
  // must be ones git itself would write (no absolute path, no empty, ".",
  // ".." or ".git" segment). A worktree grep also opens files through a
  // tracked directory replaced by a link, outside the workspace or into
  // protected state, so it is refused when any leading directory is a link.
  const readsWorktree =
    params.subcommand === 'status' ||
    (params.subcommand === 'grep' && params.revisions.length === 0) ||
    (params.subcommand === 'diff' && !params.options.has('cached') && params.revisions.length <= 1)
  if (readsWorktree) {
    const index = await run(['ls-files', '-z', '--full-name', '--', ':/'], {
      timeoutMs: ctx.timeoutMs,
      maxBuffer: WORKTREE_INDEX_MAX_BUFFER,
    })
    if (index.outcome === 'timeout') return { kind: 'refused', category: 'timeout' }
    if (index.outcome === 'overflow') return { kind: 'refused', category: 'repository_too_large' }
    if (index.outcome !== 'exited' || index.exitCode !== 0) return failedAt('worktree_index', index)
    if (hasUnsafeIndexName(index.stdout)) return { kind: 'refused', category: 'index_path_unsafe' }
    if (params.subcommand === 'grep' && hasLinkedLeadingDirectory(index.stdout, topLevel)) {
      return { kind: 'refused', category: 'worktree_link' }
    }
  }
  if (params.subcommand === 'blame') {
    const file = validatePath(path.posix.join(params.directory, params.paths[0]), ctx.root)
    if (!file.valid) return { kind: 'refused', category: 'bad_path' }
    try {
      const real = kernelPath(file.resolved)
      if (!isInside(real, realRoot) || isProtectedRealPath(real, realRoot)) {
        return { kind: 'refused', category: 'bad_path' }
      }
    } catch {
      return { kind: 'refused', category: 'path_missing' }
    }
  }

  if (PEEL_SUBCOMMANDS.has(params.subcommand)) {
    for (const revision of params.revisions) {
      for (const endpoint of peelEndpoints(revision)) {
        const peel = await run([
          'rev-parse',
          '--verify',
          '-q',
          '--end-of-options',
          `${endpoint}^{commit}`,
        ])
        if (peel.outcome === 'timeout') return { kind: 'refused', category: 'timeout' }
        if (peel.outcome !== 'exited' || peel.exitCode !== 0) {
          return { kind: 'refused', category: 'not_a_commit' }
        }
      }
    }
  }

  // Notes history is not read: a notes commit's tree holds note blobs under
  // commit-id paths, which no exclusion matches. A content call is refused
  // when the history it would walk shares any commit with notes history.
  if (isContentCall(params)) {
    const notesCheck = await checkNotesHistory(params, run, ctx.timeoutMs)
    if (notesCheck) return notesCheck
  }

  if (params.subcommand === 'log' && params.options.has('follow') && isContentCall(params)) {
    const check = await run(
      [
        'log',
        '--follow',
        '--name-status',
        '-z',
        '--format=',
        '--no-textconv',
        '--no-ext-diff',
        ...(params.options.has('all') ? ['--all'] : []),
        ...(params.since !== undefined ? [`--since=${params.since}`] : []),
        ...(params.until !== undefined ? [`--until=${params.until}`] : []),
        ...(params.author !== undefined ? [`--author=${params.author}`] : []),
        ...(params.grep !== undefined ? [`--grep=${params.grep}`] : []),
        '--end-of-options',
        ...params.revisions,
        '--',
        params.paths[0],
      ],
      { timeoutMs: ctx.timeoutMs, maxBuffer: FOLLOW_CHECK_MAX_BUFFER }
    )
    if (check.outcome === 'timeout') return { kind: 'refused', category: 'timeout' }
    if (check.outcome !== 'exited') return failedAt('follow_check', check)
    if (check.exitCode !== 0) return { kind: 'git_failed', stderr: check.stderr }
    if (namesInStatusOutput(check.stdout).some(protectedOrQuoted)) {
      return { kind: 'refused', category: 'protected_history' }
    }
  }

  return { kind: 'ok', cwd, env, gitDir: checkedGitDir, topLevel }
}
