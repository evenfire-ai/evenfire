/**
 * The typed-git redirect: in auto mode, a typed read-only `git` shell command
 * that would be classified or carded gets a fixed result telling the model to
 * use `git_read` instead. Nothing runs. Each distinct command text is
 * redirected once per task; sending the same text again takes today's path.
 */
import { Counter, register } from 'prom-client'
import {
  type GitReadOption,
  type GitReadSubcommand,
  checkGitReadParams,
} from '../tools/gitRead/definition'

/** The fixed result of a redirected call. */
export const GIT_REDIRECT_TEXT =
  'Not run. In auto approval mode, git_read lists repository state (status, log, branches, tags, refs) without asking. Call git_read with the equivalent subcommand and options. To run this exact command in the shell instead, send it again; the user may be asked to approve it.'

/** Subcommands whose output is file content: git_read cards them in auto. */
const CONTENT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'show',
  'diff',
  'grep',
  'blame',
  'cat-file',
])

/**
 * A `git log` argument that adds file content: a patch, a word diff, a
 * context size, a pickaxe, a line-range log or a combined diff. A short
 * option bundle counts when it holds one of those letters.
 */
function logContentArg(arg: string): boolean {
  if (
    /^--(patch|notes|show-notes|unified|word-diff|color-words|pickaxe|cc$|diff-merges|full-diff|ext-diff|textconv|raw$)/.test(
      arg
    )
  ) {
    return true
  }
  // A format with %N prints notes, which can be made from any blob.
  if (/^--(format|pretty)=.*%N/.test(arg)) return true
  if (arg.startsWith('-') && !arg.startsWith('--')) {
    return /[puUSGLcm]/.test(arg.slice(1).replace(/^\d+/, ''))
  }
  return false
}

const READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status',
  'log',
  'show',
  'diff',
  'blame',
  'grep',
  'rev-parse',
  'ls-files',
  'ls-tree',
  'describe',
  'shortlog',
  'rev-list',
  'merge-base',
  'cat-file',
  'for-each-ref',
])

/** `branch` options that only list refs. */
const BRANCH_LIST_FLAGS: ReadonlySet<string> = new Set([
  '-a',
  '-r',
  '-v',
  '-vv',
  '--all',
  '--list',
  '-l',
  '--show-current',
  '--remotes',
  '--verbose',
])
/** `tag` options that only list refs (`tag -v` verifies, which runs gpg). */
const TAG_LIST_FLAGS: ReadonlySet<string> = new Set(['--list', '-l'])
/** List filters that take a value as the next word. */
const LIST_FILTERS: ReadonlySet<string> = new Set(['--contains', '--merged', '--no-merged'])

function listsRefsOnly(args: readonly string[], flags: ReadonlySet<string>): boolean {
  let listMode = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (flags.has(arg)) {
      if (arg === '--list' || arg === '-l') listMode = true
      continue
    }
    if (LIST_FILTERS.has(arg)) {
      if (i + 1 >= args.length) return false
      i++
      listMode = true
      continue
    }
    if (/^--sort=/.test(arg)) continue
    if (/^--(?:contains|merged|no-merged)=/.test(arg)) {
      listMode = true
      continue
    }
    if (arg.startsWith('-')) return false
    // A name without list mode creates a branch or tag.
    if (!listMode) return false
  }
  return true
}

function readOnly(subcommand: string, args: readonly string[]): boolean {
  // `--output=<file>` writes a file on diff, log and show.
  if (args.some(arg => arg.startsWith('--output'))) return false
  if (READ_ONLY_SUBCOMMANDS.has(subcommand)) return true
  switch (subcommand) {
    case 'stash':
    case 'worktree':
      return args.length === 1 && args[0] === 'list'
    case 'reflog':
      return args.length === 0 || args[0] === 'show' || /^-n?\d*$/.test(args[0])
    case 'remote':
      return (
        args.length === 0 ||
        (args.length === 1 && (args[0] === '-v' || args[0] === '--verbose')) ||
        args[0] === 'get-url'
      )
    case 'branch':
      return listsRefsOnly(args, BRANCH_LIST_FLAGS)
    case 'tag':
      return listsRefsOnly(args, TAG_LIST_FLAGS)
    default:
      return false
  }
}

type ValuedField =
  | 'max_count'
  | 'since'
  | 'until'
  | 'author'
  | 'grep'
  | 'format'
  | 'sort'
  | 'contains'
  | 'merged'

/**
 * How a typed names-only command maps to git_read's parameters. Only the
 * mapping lives here: whether git_read takes the result (option per
 * subcommand, sort and format values, counts, how many revisions or
 * patterns) is decided by git_read's own `checkGitReadParams`.
 */
interface TypedSurface {
  /** git_read's subcommand. */
  subcommand: GitReadSubcommand
  /** Flags that stand alone, and the git_read option each sets (null: none). */
  flags?: Readonly<Record<string, GitReadOption | null>>
  /** Flags with a value, as `--name=value` or with the next word. */
  valued?: Readonly<Record<string, ValuedField>>
  /** `--name=` prefixes whose remainder is the value. */
  prefixed?: Readonly<Record<string, ValuedField>>
  /** Short-option bundle letters (`-sb`) and the option each sets. */
  bundle?: Readonly<Record<string, GitReadOption>>
  /** `-N` and `-nN` set `max_count`. */
  counts?: boolean
  /** Where words that are not flags go; everything after `--` is a path. */
  words: 'paths' | 'revisions' | 'pattern' | 'revision_then_paths'
  /** A leading word the typed form needs and git_read does not (`stash list`). */
  verb?: string
  /**
   * Flags git_read always applies (`rev-list --count`, `shortlog -s -n`),
   * each naming the marks it sets: a typed command is git_read's only when
   * it sets every mark in `requires`.
   */
  marks?: Readonly<Record<string, readonly string[]>>
  requires?: readonly string[]
}

const LOG_VALUES: Readonly<Record<string, ValuedField>> = {
  '-n': 'max_count',
  '--max-count': 'max_count',
  '--since': 'since',
  '--after': 'since',
  '--until': 'until',
  '--before': 'until',
  '--author': 'author',
  '--grep': 'grep',
  '--format': 'format',
}
const REF_LIST_VALUES: Readonly<Record<string, ValuedField>> = {
  '--contains': 'contains',
  '--merged': 'merged',
  '--sort': 'sort',
}

const TYPED_SURFACES: Readonly<Record<string, TypedSurface>> = {
  status: {
    subcommand: 'status',
    flags: {
      '-s': 'short',
      '--short': 'short',
      '-b': 'branch',
      '--branch': 'branch',
      '--porcelain': 'porcelain',
      '--porcelain=v1': 'porcelain',
    },
    bundle: { s: 'short', b: 'branch' },
    words: 'paths',
  },
  log: {
    subcommand: 'log',
    flags: {
      '--oneline': 'oneline',
      '--stat': 'stat',
      '--name-only': 'name_only',
      '--name-status': 'name_status',
      '--graph': 'graph',
      '--all': 'all',
      '--follow': 'follow',
    },
    valued: LOG_VALUES,
    prefixed: { '--pretty=format:': 'format', '--pretty=tformat:': 'format' },
    counts: true,
    words: 'revisions',
  },
  'rev-parse': {
    subcommand: 'rev_parse',
    flags: { '--abbrev-ref': 'abbrev_ref', '--show-toplevel': 'show_toplevel' },
    words: 'revisions',
  },
  'ls-files': { subcommand: 'ls_files', words: 'paths' },
  'ls-tree': {
    subcommand: 'ls_tree',
    flags: { '-r': 'recursive', '--name-only': 'name_only' },
    words: 'revision_then_paths',
  },
  describe: {
    subcommand: 'describe',
    flags: { '--tags': 'tags', '--always': 'always' },
    words: 'revisions',
  },
  shortlog: {
    subcommand: 'shortlog',
    marks: {
      '-s': ['s'],
      '--summary': ['s'],
      '-n': ['n'],
      '--numbered': ['n'],
      '-sn': ['s', 'n'],
      '-ns': ['s', 'n'],
    },
    requires: ['s', 'n'],
    words: 'revisions',
  },
  'rev-list': {
    subcommand: 'rev_list',
    flags: { '--all': 'all' },
    marks: { '--count': ['count'] },
    requires: ['count'],
    words: 'revisions',
  },
  'merge-base': { subcommand: 'merge_base', words: 'revisions' },
  'for-each-ref': {
    subcommand: 'for_each_ref',
    valued: { '--sort': 'sort', '--format': 'format', '--count': 'max_count' },
    words: 'pattern',
  },
  stash: { subcommand: 'stash_list', verb: 'list', words: 'revisions' },
  worktree: { subcommand: 'worktree_list', verb: 'list', words: 'revisions' },
  reflog: {
    subcommand: 'reflog',
    valued: { '-n': 'max_count' },
    counts: true,
    words: 'revisions',
  },
  remote: {
    subcommand: 'remote',
    flags: { '-v': 'verbose', '--verbose': 'verbose', 'get-url': 'get_url' },
    words: 'revisions',
  },
  branch: {
    subcommand: 'branch',
    flags: {
      '-a': 'all',
      '--all': 'all',
      '-r': 'remotes',
      '--remotes': 'remotes',
      '-v': 'verbose',
      '-vv': 'verbose',
      '--verbose': 'verbose',
      '--show-current': 'show_current',
      '--list': null,
      '-l': null,
    },
    valued: REF_LIST_VALUES,
    words: 'pattern',
  },
  tag: {
    subcommand: 'tag',
    flags: { '--list': null, '-l': null },
    valued: REF_LIST_VALUES,
    words: 'pattern',
  },
}

/**
 * git_read's parameters for a typed names-only command, or null when a word
 * has no git_read counterpart. git_read's validation then judges them.
 */
function typedGitReadParams(
  subcommand: string,
  args: readonly string[],
  directory: string
): Record<string, unknown> | null {
  const surface = TYPED_SURFACES[subcommand]
  if (surface === undefined) return null
  const words = surface.verb !== undefined && args[0] === surface.verb ? args.slice(1) : args
  const options = new Set<GitReadOption>()
  const fields: Partial<Record<ValuedField, string>> = {}
  const free: string[] = []
  const paths: string[] = []
  const marked = new Set<string>()
  const setField = (field: ValuedField, value: string): boolean => {
    if (fields[field] !== undefined) return false
    fields[field] = value
    return true
  }
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (word === '--') {
      paths.push(...words.slice(i + 1))
      break
    }
    const marks = surface.marks?.[word]
    if (marks !== undefined) {
      for (const mark of marks) marked.add(mark)
      continue
    }
    const flag = surface.flags?.[word]
    if (flag !== undefined) {
      if (flag !== null) options.add(flag)
      continue
    }
    if (!word.startsWith('-')) {
      // `reflog show` is reflog.
      if (!(subcommand === 'reflog' && i === 0 && word === 'show')) free.push(word)
      continue
    }
    const prefix = Object.keys(surface.prefixed ?? {}).find(p => word.startsWith(p))
    if (prefix !== undefined) {
      if (!setField(surface.prefixed![prefix], word.slice(prefix.length))) return null
      continue
    }
    const equals = word.indexOf('=')
    const name = equals < 0 ? word : word.slice(0, equals)
    const field = surface.valued?.[name]
    if (field !== undefined) {
      const value = equals < 0 ? words[++i] : word.slice(equals + 1)
      if (value === undefined || !setField(field, value)) return null
      continue
    }
    const count = surface.counts ? /^-n?(\d+)$/.exec(word) : null
    if (count) {
      if (!setField('max_count', count[1])) return null
      continue
    }
    const letters = surface.bundle && /^-[a-z]+$/.test(word) ? [...word.slice(1)] : []
    if (letters.length > 0 && letters.every(letter => surface.bundle![letter] !== undefined)) {
      for (const letter of letters) options.add(surface.bundle![letter])
      continue
    }
    return null
  }
  if (surface.requires?.some(mark => !marked.has(mark))) return null
  const raw: Record<string, unknown> = { subcommand: surface.subcommand, directory }
  if (options.size > 0) raw.options = [...options]
  for (const [field, value] of Object.entries(fields)) {
    raw[field] = field === 'max_count' ? (/^\d+$/.test(value) ? Number(value) : value) : value
  }
  switch (surface.words) {
    case 'paths':
      paths.unshift(...free)
      break
    case 'revisions':
      if (free.length > 0) raw.revisions = free
      break
    case 'pattern':
      if (free.length > 1) return null
      if (free.length === 1) raw.pattern = free[0]
      break
    case 'revision_then_paths':
      if (free.length > 0) raw.revisions = [free[0]]
      paths.unshift(...free.slice(1))
      break
  }
  if (paths.length > 0) raw.paths = paths
  return raw
}

/** Whether git_read can run a names-only typed command with these arguments. */
function expressible(subcommand: string, args: readonly string[], directory: string): boolean {
  const raw = typedGitReadParams(subcommand, args, directory)
  return raw !== null && checkGitReadParams(raw).ok
}

/**
 * The directory a typed command runs in, as git_read's workspace-relative
 * `directory`, or null when git_read could not take it: an absolute path, a
 * `..` segment, a leading `~` (the shell expands it), quoting or escaping
 * (the shell would rewrite it), or anything git_read's own rule refuses.
 */
function workspaceDirectory(parts: readonly string[]): string | null {
  if (parts.length === 0) return '.'
  if (parts.some(part => part.startsWith('~') || /['"\\]/.test(part))) return null
  const directory = parts.join('/')
  return checkGitReadParams({ subcommand: 'status', directory }).ok ? directory : null
}

/**
 * Matches a typed read-only git command: at most one leading `cd DIR &&`, then
 * `git`, optionally `-C DIR` or `--no-pager` (repeatable), then a read-only
 * subcommand. None of `;`, `|`, `$`, backtick, `<`, `>` or a newline anywhere,
 * and no `&` other than the one after `cd DIR`.
 */
export function matchTypedGitRead(command: string): {
  subcommand: string
  content: boolean
  expressible: boolean
  /** git_read's `directory` for the command, or null when it has none. */
  directory: string | null
} | null {
  if (/[;|$`<>\n\r]/.test(command)) return null
  let rest = command.trim()
  const cd = /^cd\s+([^\s&]+)\s*&&\s*/.exec(rest)
  const directories: string[] = []
  if (cd) {
    rest = rest.slice(cd[0].length)
    directories.push(cd[1])
  }
  if (rest.includes('&')) return null
  const words = rest.split(/\s+/)
  if (words[0] !== 'git') return null
  let i = 1
  while (i < words.length) {
    if (words[i] === '--no-pager') {
      i += 1
    } else if (words[i] === '-C' && i + 1 < words.length) {
      directories.push(words[i + 1])
      i += 2
    } else {
      break
    }
  }
  const subcommand = words[i]
  if (subcommand === undefined || subcommand.startsWith('-')) return null
  const args = words.slice(i + 1)
  if (!readOnly(subcommand, args)) return null
  const content =
    CONTENT_SUBCOMMANDS.has(subcommand) ||
    ((subcommand === 'log' || subcommand === 'reflog') && args.some(logContentArg)) ||
    (subcommand === 'for-each-ref' &&
      args.some(arg => /%\(\*?(raw|contents|body|trailers)/.test(arg)))
  const directory = workspaceDirectory(directories)
  return {
    subcommand,
    content,
    // Content subcommands are never redirected, so their flags are not judged.
    expressible: content || expressible(subcommand, args, directory ?? '.'),
    directory,
  }
}

/**
 * Whether the model followed a redirect: counted on the next model turn's
 * batch (`yes` when it holds a `git_read` call). Fixed labels only.
 */
export const gitRedirectCounter: Counter<'followed'> = (() => {
  const name = 'git_redirect_total'
  const existing = register.getSingleMetric(name)
  if (existing) return existing as Counter<'followed'>
  return new Counter<'followed'>({
    name,
    help: 'Model turns that followed a typed-git redirect with tool calls, by whether the turn called git_read (a final text answer is not counted)',
    labelNames: ['followed'],
    registers: [register],
  })
})()
