/**
 * What the working tree changes with respect to a base in git, for the rules that
 * only report what a change adds.
 */
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function run(args, options = {}) {
  const result = spawnSync('git', ['--literal-pathspecs', ...args], {
    cwd: repoRoot,
    maxBuffer: Infinity,
    ...options,
  })
  if (result.error) throw result.error
  return result
}

function git(args, options) {
  const result = run(args, options)
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`)
  }
  return result.stdout
}

/** Runs a git command that lists paths with `-z`. */
export function gitPaths(args) {
  return git(args).toString().split('\0').filter(Boolean)
}

/** The tree a ref points to, or null when this repository does not have it. */
export function resolveTree(ref) {
  const result = run(['rev-parse', '--verify', '--quiet', `${ref}^{tree}`])
  return result.status === 0 ? result.stdout.toString().trim() : null
}

/** @returns {Map<string, string>} contents by path; paths missing from the tree are left out. */
function readFilesAt(tree, files) {
  const contents = new Map()
  if (files.length === 0) return contents
  const unreadable = files.find(file => file.includes('\n'))
  if (unreadable !== undefined) {
    // `cat-file --batch` takes one name per line: every later answer would be off by one.
    throw new Error(`style-rules: file name with a line break: ${JSON.stringify(unreadable)}`)
  }
  const output = git(['cat-file', '--batch'], {
    input: files.map(file => `${tree}:${file}\n`).join(''),
  })
  let offset = 0
  for (const file of files) {
    const headerEnd = output.indexOf('\n', offset)
    const header = output.toString('utf8', offset, headerEnd)
    offset = headerEnd + 1
    if (header.endsWith(' missing')) continue
    const size = Number(header.split(' ').at(-1))
    contents.set(file, output.toString('utf8', offset, offset + size))
    offset += size + 1
  }
  return contents
}

/** @returns {Set<number>} lines of the file on disk that the base does not have. */
function addedLines(tree, file) {
  const diff = git(['diff', '-U0', '--no-ext-diff', '--no-color', '--no-renames', tree, '--', file])
  const added = new Set()
  for (const [, start, count = '1'] of diff
    .toString()
    .matchAll(/^@@ \S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    for (let i = 0; i < Number(count); i += 1) added.add(Number(start) + i)
  }
  return added
}

function createComparison(base, { staged = false } = {}) {
  return {
    changed: new Set(
      gitPaths(['diff', '--name-only', '--no-renames', '-z', ...(staged ? ['--cached'] : []), base])
    ),
    addedLines: file => addedLines(base, file),
    readBefore: files => readFilesAt(base, files),
  }
}

/** @returns the comparison with `ref`, or null when this repository does not have it. */
export function compareWithRef(ref) {
  const base = resolveTree(ref)
  return base && createComparison(base)
}

export function compareWithHead({ staged = false } = {}) {
  const base = resolveTree('HEAD')
  if (!base) throw new Error('style-rules: there is no commit to compare with')
  return createComparison(base, { staged })
}

export function isMerging() {
  return resolveTree('MERGE_HEAD') !== null
}

function countByKey(findings) {
  const counts = new Map()
  for (const { key } of findings) counts.set(key, (counts.get(key) ?? 0) + 1)
  return counts
}

/**
 * Keeps the findings that appear more times after the change than before it, summed
 * over every changed file, so that moving, renaming or splitting code adds nothing.
 * Excepted findings are never kept, but they count: otherwise an exception on an
 * existing case would make room for a copy of it elsewhere.
 *
 * @param {Array<{ file: string, line: number, key: string, excepted: boolean }>} after - in
 *   the changed files
 * @param {string[]} files - changed files the rule covers, deleted ones included
 * @param {(file: string, content: string) => Array<{ key: string, excepted: boolean }>} findIn
 */
export function onlyNewFindings(after, files, comparison, findIn) {
  if (after.length === 0) return []

  const before = comparison.readBefore(files)
  const credits = []
  for (const [file, content] of before) {
    const found = findIn(file, content)
    // Those of excepted cases go first and only to excepted ones: removing an exception
    // makes the case new again.
    for (const excepted of [true, false]) {
      const counts = countByKey(found.filter(finding => finding.excepted === excepted))
      for (const [key, count] of counts) credits.push({ file, key, count, excepted })
    }
  }

  const linesAdded = new Map()
  const isAdded = ({ file, line }) => {
    if (!linesAdded.has(file)) linesAdded.set(file, comparison.addedLines(file))
    return linesAdded.get(file).has(line)
  }
  const repeated = countByKey(after)
  // Untouched lines are matched first, so the report points at the line the change added.
  const isLikelyNew = finding => repeated.get(finding.key) > 1 && isAdded(finding)
  let pending = [
    ...after.filter(finding => !isLikelyNew(finding)),
    // A new case with its exception takes no place from an identical one that was there.
    ...after.filter(finding => isLikelyNew(finding) && !finding.excepted),
  ]

  // Nearest origin first: when a move in one service coincides with the same expression
  // added in another, the one added is reported, with the severity of its own service.
  for (const scopeOf of [file => file, file => file.split('/')[0], () => '']) {
    pending = pending.filter(finding => {
      const credit = credits.find(
        ({ file, key, count, excepted }) =>
          count > 0 &&
          key === finding.key &&
          (finding.excepted || !excepted) &&
          scopeOf(file) === scopeOf(finding.file)
      )
      if (credit) credit.count -= 1
      return !credit
    })
  }
  return pending.filter(finding => !finding.excepted)
}
