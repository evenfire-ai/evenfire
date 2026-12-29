/**
 * Runs the real executables, copied into throwaway git repositories.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const TYPESCRIPT = dirname(createRequire(import.meta.url).resolve('typescript/package.json'))
const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'style-rules-')))
after(() => rmSync(WORK, { recursive: true, force: true }))

// Inside a git hook these variables would point git at the caller's repository.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/.test(name)))
Object.assign(env, {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
})

const UI = 'control-ui/lib/save.ts'
const OTHER_UI = 'control-ui/lib/other.ts'
const API = 'control-api/src/save.ts'
const EXPIRED = "message.includes('expired')"
const MISSING = "message.includes('missing')"
const decide = (...expressions) =>
  expressions.map((expression, i) => `export const r${i} = ${expression}\n`).join('')

let repositories = 0

class Repository {
  constructor(files) {
    repositories += 1
    this.root = join(WORK, String(repositories))
    mkdirSync(this.root)
    this.git('init', '-q', '-b', 'dev')
    this.installTools()
    this.commit(files)
  }

  installTools() {
    cpSync(HERE, join(this.root, 'scripts/style-rules'), {
      recursive: true,
      filter: source => !source.endsWith('.test.mjs'),
    })
    mkdirSync(join(this.root, 'node_modules'))
    symlinkSync(TYPESCRIPT, join(this.root, 'node_modules/typescript'))
    writeFileSync(join(this.root, '.git/info/exclude'), 'node_modules\nscripts\n')
  }

  tryGit(...args) {
    return spawnSync('git', args, { cwd: this.root, env, encoding: 'utf8' })
  }

  git(...args) {
    const result = this.tryGit(...args)
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
    return result.stdout
  }

  write(files) {
    for (const [file, content] of Object.entries(files)) {
      if (content === null) {
        unlinkSync(join(this.root, file))
        continue
      }
      mkdirSync(dirname(join(this.root, file)), { recursive: true })
      writeFileSync(join(this.root, file), content)
    }
  }

  stage(files) {
    this.write(files)
    this.git('add', '-A')
  }

  commit(files) {
    this.stage(files)
    this.git('commit', '-q', '--allow-empty', '-m', 'change')
  }

  /** Leaves HEAD at the merge of a pull request into dev, as CI checks it out. */
  mergePullRequest(...commits) {
    this.git('checkout', '-q', '-b', 'feature')
    for (const files of commits) this.commit(files)
    this.git('checkout', '-q', 'dev')
    this.git('merge', '-q', '--no-ff', '--no-edit', 'feature')
  }

  run(script, ...args) {
    const result = spawnSync(process.execPath, [`scripts/style-rules/${script}`, ...args], {
      cwd: this.root,
      env,
      encoding: 'utf8',
    })
    const reported = [...result.stderr.matchAll(/^ {2}\[(\w+) *\] (\S+) {2}(\S+)$/gm)].map(
      ([, severity, place, rule]) => `${severity} ${place} ${rule}`
    )
    return { ...result, reported }
  }

  ci() {
    return this.run('run-all.mjs', '--base', 'HEAD^1', '--format', 'github')
  }

  staged() {
    return this.run('run-on-staged.mjs')
  }
}

function assertPasses(result, reported = []) {
  assert.deepEqual(result.reported, reported, result.stderr)
  assert.equal(result.status, 0, result.stderr)
}

function assertFails(result, reported) {
  assert.deepEqual(result.reported, reported, result.stderr)
  assert.equal(result.status, 1, result.stderr)
}

test('a new case in a blocking service fails CI and is annotated on its line', () => {
  const repo = new Repository({ [UI]: decide(EXPIRED) })
  repo.mergePullRequest({ [UI]: decide(EXPIRED, MISSING) })

  const result = repo.ci()
  assertFails(result, [`error ${UI}:2 no-text-decision`])
  assert.match(
    result.stdout,
    /^::error file=control-ui\/lib\/save\.ts,line=2,title=no-text-decision::[^\n]*`status` or `code`[^\n]*\n$/
  )
})

test('cases that were already in the base do not fail, even in a changed file', () => {
  const repo = new Repository({ [UI]: decide(EXPIRED), [OTHER_UI]: decide(MISSING) })
  repo.mergePullRequest({ [UI]: `import './setup'\n${decide(EXPIRED)}` })
  assertPasses(repo.ci())
})

const NOT_NEW = {
  'moving a case to another file': [
    { [UI]: decide(EXPIRED, MISSING) },
    { [UI]: decide(EXPIRED), [OTHER_UI]: decide(MISSING) },
  ],
  'moving a case to another service': [
    { [API]: decide(EXPIRED) },
    { [API]: null, [UI]: decide(EXPIRED) },
  ],
  'renaming a file': [
    { [UI]: decide(EXPIRED, MISSING) },
    { [UI]: null, 'control-ui/app/[id]/página.ts': decide(EXPIRED, MISSING) },
  ],
  'splitting a file': [
    { [UI]: decide(EXPIRED, MISSING, EXPIRED) },
    {
      [UI]: null,
      'control-ui/lib/a.ts': decide(EXPIRED),
      'control-ui/lib/b.ts': decide(MISSING, EXPIRED),
    },
  ],
  'changing the layout and the lines around': [
    { [UI]: decide("err.message.toLowerCase().includes('expired')") },
    {
      [UI]: 'const first = 1\nexport const r0 =\n  err.message\n    .toLowerCase()\n    .includes(\n      "expired",\n    )\n',
    },
  ],
}
for (const [name, [base, change]] of Object.entries(NOT_NEW)) {
  test(`${name} adds nothing`, () => {
    const repo = new Repository(base)
    repo.mergePullRequest(change)
    assertPasses(repo.ci())
  })
}

test('replacing a case with a different one is new', () => {
  const repo = new Repository({ [UI]: decide(EXPIRED) })
  repo.mergePullRequest({ [UI]: decide(MISSING) })
  assertFails(repo.ci(), [`error ${UI}:1 no-text-decision`])
})

test('editing the expression of an existing case makes it new', () => {
  const repo = new Repository({ [UI]: decide(EXPIRED) })
  repo.mergePullRequest({ [UI]: decide("message.includes('has expired')") })
  assertFails(repo.ci(), [`error ${UI}:1 no-text-decision`])
})

test('adding a case to an existing switch is new, and removing or reordering cases is not', () => {
  const over = (...values) =>
    `switch (err.message) {\n${values.map(value => `  case '${value}':\n    break\n`).join('')}}\n`
  const added = new Repository({ [UI]: over('expired') })
  added.mergePullRequest({ [UI]: over('expired', 'missing') })
  assertFails(added.ci(), [`error ${UI}:4 no-text-decision`])

  const replaced = new Repository({ [UI]: over('expired') })
  replaced.mergePullRequest({ [UI]: over('missing') })
  assertFails(replaced.ci(), [`error ${UI}:2 no-text-decision`])

  const removed = new Repository({ [UI]: over('expired', 'missing', 'used') })
  removed.mergePullRequest({ [UI]: over('used', 'expired') })
  assertPasses(removed.ci())
})

test('a repeated expression is reported on the line that was added', () => {
  const repo = new Repository({ [UI]: decide(EXPIRED) })
  repo.mergePullRequest({ [UI]: `export const first = ${EXPIRED}\n${decide(EXPIRED)}` })
  assertFails(repo.ci(), [`error ${UI}:1 no-text-decision`])
})

test('a service in informative mode never fails, not even with --strict', () => {
  const repo = new Repository({ [API]: 'export {}\n' })
  repo.mergePullRequest({ [API]: decide(EXPIRED) })

  const result = repo.ci()
  assertPasses(result, [`note ${API}:1 no-text-decision`])
  assert.match(result.stdout, /^::notice file=control-api\/src\/save\.ts,line=1,/)
  assert.equal(repo.run('run-all.mjs', '--base', 'HEAD^1', '--strict').status, 0)
})

test('a move in one service does not hide or take the blame for a case added in another', () => {
  const added = new Repository({ [API]: decide(EXPIRED) })
  added.mergePullRequest({
    [API]: null,
    'control-api/src/moved.ts': decide(EXPIRED),
    [UI]: decide(EXPIRED),
  })
  assertFails(added.ci(), [`error ${UI}:1 no-text-decision`])

  const moved = new Repository({ [UI]: decide(EXPIRED) })
  moved.mergePullRequest({ [UI]: null, [OTHER_UI]: decide(EXPIRED), [API]: decide(EXPIRED) })
  assertPasses(moved.ci(), [`note ${API}:1 no-text-decision`])
})

test('the pre-commit hook blocks a staged case and lets the existing ones through', () => {
  const repo = new Repository({ [UI]: decide(EXPIRED) })
  repo.stage({ [UI]: null, [OTHER_UI]: decide(EXPIRED) })
  assertPasses(repo.staged())
  repo.stage({ [OTHER_UI]: decide(EXPIRED, MISSING) })
  assertFails(repo.staged(), [`error ${OTHER_UI}:2 no-text-decision`])
})

test('a case removed but not staged does not make up for a staged one', () => {
  const repo = new Repository({ [UI]: decide(EXPIRED) })
  repo.stage({ [OTHER_UI]: decide(EXPIRED) })
  repo.write({ [UI]: 'export {}\n' })
  assertFails(repo.staged(), [`error ${OTHER_UI}:1 no-text-decision`])
})

/** Leaves `feature` in the middle of a merge of dev that conflicts in README.md only. */
function conflictingMerge(base, ours, theirs) {
  const repo = new Repository({ 'README.md': 'base\n', ...base })
  repo.git('checkout', '-q', '-b', 'feature')
  repo.commit({ 'README.md': 'ours\n', ...ours })
  repo.git('checkout', '-q', 'dev')
  repo.commit({ 'README.md': 'theirs\n', ...theirs })
  repo.git('checkout', '-q', 'feature')
  assert.notEqual(repo.tryGit('merge', 'dev').status, 0, 'the merge has to conflict')
  repo.stage({ 'README.md': 'resolved\n' })
  return repo
}

const FILLER = Array.from({ length: 12 }, (_, i) => `export const line${i} = ${i}\n`).join('')

test('a merge does not blame the branch for what dev added to a file the branch renamed', () => {
  const repo = conflictingMerge(
    { [UI]: FILLER },
    { [UI]: null, [OTHER_UI]: FILLER },
    { [UI]: FILLER + decide(MISSING) }
  )
  assert.match(readFileSync(join(repo.root, OTHER_UI), 'utf8'), /missing/)
  assertPasses(repo.staged())

  repo.stage({ [OTHER_UI]: FILLER + decide(MISSING, EXPIRED) })
  assertFails(repo.staged(), [`error ${OTHER_UI}:14 no-text-decision`])
})

const COPY = 'control-ui/lib/copy.ts'
const OLD_CASE = FILLER + decide(EXPIRED)
const DEV_EDIT = `export const first = 1\n${OLD_CASE}`

test('a merge does not let a copy through because dev edited a file the branch renamed', () => {
  const repo = conflictingMerge(
    { [UI]: OLD_CASE },
    { [UI]: null, [OTHER_UI]: OLD_CASE },
    { [UI]: DEV_EDIT }
  )
  assertPasses(repo.staged())
  repo.stage({ [COPY]: decide(EXPIRED) })
  assertFails(repo.staged(), [`error ${COPY}:1 no-text-decision`])
})

test('a merge does not let a copy through because the branch removed the case dev kept', () => {
  const repo = conflictingMerge({ [UI]: OLD_CASE }, { [UI]: FILLER }, { [UI]: DEV_EDIT })
  assertPasses(repo.staged())
  // Keeping the branch's side leaves the file as it is in HEAD.
  repo.stage({ [UI]: FILLER, [COPY]: decide(EXPIRED) })
  assertFails(repo.staged(), [`error ${COPY}:1 no-text-decision`])
})

test('a merge does not let a copy through because both branches already had the case', () => {
  // As when dev squashed a branch that this one was stacked on.
  const repo = conflictingMerge(
    { [UI]: FILLER },
    { [UI]: FILLER + decide(EXPIRED) },
    { [UI]: FILLER + decide(EXPIRED) }
  )
  assertPasses(repo.staged())
  repo.stage({ [OTHER_UI]: decide(EXPIRED) })
  assertFails(repo.staged(), [`error ${OTHER_UI}:1 no-text-decision`])
  repo.stage({ [UI]: `${FILLER}${decide(EXPIRED)}export {}\n` })
  assertFails(repo.staged(), [`error ${OTHER_UI}:1 no-text-decision`])
})

test('a merge of unrelated histories does not blame the branch for what the other brings', () => {
  const repo = new Repository({ 'README.md': 'ours\n' })
  repo.git('checkout', '-q', '--orphan', 'other')
  repo.commit({ 'README.md': 'theirs\n', [UI]: decide(EXPIRED) })
  repo.git('checkout', '-q', 'dev')
  assert.notEqual(repo.tryGit('merge', '--allow-unrelated-histories', 'other').status, 0)
  repo.stage({ 'README.md': 'resolved\n' })
  assertPasses(repo.staged())
})

test('resolving a conflict does not blame the branch for what dev brings', () => {
  const repo = new Repository({ [UI]: 'export const version = 0\n' })
  repo.git('checkout', '-q', '-b', 'feature')
  repo.commit({ [UI]: `export const version = 1\n${decide(EXPIRED)}` })
  repo.git('checkout', '-q', 'dev')
  repo.commit({
    [UI]: `export const version = 2\n${decide(EXPIRED, MISSING)}`,
    [OTHER_UI]: decide(MISSING),
  })
  repo.git('checkout', '-q', 'feature')
  assert.notEqual(repo.tryGit('merge', 'dev').status, 0, 'the merge has to conflict')

  // Both sides added EXPIRED on their own, and the resolution keeps the two.
  const resolved = `export const version = 3\n${decide(EXPIRED, MISSING, EXPIRED)}`
  repo.stage({ [UI]: resolved })
  assertPasses(repo.staged())

  repo.stage({ [UI]: `${resolved}export const own = message.startsWith('own')\n` })
  assertFails(repo.staged(), [`error ${UI}:5 no-text-decision`])
})

const IGNORE = 'style-rules-ignore-next-line'
const REASON = 'the provider returns no error code'
const EXCEPTION = `${IGNORE} no-text-decision -- ${REASON}`
const TSX = 'control-ui/app/page.tsx'
const CSS = 'desktop-app/ui/src/styles.css'
const NEW_CSS = 'desktop-app/ui/src/New.css'

const EXCEPTIONS = [
  ['a TS exception', UI, `// ${EXCEPTION}\n${decide(EXPIRED)}`, []],
  ['a block comment', UI, `/* ${EXCEPTION} */\n${decide(EXPIRED)}`, []],
  [
    'a JSX exception',
    TSX,
    `const View = () => (\n  <p>\n    {/* ${EXCEPTION} */}\n    {${EXPIRED} && <b />}\n  </p>\n)\n`,
    [],
  ],
  [
    'a CSS exception',
    CSS,
    `.a {\n  /* ${IGNORE} da-no-hex-in-css -- brand color fixed by a partner */\n  color: #fff;\n}\n`,
    [],
  ],
  [
    'a reason that names what the rule looks for',
    TSX,
    `// ${IGNORE} web-no-app-local-table -- a raw <table> is required by the export\nconst t = <table />\n`,
    [],
  ],
  [
    'stacked exceptions',
    TSX,
    `// ${EXCEPTION}\n// ${IGNORE} web-no-app-local-table -- printed as plain markup\nconst t = ${EXPIRED} && <table />\n`,
    [],
  ],
  [
    'an exception without a reason',
    UI,
    `// ${IGNORE} no-text-decision\n${decide(EXPIRED)}`,
    [`error ${UI}:1 style-rules-ignore`, `error ${UI}:2 no-text-decision`],
  ],
  [
    'an exception whose reason is too short',
    UI,
    `/* ${IGNORE} no-text-decision -- no code */\n${decide(EXPIRED)}`,
    [`error ${UI}:1 style-rules-ignore`, `error ${UI}:2 no-text-decision`],
  ],
  [
    'an exception for an unknown rule',
    UI,
    `// ${IGNORE} no-text-decisions -- ${REASON}\n${decide(EXPIRED)}`,
    [`error ${UI}:1 style-rules-ignore`, `error ${UI}:2 no-text-decision`],
  ],
  [
    'an exception without a rule',
    UI,
    `// ${IGNORE} -- ${REASON}\n${decide(EXPIRED)}`,
    [`error ${UI}:1 style-rules-ignore`, `error ${UI}:2 no-text-decision`],
  ],
  [
    'an exception for another rule',
    UI,
    `// ${IGNORE} web-no-app-local-table -- ${REASON}\n${decide(EXPIRED)}`,
    [`error ${UI}:2 no-text-decision`, `warn ${UI}:1 style-rules-ignore`],
  ],
  [
    'code after the exception on its line',
    UI,
    `/* ${IGNORE} web-no-app-local-table -- ${REASON} */ if (${EXPIRED}) go()\n`,
    [`error ${UI}:1 style-rules-ignore`, `error ${UI}:1 no-text-decision`],
  ],
  [
    'code after a JSX exception on its line',
    TSX,
    `const V = () => (\n  <p>\n    {/* ${EXCEPTION} */} {${EXPIRED} && <b />}\n  </p>\n)\n`,
    [`error ${TSX}:3 style-rules-ignore`, `error ${TSX}:3 no-text-decision`],
  ],
  [
    'an exception that does not close on its line',
    UI,
    `/* ${EXCEPTION}\n */ if (${EXPIRED}) go()\n`,
    [`error ${UI}:1 style-rules-ignore`, `error ${UI}:2 no-text-decision`],
  ],
  [
    'a // exception in CSS, where it is not a comment',
    CSS,
    `.a {\n  // ${IGNORE} da-no-new-component-css -- not a comment; color: red;\n}\n`,
    [`error ${CSS}:2 style-rules-ignore`],
  ],
  [
    'an exception on the first line of a file that is not allowed',
    NEW_CSS,
    `/* ${IGNORE} da-no-hex-in-css -- brand color fixed by a partner */\n.a { color: #fff; }\n`,
    [`error ${NEW_CSS}:1 da-no-new-component-css`],
  ],
  [
    'an exception that prevents nothing',
    UI,
    `// ${EXCEPTION}\nexport const a = 1\n`,
    [`warn ${UI}:1 style-rules-ignore`],
  ],
]
for (const [name, file, content, expected] of EXCEPTIONS) {
  test(`${name}: ${expected.length === 0 ? 'accepted' : expected.join(', ')}`, () => {
    const repo = new Repository({ 'README.md': 'base\n' })
    repo.mergePullRequest({ [file]: content })
    const fails = expected.some(line => line.startsWith('error'))
    ;(fails ? assertFails : assertPasses)(repo.ci(), expected)
  })
}

test('an exception in an unchanged file still counts as used, and removing it fails', () => {
  const repo = new Repository({ [UI]: `// ${EXCEPTION}\n${decide(EXPIRED)}` })
  repo.mergePullRequest({ 'README.md': 'change\n' })
  assertPasses(repo.ci())

  repo.git('checkout', '-q', '-b', 'without-exception')
  repo.commit({ [UI]: decide(EXPIRED) })
  assertFails(repo.ci(), [`error ${UI}:1 no-text-decision`])
})

test('without typescript CI fails, and a commit gets one warning and the other rules', () => {
  const repo = new Repository({ [UI]: `// ${EXCEPTION}\n${decide(EXPIRED)}` })
  repo.mergePullRequest({ 'README.md': 'change\n' })
  assertPasses(repo.ci())
  unlinkSync(join(repo.root, 'node_modules/typescript'))

  const ci = repo.ci()
  assertFails(ci, [])
  assert.match(ci.stderr, /no-text-decision needs the root dependencies/)

  repo.stage({ [UI]: `// ${EXCEPTION}\n${decide(EXPIRED, MISSING)}`, [OTHER_UI]: decide(MISSING) })
  const commit = repo.staged()
  assertPasses(commit)
  assert.equal(commit.stderr.match(/needs the root dependencies/g).length, 1)

  repo.stage({ [TSX]: 'const t = <table />\n' })
  assertFails(repo.staged(), [`error ${TSX}:1 web-no-app-local-table`])
})

test('without the base CI fails, and with the depth of the workflow it finds it', () => {
  const repo = new Repository({ [UI]: decide(EXPIRED) })
  repo.mergePullRequest({ [UI]: decide(EXPIRED, MISSING) })
  const clone = depth => {
    const shallow = Object.create(Repository.prototype)
    shallow.root = join(WORK, `${basename(repo.root)}-depth-${depth}`)
    repo.git('clone', '-q', '--depth', String(depth), `file://${repo.root}`, shallow.root)
    shallow.installTools()
    return shallow.ci()
  }

  const withoutBase = clone(1)
  assertFails(withoutBase, [])
  assert.match(withoutBase.stderr, /base "HEAD\^1" not found/)
  assertFails(clone(2), [`error ${UI}:2 no-text-decision`])
})

test('a file name with a line break fails instead of shifting what is read from the base', () => {
  const name = 'control-ui/lib/a\nb.ts'
  const repo = new Repository({ [UI]: decide(EXPIRED), [name]: 'export {}\n' })
  repo.mergePullRequest({ [UI]: decide(EXPIRED, MISSING), [name]: decide(EXPIRED) })
  const result = repo.ci()
  assertFails(result, [])
  assert.match(result.stderr, /file name with a line break: "control-ui\/lib\/a\\nb\.ts"/)
})

test('the report cannot be read as a runner command', () => {
  const inExpression = new Repository({ [UI]: 'export {}\n' })
  inExpression.mergePullRequest({ [UI]: decide("message.includes('##[error]x')") })
  const expression = inExpression.ci()
  assert.equal(expression.status, 1)
  assert.match(expression.stderr, /includes\('## \[error\]x'\)/)
  assert.doesNotMatch(expression.stderr, /##\[/)

  const inName = new Repository({ [UI]: 'export {}\n' })
  inName.mergePullRequest({ 'control-ui/a\n::add-mask::b.tsx': 'const t = <table />\n' })
  const name = inName.ci()
  assertFails(name, ['error control-ui/a\\x0a::add-mask::b.tsx:1 web-no-app-local-table'])
  assert.doesNotMatch(name.stderr, /^\s*::/m)
})

test('a mistyped option fails instead of being ignored', () => {
  const repo = new Repository({ [UI]: decide(EXPIRED) })
  assert.equal(repo.run('run-all.mjs').status, 0)
  assert.equal(repo.run('run-all.mjs', '--bases', 'HEAD').status, 1)
  assert.equal(repo.run('run-all.mjs', '--base').status, 1)
  assert.equal(repo.run('run-all.mjs', '--format', 'gitlab').status, 1)
})

test('the required CI job installs, runs these tests and then the check', () => {
  const workflow = join(HERE, '../../.github/workflows/ci-public.yml')
  // Ruby, as in the other tests that pin this job: Node has no YAML parser of its own.
  const parsed = spawnSync(
    'ruby',
    ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.load_file(ARGV.fetch(0)))', workflow],
    { encoding: 'utf8' }
  )
  assert.equal(parsed.status, 0, parsed.stderr)
  const { jobs } = JSON.parse(parsed.stdout)
  const steps = jobs['repo-hygiene'].steps

  const INSTALL = 'npm ci --ignore-scripts'
  const TESTS = 'node scripts/tests/run-node-test-files.mjs scripts/style-rules/*.test.mjs'
  const CHECK = 'node scripts/style-rules/run-all.mjs --base HEAD^1 --format github'
  const holdersOf = command =>
    Object.entries(jobs).flatMap(([job, { steps: all = [] }]) =>
      all.filter(step => step.run === command).map(() => job)
    )
  assert.deepEqual(holdersOf(TESTS), ['repo-hygiene'])
  assert.deepEqual(holdersOf(CHECK), ['repo-hygiene'])

  const pinned = steps
    .filter(({ run }) => [INSTALL, TESTS, CHECK].includes(run))
    .map(({ name, ...rest }) => rest)
  assert.deepEqual(pinned, [
    { run: INSTALL },
    { run: TESTS },
    {
      if: "github.event_name == 'merge_group' || (github.event_name == 'pull_request' && github.base_ref != 'main' && github.base_ref != 'master')",
      run: CHECK,
    },
  ])

  // The operators of this condition mean the same in JavaScript.
  const runsOn = new Function('github', `return ${pinned[2].if}`)
  for (const [event_name, base_ref, expected] of [
    ['pull_request', 'dev', true],
    ['pull_request', 'feat/parent-of-a-stack', true],
    ['merge_group', '', true],
    ['pull_request', 'main', false],
    ['pull_request', 'master', false],
    ['push', '', false],
  ]) {
    assert.equal(runsOn({ event_name, base_ref }), expected, `${event_name} ${base_ref}`)
  }
})

test('the pre-commit hook runs the staged check', () => {
  const root = join(HERE, '../..')
  assert.match(
    readFileSync(join(root, '.githooks/pre-commit'), 'utf8'),
    /^npm run style-rules:staged --silent$/m
  )
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(scripts['style-rules:staged'], 'node scripts/style-rules/run-on-staged.mjs')
})
