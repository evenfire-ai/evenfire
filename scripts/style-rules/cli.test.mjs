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
import { format, resolveConfig } from 'prettier'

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

const FILE = 'workflow-recipes/src/save.ts'
const OTHER_FILE = 'workflow-recipes/src/other.ts'
const UI = 'control-ui/lib/save.ts'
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
  const repo = new Repository({ [FILE]: decide(EXPIRED) })
  repo.mergePullRequest({ [FILE]: decide(EXPIRED, MISSING) })

  const result = repo.ci()
  assertFails(result, [`error ${FILE}:2 no-text-decision`])
  assert.match(
    result.stdout,
    /^::error file=workflow-recipes\/src\/save\.ts,line=2,title=no-text-decision::[^\n]*`status` or `code`[^\n]*\n$/
  )
})

test('cases that were already in the base do not fail, even in a changed file', () => {
  const repo = new Repository({ [FILE]: decide(EXPIRED), [OTHER_FILE]: decide(MISSING) })
  repo.mergePullRequest({ [FILE]: `import './setup'\n${decide(EXPIRED)}` })
  assertPasses(repo.ci())
})

const NOT_NEW = {
  'moving a case to another file': [
    { [FILE]: decide(EXPIRED, MISSING) },
    { [FILE]: decide(EXPIRED), [OTHER_FILE]: decide(MISSING) },
  ],
  'moving a case to another service': [
    { [API]: decide(EXPIRED) },
    { [API]: null, [FILE]: decide(EXPIRED) },
  ],
  'renaming a file': [
    { [FILE]: decide(EXPIRED, MISSING) },
    { [FILE]: null, 'workflow-recipes/src/[id]/página.ts': decide(EXPIRED, MISSING) },
  ],
  'splitting a file': [
    { [FILE]: decide(EXPIRED, MISSING, EXPIRED) },
    {
      [FILE]: null,
      'workflow-recipes/src/a.ts': decide(EXPIRED),
      'workflow-recipes/src/b.ts': decide(MISSING, EXPIRED),
    },
  ],
  'changing the layout and the lines around': [
    { [FILE]: decide("err.message.toLowerCase().includes('expired')") },
    {
      [FILE]:
        'const first = 1\nexport const r0 =\n  err.message\n    .toLowerCase()\n    .includes(\n      "expired",\n    )\n',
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
  const repo = new Repository({ [FILE]: decide(EXPIRED) })
  repo.mergePullRequest({ [FILE]: decide(MISSING) })
  assertFails(repo.ci(), [`error ${FILE}:1 no-text-decision`])
})

test('editing the expression of an existing case makes it new', () => {
  const repo = new Repository({ [FILE]: decide(EXPIRED) })
  repo.mergePullRequest({ [FILE]: decide("message.includes('has expired')") })
  assertFails(repo.ci(), [`error ${FILE}:1 no-text-decision`])
})

test('adding a case to an existing switch is new, and removing or reordering cases is not', () => {
  const over = (...values) =>
    `switch (err.message) {\n${values.map(value => `  case '${value}':\n    break\n`).join('')}}\n`
  const added = new Repository({ [FILE]: over('expired') })
  added.mergePullRequest({ [FILE]: over('expired', 'missing') })
  assertFails(added.ci(), [`error ${FILE}:4 no-text-decision`])

  const replaced = new Repository({ [FILE]: over('expired') })
  replaced.mergePullRequest({ [FILE]: over('missing') })
  assertFails(replaced.ci(), [`error ${FILE}:2 no-text-decision`])

  const removed = new Repository({ [FILE]: over('expired', 'missing', 'used') })
  removed.mergePullRequest({ [FILE]: over('used', 'expired') })
  assertPasses(removed.ci())
})

test('a repeated expression is reported on the line that was added', () => {
  const repo = new Repository({ [FILE]: decide(EXPIRED) })
  repo.mergePullRequest({ [FILE]: `export const first = ${EXPIRED}\n${decide(EXPIRED)}` })
  assertFails(repo.ci(), [`error ${FILE}:1 no-text-decision`])
})

test('in a service at zero, a case fails even if it was there and its file did not change', () => {
  const repo = new Repository({ [UI]: decide(EXPIRED), [FILE]: decide(EXPIRED) })
  repo.mergePullRequest({ 'README.md': 'change\n' })
  assertFails(repo.ci(), [`error ${UI}:1 no-text-decision`])
  assertFails(repo.run('run-all.mjs'), [`error ${UI}:1 no-text-decision`])

  repo.stage({ [UI]: `${decide(EXPIRED)}export {}\n` })
  assertFails(repo.staged(), [`error ${UI}:1 no-text-decision`])

  repo.commit({
    [UI]: `// style-rules-ignore-next-line no-text-decision -- ${REASON}\n${decide(EXPIRED)}`,
  })
  repo.commit({ 'README.md': 'another change\n' })
  assertPasses(repo.ci())
})

test('a case that leaves a service at zero is new in the service it moves to', () => {
  const repo = new Repository({ [UI]: decide(EXPIRED) })
  repo.mergePullRequest({ [UI]: null, [FILE]: decide(EXPIRED) })
  assertFails(repo.ci(), [`error ${FILE}:1 no-text-decision`])
})

test('moving a case into a service at zero fails', () => {
  const repo = new Repository({ [FILE]: decide(EXPIRED) })
  repo.mergePullRequest({ [FILE]: null, [UI]: decide(EXPIRED) })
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
    [FILE]: decide(EXPIRED),
  })
  assertFails(added.ci(), [`error ${FILE}:1 no-text-decision`])

  const moved = new Repository({ [FILE]: decide(EXPIRED) })
  moved.mergePullRequest({ [FILE]: null, [OTHER_FILE]: decide(EXPIRED), [API]: decide(EXPIRED) })
  assertPasses(moved.ci(), [`note ${API}:1 no-text-decision`])
})

test('the pre-commit hook blocks a staged case and lets the existing ones through', () => {
  const repo = new Repository({ [FILE]: decide(EXPIRED) })
  repo.stage({ [FILE]: null, [OTHER_FILE]: decide(EXPIRED) })
  assertPasses(repo.staged())
  repo.stage({ [OTHER_FILE]: decide(EXPIRED, MISSING) })
  assertFails(repo.staged(), [`error ${OTHER_FILE}:2 no-text-decision`])
})

test('a case removed but not staged does not make up for a staged one', () => {
  const repo = new Repository({ [FILE]: decide(EXPIRED) })
  repo.stage({ [OTHER_FILE]: decide(EXPIRED) })
  repo.write({ [FILE]: 'export {}\n' })
  assertFails(repo.staged(), [`error ${OTHER_FILE}:1 no-text-decision`])
})

const IGNORE = 'style-rules-ignore-next-line'
const REASON = 'the provider returns no error code'
const EXCEPTION = `${IGNORE} no-text-decision -- ${REASON}`
const TSX = 'control-ui/app/page.tsx'
const CSS = 'desktop-app/ui/src/styles.css'
const NEW_CSS = 'desktop-app/ui/src/New.css'

const EXCEPTIONS = [
  ['a TS exception', FILE, `// ${EXCEPTION}\n${decide(EXPIRED)}`, []],
  ['a block comment', FILE, `/* ${EXCEPTION} */\n${decide(EXPIRED)}`, []],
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
    FILE,
    `// ${IGNORE} no-text-decision\n${decide(EXPIRED)}`,
    [`error ${FILE}:1 style-rules-ignore`, `error ${FILE}:2 no-text-decision`],
  ],
  [
    'an exception whose reason is too short',
    FILE,
    `/* ${IGNORE} no-text-decision -- no code */\n${decide(EXPIRED)}`,
    [`error ${FILE}:1 style-rules-ignore`, `error ${FILE}:2 no-text-decision`],
  ],
  [
    'an exception for an unknown rule',
    FILE,
    `// ${IGNORE} no-text-decisions -- ${REASON}\n${decide(EXPIRED)}`,
    [`error ${FILE}:1 style-rules-ignore`, `error ${FILE}:2 no-text-decision`],
  ],
  [
    'an exception without a rule',
    FILE,
    `// ${IGNORE} -- ${REASON}\n${decide(EXPIRED)}`,
    [`error ${FILE}:1 style-rules-ignore`, `error ${FILE}:2 no-text-decision`],
  ],
  [
    'an exception for another rule',
    FILE,
    `// ${IGNORE} web-no-app-local-table -- ${REASON}\n${decide(EXPIRED)}`,
    [`error ${FILE}:2 no-text-decision`, `warn ${FILE}:1 style-rules-ignore`],
  ],
  [
    'code after the exception on its line',
    FILE,
    `/* ${IGNORE} web-no-app-local-table -- ${REASON} */ if (${EXPIRED}) go()\n`,
    [`error ${FILE}:1 style-rules-ignore`, `error ${FILE}:1 no-text-decision`],
  ],
  [
    'code after a JSX exception on its line',
    TSX,
    `const V = () => (\n  <p>\n    {/* ${EXCEPTION} */} {${EXPIRED} && <b />}\n  </p>\n)\n`,
    [`error ${TSX}:3 no-text-decision`, `error ${TSX}:3 style-rules-ignore`],
  ],
  [
    'an exception that does not close on its line',
    FILE,
    `/* ${EXCEPTION}\n */ if (${EXPIRED}) go()\n`,
    [`error ${FILE}:1 style-rules-ignore`, `error ${FILE}:2 no-text-decision`],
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
    FILE,
    `// ${EXCEPTION}\nexport const a = 1\n`,
    [`warn ${FILE}:1 style-rules-ignore`],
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

test('an exception in a branch of a ternary still counts after Prettier moves it', async () => {
  const config = await resolveConfig(join(HERE, '../../control-ui/app/page.tsx'))
  const long = '<Spinner size="large" label="Loading the page" className="spinner" />'
  const exception = `\n// ${EXCEPTION}\n${EXPIRED}`
  const branches = {
    '?': `const result = condition ?${exception} : other`,
    ':': `const result = condition ? other :${exception}`,
    ') :': `const View = () => <p>{loading ? ${long} :${exception} ? ${long} : ${long}}</p>`,
  }
  for (const [operator, source] of Object.entries(branches)) {
    const formatted = await format(source, { ...config, filepath: TSX })
    assert.ok(formatted.includes(`  ${operator} // ${EXCEPTION}\n`), formatted)

    const repo = new Repository({ 'README.md': 'base\n' })
    repo.mergePullRequest({ [TSX]: formatted })
    assertPasses(repo.ci())
  }
})

const MENTIONS = {
  'commented-out code': `// // ${IGNORE} no-text-decision\n// decide()\n`,
  'an example in JSDoc': `/**\n * Example:\n *   // ${IGNORE} <rule-id> -- <reason>\n */\n`,
  'a string': `export const help = '// ${IGNORE} <rule-id>'\n`,
  'a template': `export const help = \`Write // ${IGNORE} <rule-id>\`\n`,
}
for (const [name, content] of Object.entries(MENTIONS)) {
  test(`a mention of an exception in ${name} is not one`, () => {
    const repo = new Repository({ 'README.md': 'base\n', [OTHER_FILE]: content })
    repo.mergePullRequest({ [UI]: content, [API]: content })
    assertPasses(repo.ci())
  })
}

test('an exception in an unchanged file still counts as used, and removing it fails', () => {
  const repo = new Repository({ [FILE]: `// ${EXCEPTION}\n${decide(EXPIRED)}` })
  repo.mergePullRequest({ 'README.md': 'change\n' })
  assertPasses(repo.ci())

  repo.git('checkout', '-q', '-b', 'without-exception')
  repo.commit({ [FILE]: decide(EXPIRED) })
  assertFails(repo.ci(), [`error ${FILE}:1 no-text-decision`])
})

test('a case with its exception does not take the place of an identical one without it', () => {
  const excepted = `// ${EXCEPTION}\nexport const known = ${EXPIRED}\n`
  const added = new Repository({ [FILE]: decide(EXPIRED) })
  added.mergePullRequest({ [FILE]: `${excepted}${decide(EXPIRED)}` })
  assertPasses(added.ci())

  const moved = new Repository({ [FILE]: decide(EXPIRED) })
  moved.mergePullRequest({ [FILE]: excepted, [OTHER_FILE]: decide(EXPIRED) })
  assertPasses(moved.ci())

  const both = new Repository({ [FILE]: `${excepted}${decide(EXPIRED)}` })
  both.mergePullRequest({ [FILE]: `${excepted}${decide(EXPIRED)}export {}\n` })
  assertPasses(both.ci())
})

test('two files that swap functions, one of them with an exception, add nothing', () => {
  // The line of the case is the same in both, so git sees it as untouched.
  const body = `  if (${EXPIRED}) retry()\n}\n`
  const known = `export function known(message) {\n  // ${EXCEPTION}\n${body}`
  const old = `export function old(message) {\n${body}`
  const repo = new Repository({ [FILE]: known, [OTHER_FILE]: old })
  repo.mergePullRequest({ [FILE]: old, [OTHER_FILE]: known })
  assertPasses(repo.ci())
})

test('committing a merge does not look for new cases, says so once and runs the rest', () => {
  const repo = new Repository({ [FILE]: 'export const version = 0\n' })
  repo.git('checkout', '-q', '-b', 'feature')
  repo.commit({ [FILE]: `export const version = 1\n// ${EXCEPTION}\n${decide(EXPIRED)}` })
  repo.git('checkout', '-q', 'dev')
  repo.commit({ [FILE]: `export const version = 2\n`, [OTHER_FILE]: decide(MISSING) })
  repo.git('checkout', '-q', 'feature')
  assert.notEqual(repo.tryGit('merge', 'dev').status, 0, 'the merge has to conflict')

  // Without the skip, what dev brings in OTHER_FILE is blamed on the branch.
  repo.stage({ [FILE]: `export const version = 3\n// ${EXCEPTION}\n${decide(EXPIRED)}` })
  for (const result of [repo.staged(), repo.run('run-all.mjs')]) {
    assertPasses(result)
    assert.equal(
      result.stderr,
      'style-rules: no-text-decision does not look for new cases during a merge, CI does\n'
    )
  }

  assertFails(repo.run('run-all.mjs', '--base', 'HEAD'), [`error ${OTHER_FILE}:1 no-text-decision`])

  repo.stage({ [TSX]: 'const t = <table />\n', [UI]: decide(EXPIRED) })
  assertFails(repo.staged(), [
    `error ${TSX}:1 web-no-app-local-table`,
    `error ${UI}:1 no-text-decision`,
  ])

  repo.stage({ [TSX]: null, [UI]: null, [FILE]: decide(EXPIRED, "message.includes('own')") })
  repo.git('commit', '-q', '-m', 'merge')
  repo.git('checkout', '-q', 'dev')
  repo.git('merge', '-q', '--no-ff', '--no-edit', 'feature')
  assertFails(repo.ci(), [`error ${FILE}:1 no-text-decision`, `error ${FILE}:2 no-text-decision`])
})

test('committing a merge gives only the warnings that apply', () => {
  const repo = new Repository({ 'README.md': 'base\n' })
  repo.git('checkout', '-q', '-b', 'feature')
  repo.commit({ 'README.md': 'ours\n' })
  repo.git('checkout', '-q', 'dev')
  repo.commit({ 'README.md': 'theirs\n', [UI]: 'export {}\n' })
  repo.git('checkout', '-q', 'feature')
  assert.notEqual(repo.tryGit('merge', 'dev').status, 0, 'the merge has to conflict')

  repo.stage({ 'README.md': 'resolved\n' })
  const withoutNewCases = repo.staged()
  assertPasses(withoutNewCases)
  assert.equal(withoutNewCases.stderr, '')

  repo.stage({ [FILE]: decide(EXPIRED) })
  unlinkSync(join(repo.root, 'node_modules/typescript'))
  const withoutTypescript = repo.staged()
  assertPasses(withoutTypescript)
  assert.match(withoutTypescript.stderr, /^style-rules: skipping a rule: [^\n]*\n$/)
})

test('an old case in an unchanged file is not reported because the file has an exception', () => {
  const repo = new Repository({
    [FILE]: `// ${EXCEPTION}\nexport const known = ${MISSING}\n${decide(EXPIRED)}`,
  })
  repo.mergePullRequest({ 'README.md': 'change\n' })
  assertPasses(repo.ci())
})

test('without typescript CI fails, and a commit gets one warning and the other rules', () => {
  const repo = new Repository({ [FILE]: `// ${EXCEPTION}\n${decide(EXPIRED)}` })
  repo.mergePullRequest({ 'README.md': 'change\n' })
  assertPasses(repo.ci())
  unlinkSync(join(repo.root, 'node_modules/typescript'))

  const ci = repo.ci()
  assertFails(ci, [])
  assert.match(ci.stderr, /no-text-decision needs the root dependencies/)

  repo.stage({
    [FILE]: `// ${EXCEPTION}\n${decide(EXPIRED, MISSING)}`,
    [OTHER_FILE]: decide(MISSING),
  })
  const commit = repo.staged()
  assertPasses(commit)
  assert.equal(commit.stderr.match(/needs the root dependencies/g).length, 1)

  repo.stage({ [TSX]: 'const t = <table />\n' })
  assertFails(repo.staged(), [`error ${TSX}:1 web-no-app-local-table`])
})

test('without the base CI fails, and with the depth of the workflow it finds it', () => {
  const repo = new Repository({ [FILE]: decide(EXPIRED) })
  repo.mergePullRequest({ [FILE]: decide(EXPIRED, MISSING) })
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
  assertFails(clone(2), [`error ${FILE}:2 no-text-decision`])
})

test('a file name with a line break fails instead of shifting what is read from the base', () => {
  const name = 'workflow-recipes/src/a\nb.ts'
  const repo = new Repository({ [FILE]: decide(EXPIRED), [name]: 'export {}\n' })
  repo.mergePullRequest({ [FILE]: decide(EXPIRED, MISSING), [name]: decide(EXPIRED) })
  const result = repo.ci()
  assertFails(result, [])
  assert.match(result.stderr, /file name with a line break: "workflow-recipes\/src\/a\\nb\.ts"/)
})

test('the report cannot be read as a runner command', () => {
  const inExpression = new Repository({ [FILE]: 'export {}\n' })
  inExpression.mergePullRequest({ [FILE]: decide("message.includes('##[error]50%0A')") })
  const expression = inExpression.ci()
  assert.equal(expression.status, 1)
  assert.match(expression.stderr, /includes\('## \[error\]50%0A'\)/)
  assert.match(expression.stdout, /includes\('##\[error\]50%250A'\)/)
  assert.doesNotMatch(expression.stderr, /##\[/)

  const inName = new Repository({ [FILE]: 'export {}\n' })
  inName.mergePullRequest({ 'control-ui/a\n::add-mask::b.tsx': 'const t = <table />\n' })
  const name = inName.ci()
  assertFails(name, ['error control-ui/a\\x0a::add-mask::b.tsx:1 web-no-app-local-table'])
  assert.doesNotMatch(name.stderr, /^\s*::/m)
  assert.match(
    name.stdout,
    /^::error file=control-ui\/a%0A%3A%3Aadd-mask%3A%3Ab\.tsx,line=1,title=web-no-app-local-table::[^\n]*\n$/
  )
})

test('a mistyped option fails instead of being ignored', () => {
  const repo = new Repository({ [FILE]: decide(EXPIRED) })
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
