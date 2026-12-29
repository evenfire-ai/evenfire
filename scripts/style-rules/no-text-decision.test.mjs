import assert from 'node:assert/strict'
import test from 'node:test'
import { noTextDecision } from './no-text-decision.mjs'

const FILE = 'control-ui/lib/example.ts'
const check = (content, file = FILE) => noTextDecision.check({ file, content })

const FLAGGED = [
  "err.message.includes('404')",
  "error?.message?.startsWith('Policy')",
  "msg.endsWith('expired')",
  'statusText.match(/expired/)',
  "response.statusText.search('expired')",
  "errorText.indexOf('expired')",
  "(err.message ?? '').toLowerCase().trim().includes('expired')",
  "String(err).includes('expired')",
  "String(err.message).includes('expired')",
  "String(body.error ?? '').includes('expired')",
  '/already exists/i.test(message)',
  'RE.exec(body.error)',
  "message === 'expired'",
  "'expired' !== lastMessage",
  'marker.message === RETRY_MESSAGE',
  "error.includes('expired')",
  "error === 'Too Many Requests'",
]

const ALLOWED = [
  "error === 'not_found'",
  "body.error !== 'not_found'",
  "err.code === 'already_exists'",
  'err.status === 404',
  "message === ''",
  'message === previous',
  "name.includes('x')",
  "String(count).includes('4')",
  "String(body.error) === 'not_found'",
  '/expired/.test(label)',
  'MESSAGES.includes(message)',
]

for (const expression of FLAGGED) {
  test(`flags ${expression}`, () => {
    const found = check(`export const result = ${expression}\n`)
    assert.equal(found.length, 1)
    assert.ok(found[0].message.includes(`\`${expression}\``), found[0].message)
  })
}

for (const expression of ALLOWED) {
  test(`allows ${expression}`, () => {
    assert.deepEqual(check(`export const result = ${expression}\n`), [])
  })
}

test('flags each case of a switch over error text, and only phrases over `error`', () => {
  const linesOver = (subject, ...values) =>
    check(
      `switch (${subject}) {\n${values.map(value => `  case ${value}:\n`).join('')}  default:\n}\n`
    ).map(({ line }) => line)
  assert.deepEqual(linesOver('err.message', "'expired'", 'RETRY_MESSAGE', "''"), [2, 3])
  assert.deepEqual(linesOver('error', "'not_found'", "'Too Many Requests'"), [3])
  assert.deepEqual(linesOver('err.code', "'Too Many Requests'"), [])
})

test('follows one local variable, and stops at a parameter that hides it', () => {
  const uses = "lower.includes('expired')"
  assert.equal(
    check(`function f(err) {\n  const lower = err.message.toLowerCase()\n  return ${uses}\n}`)[0]
      .line,
    3
  )
  assert.deepEqual(check(`const lower = err.message\nconst f = lower => ${uses}\n`), [])
  assert.deepEqual(check(`const text = err.message\nconst lower = text\n${uses}\n`), [])
})

test('stops at a block variable that hides an outer one', () => {
  const content = declaration =>
    `const text = err.message\nfunction f() {\n  ${declaration}\n  return text.startsWith('/')\n}\n`
  assert.equal(check(content('')).length, 1)
  assert.deepEqual(check(content('const text = getInput()')), [])
})

for (const [kind, content] of [
  ['parameter', "function send(message: string) {\n  if (message.startsWith('/')) return\n}\n"],
  [
    'block variable',
    "function send() {\n  const message = getInput()\n  if (message.startsWith('/')) return\n}\n",
  ],
]) {
  test(`flags a listed name even when it is a ${kind}`, () => {
    assert.equal(check(content).length, 1)
  })
}

test('identifies a case by its expression, regardless of layout, quotes and comments', () => {
  const [oneLine] = check("const a = err.message.toLowerCase().includes('expired')\n")
  const [broken] = check(
    'const a = err.message\n  // lower case\n  .toLowerCase()\n  .includes(\n    "expired",\n  )\n'
  )
  const [other] = check("const a = err.message.toLowerCase().includes('expired ')\n")
  const [backticks] = check('const a = err.message.toLowerCase().includes(`expired`)\n')
  assert.equal(backticks.key, oneLine.key)
  assert.equal(broken.key, oneLine.key)
  assert.notEqual(other.key, oneLine.key)
})

test('tells tagged templates apart by their raw text', () => {
  const [digits] = check('const a = err.message.match(String.raw`\\d+`)\n')
  const [letters] = check('const a = err.message.match(String.raw`d+`)\n')
  assert.notEqual(digits.key, letters.key)
})

test('parses JSX', () => {
  const found = check(
    "const View = () => <p>{message.includes('x') && <b />}</p>\n",
    'control-ui/a.tsx'
  )
  assert.equal(found.length, 1)
})

test('covers production source only', () => {
  for (const file of [
    'control-ui/app/hosts/[name]/page.tsx',
    'channel-reader/src/main.ts',
    'control-api/src/routes/admin.js',
    'packages/workflow-sdk/src/index.mts',
  ]) {
    assert.ok(noTextDecision.applies(file), file)
  }
  for (const file of [
    'control-ui/components/__tests__/Hosts.tsx',
    'control-ui/lib/save.test.ts',
    'control-ui/e2e/login.ts',
    'tests/e2e/playwright/login.ts',
    'mcp-host/src/fixtures/errors.ts',
    'desktop-app/scripts/bench.mjs',
    'scripts/style-rules/check.mjs',
    'docs/examples/errors.ts',
    'control-ui/next-env.d.ts',
    'control-ui/app/globals.css',
  ]) {
    assert.ok(!noTextDecision.applies(file), file)
  }
})

test('each service has its mode: zero, only new cases, or only notes', () => {
  const severityIn = service =>
    check("message.includes('x')\n", `${service}/src/a.ts`)[0].severityOverride ??
    noTextDecision.severity
  for (const service of [
    'channel-reader',
    'workflow-recipes',
    'workflow-approval-request-reader',
  ]) {
    assert.equal(severityIn(service), 'error', service)
    assert.ok(noTextDecision.onlyNew(`${service}/src/a.ts`), service)
  }
  for (const service of ['control-api', 'desktop-app', 'mcp-host', 'packages/workflow-sdk']) {
    assert.equal(severityIn(service), 'note', service)
    assert.ok(noTextDecision.onlyNew(`${service}/src/a.ts`), service)
  }
  assert.equal(severityIn('control-ui'), 'error')
  assert.ok(!noTextDecision.onlyNew('control-ui/src/a.ts'))
})
