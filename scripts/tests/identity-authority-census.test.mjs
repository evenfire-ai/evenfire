import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CENSUS_PATH,
  NOT_A_READER,
  checkCensus,
  loadCensus,
} from '../ci/check-identity-authority-census.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CHECK = join(REPO_ROOT, 'scripts', 'ci', 'check-identity-authority-census.mjs')
const SERVICES = ['control-api', 'gfs-controller', 'external-rest-api', 'workflow-recipes']
const ADDED_SERVICES = ['new-service', 'packages/new-package']
const LISTED = 'control-api/src/services/admins.ts'

const row = over => ({
  path: LISTED,
  symbol: 'findAdmin',
  reads: ['control_admin_users.id'],
  writes: [],
  kind: 'authority',
  emailLookup: false,
  step: '3',
  ...over,
})

const census = (over = {}) => ({
  steps: { 3: 'Canonical administrator proof', 7: 'Email sign-in' },
  rows: [row()],
  ...over,
})

// A repository with one administrator reader, plus the files of the case.
function repository(t, files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'identity-census-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const all = {
    ...Object.fromEntries(SERVICES.map(name => [`${name}/src/index.ts`, 'export {}\n'])),
    [LISTED]:
      'export async function findAdmin() {\n  return "SELECT id FROM control_admin_users"\n}\n',
    ...files,
  }
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

const violations = (root, value, notReaders = {}) => checkCensus(root, value, notReaders)

function assertOne(found, ...parts) {
  assert.equal(found.length, 1, found.join('\n') || 'no violation')
  for (const part of parts) assert.ok(found[0].includes(part), `${found[0]}\nlacks: ${part}`)
}

test('the committed census matches this repository', () => {
  assert.deepEqual(checkCensus(REPO_ROOT, loadCensus(REPO_ROOT)), [])
})

test('a repository whose places are all listed passes', t => {
  assert.deepEqual(violations(repository(t), census()), [])
})

const TERMS = {
  control_admin_: 'SELECT 1 FROM control_admin_invitations',
  authenticateAdminSession: 'authenticateAdminSession(req)',
  requireAuthForControlUI: 'requireAuthForControlUI(req)',
  verifyAdminToken: 'verifyAdminToken(token)',
  signAdminToken: 'signAdminToken(admin)',
  adminAuth: 'req.adminAuth?.sub',
  findAdmin: 'findAdminByEmail(email)',
  CONTROL_UI_ADMIN_SESSION_COOKIE: 'readCookie(req, CONTROL_UI_ADMIN_SESSION_COOKIE)',
  gfs_desktop_operator_links: 'SELECT 1 FROM gfs_desktop_operator_links',
  gfsDesktopOperatorLinkService: 'gfsDesktopOperatorLinkService.resolveActiveLink(userId)',
  is_administrator: 'SELECT is_administrator FROM users',
  operator_sub: 'SELECT operator_sub FROM administrative_events',
  identity_authority: 'SELECT 1 FROM identity_authority',
  identity_admin_mappings: 'SELECT 1 FROM identity_admin_mappings',
  'INSERT INTO users': 'insert into\n  users (id)',
  'UPDATE users': 'UPDATE users SET name = $1',
  'users by email': 'SELECT id FROM users WHERE lower(email) = lower($1)',
  external_channel_exclusions: 'FROM external_channel_exclusions',
  actor_type: 'SELECT actor_type FROM runs',
}

for (const [term, text] of Object.entries(TERMS)) {
  test(`an added file with ${term} fails by name`, t => {
    const added = 'control-api/src/services/added.ts'
    assertOne(violations(repository(t, { [added]: `// ${text}\n` }), census()), added, term)
  })
}

const READS = '"SELECT id FROM control_admin_users"'
const ROUTER = `export function createThingsRouter() {
  const router = Router()
  router.get('/a', async (req, res) => {
    res.json(1)
  })
`
const SECOND_READERS = {
  'a function': ['second', `async function second() {\n  return ${READS}\n}\n`],
  'a local constant': [
    'second',
    `function second() {\n  const rows = ${READS}\n  return rows\n}\n`,
  ],
  'a statement over two lines': [
    'second',
    'function second() {\n  return `INSERT INTO\n    users (id)`\n}\n',
  ],
  'a constant': ['second', `export const second = async () =>\n  ${READS}\n`],
  'a type': ['Second', 'export interface Second {\n  control_admin_id: string\n}\n'],
  'a method': [
    'Store.second',
    `class Store {\n  first() {}\n  private async second(\n    a: string\n  ) {\n    return ${READS}\n  }\n}\n`,
  ],
  'a GET route': [
    'GET /b/:id',
    `${ROUTER}  router.get(\n    '/b/:id',\n    guard,\n    async (req, res) => res.json(req.adminAuth?.sub)\n  )\n  return router\n}\n`,
  ],
  'a helper beside the routes': [
    'limit',
    `${ROUTER}  const limit = rateLimit({\n    keyGenerator: req => req.adminAuth?.sub,\n  })\n  return router\n}\n`,
  ],
  'a function that renames what it imports': [
    'second',
    "import { findAdminById as load } from './things.js'\nfunction second() {\n  return load(1)\n}\n",
  ],
  'a function that uses the whole administrator service': [
    'second',
    "import * as service from './adminAuthService.js'\nfunction second() {\n  return service.deleteControlAdmin(1)\n}\n",
  ],
  'a function that calls the administrator service': [
    'second',
    "import {\n  type Thing,\n  deleteControlAdmin,\n} from './adminAuthService.js'\nfunction second() {\n  return deleteControlAdmin(1)\n}\n",
  ],
}
const FIRST = `export async function findAdmin() {\n  return ${READS}\n}\n`

for (const [form, [symbol, text]] of Object.entries(SECOND_READERS)) {
  test(`a second reader in a listed file fails by name: ${form}`, t => {
    const root = repository(t, { [LISTED]: `${text}${FIRST}` })
    assertOne(violations(root, census()), LISTED, `${symbol} is not in the census`)
    assert.deepEqual(violations(root, census({ rows: [row(), row({ symbol })] })), [])
  })
}

test('the reader named is the nearest declaration above, also after a listed one', t => {
  const root = repository(t, { [LISTED]: `${FIRST}\nfunction second() {\n  return ${READS}\n}\n` })
  assertOne(violations(root, census()), LISTED, 'second')
})

test('a comment or an import in a listed file is not a reader', t => {
  const text = `import { findAdminById } from './things.js'
/*
export { findAdminById } from './things.js'
*/
// control_admin_users
function second() {
  /* control_admin_users,
   * control_admin_users */
  // control_admin_users
  return \`
    -- control_admin_users
    SELECT 1\`
}
`
  assert.deepEqual(violations(repository(t, { [LISTED]: `${text}${FIRST}` }), census()), [])
})

const PASSED_ON = {
  'a name with a term': "export { findAdminById } from './things.js'",
  'a name with a term, renamed': "export { findAdminById as loadOwner } from './things.js'",
  'a name from a module with a term': "export { loadOwner } from './adminAuthService.js'",
  'a whole module with a term': "export * from './adminAuthService.js'",
  'a type': "export type { Link } from './gfsDesktopOperatorLinkService.js'",
  'one name of several': "export {\n  one,\n  findAdminById as two,\n} from './things.js'",
}

for (const [form, line] of Object.entries(PASSED_ON)) {
  test(`a file may not pass on a reader of another module: ${form}`, t => {
    const module = line.split("'")[1]
    // In a listed file, where a row for the name does not help either, and in a new one.
    const text = `const first = 1\n${line}\n`
    const listed = repository(t, { [LISTED]: `${text}${FIRST}` })
    assertOne(violations(listed, census()), LISTED, 'line 2', module)
    const added = 'control-api/src/services/added.ts'
    assertOne(violations(repository(t, { [added]: text }), census()), added, 'line 2', module)
  })
}

test('a file may pass on what has no term', t => {
  const text = "export { one } from './things.js'\nexport * from './others.js'\n"
  assert.deepEqual(violations(repository(t, { [LISTED]: `${text}${FIRST}` }), census()), [])
})

test('an export in a shell script is not taken for one of a module', t => {
  const path = 'deploy/names.sh'
  const root = repository(t, { [path]: 'export "control_admin_names=1"\n' })
  assertOne(violations(root, census()), path, 'not in the census')
})

test('a statement before an `export ... from` is not taken for a part of it', t => {
  const passedOn = "export { one } from './things.js'\n"
  const type = 'export interface Second {\n  control_admin_id: string\n}\n'
  const root = repository(t, { [LISTED]: `${type}${passedOn}${FIRST}` })
  assertOne(violations(root, census()), LISTED, 'Second is not in the census')

  const after = `const one = 1\nexport default one\nexport * from './adminAuthService.js'\n`
  const other = repository(t, { [LISTED]: `${after}${FIRST}` })
  assertOne(violations(other, census()), LISTED, 'line 3')
})

test('a new file is reported with the names that need a row', t => {
  const added = 'control-api/src/services/added.ts'
  const text = `function one() {\n  return ${READS}\n}\nfunction two() {\n  return ${READS}\n}\n`
  const found = violations(repository(t, { [added]: text }), census())
  assert.equal(found.length, 2, found.join('\n'))
  assert.ok(found[0].startsWith(`${added}: one `) && found[1].startsWith(`${added}: two `))
})

test('a changing route that also has a term is reported once', t => {
  const path = 'control-api/src/routes/admin/things.ts'
  const text = "router.post('/a', (req, res) => res.json(req.adminAuth))\n"
  assertOne(violations(repository(t, { [path]: text }), census()), path, 'POST /a', 'adminAuth')
})

test('a match above every declaration of a listed file fails with its line', t => {
  const root = repository(t, { [LISTED]: `\nrun(${READS})\n${FIRST}` })
  assertOne(violations(root, census()), LISTED, 'line 2')
})

test('a named exception with a reason replaces the row, for one term of one place', t => {
  const type = 'interface Settings {\n  adminAuthLimit: number\n}\n'
  const name = `${LISTED}: Settings: adminAuth`
  const root = repository(t, { [LISTED]: `${type}${FIRST}` })
  assertOne(violations(root, census()), LISTED, 'Settings')
  assert.deepEqual(violations(root, census(), { [name]: 'a limit' }), [])
  assertOne(violations(root, census(), { [name]: ' ' }), name, 'reason')
  const listed = census({ rows: [row(), row({ symbol: 'Settings' })] })
  assertOne(violations(root, listed, { [name]: 'a limit' }), name, 'not needed')

  // Another place of the same file, and another term in the same place.
  const path = 'control-api/src/config.ts'
  const exception = { [`${path}: Settings: adminAuth`]: 'a limit' }
  const alone = `${type}function second() {\n  return ${READS}\n}\n`
  const found = violations(repository(t, { [path]: alone }), census(), exception)
  assertOne(found, path, 'second is not in the census')
  const more = type.replace('}', '  control_admin_id: string\n}')
  const other = violations(repository(t, { [path]: more }), census(), exception)
  assertOne(other, path, 'Settings is not in the census', 'control_admin_')
  assert.ok(!other[0].includes('adminAuth'), other[0])
})

test('an exception can stand for a term of a whole file', t => {
  for (const [path, text] of [
    ['deploy/names.yaml', 'name: control_admin_names'],
    ['deploy/names.sh', 'echo control_admin_names'],
    ['mcp-host/src/names.ts', '// control_admin_names'],
  ]) {
    const root = repository(t, { [path]: text })
    assertOne(violations(root, census()), path)
    assert.deepEqual(violations(root, census(), { [`${path}: control_admin_`]: 'a name' }), [])
    const more = repository(t, { [path]: `${text} operator_sub` })
    const found = violations(more, census(), { [`${path}: control_admin_`]: 'a name' })
    assertOne(found, path, 'operator_sub')
  }
})

test('an exception that no longer has a match fails', t => {
  for (const name of [`${LISTED}: gone: adminAuth`, `${LISTED}: control_admin_`, LISTED + ': x']) {
    assertOne(violations(repository(t), census(), { [name]: 'a limit' }), name, 'not needed')
  }
})

test('an exception does not replace the row of a changing route', t => {
  const path = 'control-api/src/routes/admin/things.ts'
  const text = "router.post('/a', (req, res) => res.json(req.adminAuth))\n"
  const exception = { [`${path}: POST /a: adminAuth`]: 'a key' }
  assertOne(violations(repository(t, { [path]: text }), census(), exception), path, 'POST /a')
})

test('the exceptions of the check name files of this repository', () => {
  for (const name of Object.keys(NOT_A_READER)) {
    assert.ok(existsSync(join(REPO_ROOT, name.split(': ')[0])), name)
  }
})

for (const service of [...SERVICES, ...ADDED_SERVICES]) {
  test(`an added file in ${service} fails by name, whatever its folder and extension`, t => {
    for (const added of [`${service}/src/deep/down/added.ts`, `${service}/tools/added.sql`]) {
      const root = repository(t, { [added]: 'SELECT 1 FROM control_admin_users' })
      assertOne(violations(root, census()), added)
    }
  })
}

test('a linked directory is searched', t => {
  const root = repository(t, { 'docs/shared/admins.ts': 'SELECT 1 FROM control_admin_users' })
  symlinkSync(join(root, 'docs/shared'), join(root, 'control-api/src/shared'))
  assertOne(violations(root, census()), 'control-api/src/shared/admins.ts')
})

const ROUTE_FILES = [
  'control-api/src/routes/admin/things.ts',
  'control-api/src/routes/gfs/things.ts',
  'control-api/src/routes/workflows/things.ts',
  'control-api/src/routes/registry.ts',
]

for (const path of ROUTE_FILES) {
  test(`a new changing route in ${path} fails by name`, t => {
    for (const method of ['post', 'put', 'patch', 'delete', 'all', 'use']) {
      const root = repository(t, {
        [path]: `router.get('/a', h)\nrouter.${method}(\n  '/a/:id',\n  h\n)\n`,
      })
      assertOne(violations(root, census()), path, `${method.toUpperCase()} /a/:id`)
    }
  })
}

test('a listed changing route passes, also with a path built from a constant', t => {
  const path = ROUTE_FILES[0]
  const root = repository(t, {
    [path]:
      "router.post(`${BASE}/:id`, h)\nrouter.put(definition.path, h)\nrouter.delete('/b', h)\n",
  })
  const rows = ['POST ${BASE}/:id', 'PUT definition.path', 'DELETE /b'].map(symbol =>
    row({ path, symbol })
  )
  assert.deepEqual(violations(root, census({ rows: [row(), ...rows] })), [])
})

test('a changing route under /admin needs a row in every file of control-api', t => {
  for (const path of ['control-api/src/routes/things.ts', 'control-api/src/things/router.ts']) {
    for (const [text, symbol] of [
      ["router.post('/admin/things', h)\n", 'POST /admin/things'],
      ["const BASE = '/admin/things'\nrouter.put(`${BASE}/:id`, h)\n", 'PUT ${BASE}/:id'],
      ["app.use('/admin', h)\n", 'USE /admin'],
    ]) {
      const root = repository(t, { [path]: text })
      assertOne(violations(root, census()), path, symbol)
      const listed = census({ rows: [row(), row({ path, symbol })] })
      assert.deepEqual(violations(root, listed), [])
    }
    const others =
      "router.get('/admin/things', h)\nrouter.post('/administer', h)\nrouter.post('/a', h)\n"
    assert.deepEqual(violations(repository(t, { [path]: others }), census()), [])
  }
})

test('a nested router or a guard without a path is not a route', t => {
  const path = ROUTE_FILES[0]
  const text = 'router.use(createThingsRouter(gateway))\nrouter.use(guard)\nitems.delete(key)\n'
  assert.deepEqual(violations(repository(t, { [path]: text }), census()), [])
})

test('a statement on users is found in every spelling', t => {
  const added = 'control-api/src/services/added.ts'
  for (const text of [
    'INSERT INTO public.users',
    'update "users" set',
    'UPDATE ONLY public.users\n   SET name = $1',
    'UPDATE users u SET',
    'UPDATE users AS u SET',
  ]) {
    assertOne(violations(repository(t, { [added]: text }), census()), added)
  }
  for (const text of ['UPDATE users_archive SET x\nINSERT INTO users_old', '<b>Update users</b>']) {
    assert.deepEqual(violations(repository(t, { [added]: text }), census()), [])
  }
})

test('a lookup of users by email is found in every spelling', t => {
  const added = 'control-api/src/services/added.ts'
  for (const text of [
    'SELECT id FROM users WHERE email = $1',
    "SELECT 1\n  FROM users u\n WHERE u.lifecycle_state = 'active'\n   AND lower(trim(u.email)) = $1",
    'SELECT 1 FROM teams t LEFT JOIN users u ON lower(u.email) = lower(t.email)',
    'SELECT 1 FROM public.users WHERE email IN ($1, $2)',
    'SELECT 1 FROM "users" WHERE email ILIKE $1',
    'SELECT 1 FROM users WHERE email LIKE $1',
    'select 1 from users where email = $1',
  ]) {
    const root = repository(t, { [added]: text })
    assertOne(violations(root, census()), added, 'users by email')
  }
  for (const text of [
    'SELECT email FROM users WHERE id = $1',
    'SELECT 1 FROM users_archive WHERE email = $1',
    'SELECT 1 FROM users; SELECT 1 FROM teams WHERE email = $1',
    'one(`SELECT 1 FROM users`)\ntwo(`SELECT 1 FROM teams WHERE email = $1`)',
  ]) {
    assert.deepEqual(violations(repository(t, { [added]: text }), census()), [])
  }
})

test('a changing route whose path cannot be read fails', t => {
  const path = ROUTE_FILES[0]
  const root = repository(t, { [path]: "router.post(['/a', '/b'], h)\n" })
  assertOne(violations(root, census()), path, 'line 1')
  const chained = repository(t, { [path]: "router.route('/a').post(h)\n" })
  assertOne(violations(chained, census()), path, 'line 1')
})

const LEFT_OUT = [
  'control-api/node_modules/pkg/index.js',
  'control-api/dist/index.js',
  'packages/shared/dist/index.js',
  'profile-ui/.next/server/index.js',
  'control-api/test/admins.ts',
  'workflow-recipes/tests/admins.ts',
  'control-api/src/services/__tests__/admins.ts',
  'control-api/src/services/admins.test.ts',
  'control-api/src/services/admins.spec.ts',
  'control-api/src/services/admins.testFixtures.ts',
  'gfs-controller/bench/admins.ts',
  'desktop-app/scripts/bench-chat-open/admins.mjs',
  'mcp-host/vitest.config.ts',
  'mcp-host/vitest.unit.config.mts',
  'control-api/src/migrations/admins.ts',
  'control-api/README.md',
  'docs/admins.sql',
  'scripts/seed-admins.sh',
  'tests/admins.ts',
  '.cache/admins.ts',
]

for (const path of LEFT_OUT) {
  test(`${path} is not a production file`, t => {
    const root = repository(t, { [path]: 'SELECT 1 FROM control_admin_users' })
    assert.deepEqual(violations(root, census()), [])
  })
}

test('what git ignores is not searched, unless it is in git', t => {
  const text = 'SELECT 1 FROM control_admin_users'
  const root = repository(t, {
    '.gitignore': 'out/\n*.local.sql\n',
    'out/main.js': text,
    'desktop-app/out/main.js': text,
    'desktop-app/a.local.sql': text,
  })
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0)
  assert.equal(violations(root, census()).length, 3)
  git('init', '--quiet')
  assert.deepEqual(violations(root, census()), [])
  git('add', '--force', 'desktop-app/out/main.js')
  assertOne(violations(root, census()), 'desktop-app/out/main.js')
  writeFileSync(join(root, 'desktop-app/added.sql'), text)
  assert.equal(violations(root, census()).length, 2)
})

test('a production file with a name like a left out one is searched', t => {
  const names = [
    'control-api/src/distribution/admins.ts',
    'control-api/src/docs/admins.ts',
    'control-api/scripts/admins.ts',
    'control-api/src/test/admins.ts',
    'control-api/src/services/billingFixtureAdapter.ts',
    'control-api/src/services/slackAuthTest.ts',
    'control-api/src/services/migrations/admins.ts',
    'gfs-controller/src/bench/admins.ts',
    'control-api/src/vitest.config.ts',
    'desktop-app/scripts/admins.mjs',
    'gfs-controller/src/migrations/admins.ts',
  ]
  for (const path of names) {
    const root = repository(t, { [path]: 'SELECT 1 FROM control_admin_users' })
    assertOne(violations(root, census()), path)
  }
})

const IMPORTS = [
  "import { x } from './admins.testFixtures.js'",
  "export * from './admins.testFixtures.js'",
  "import './admins.testFixtures.js'",
  "const x = await import('./admins.testFixtures.js')",
  "const x = require('./admins.testFixtures')",
  "import { x } from './__tests__/admins.js'",
  "import { x } from '../../test/admins.js'",
]

for (const line of IMPORTS) {
  test(`a production file may not use a left out file: ${line}`, t => {
    const path = 'control-api/src/services/user.ts'
    assertOne(violations(repository(t, { [path]: `${line}\n` }), census()), path, 'left out')
  })
}

test('a script may use build output, which comes from searched files', t => {
  const path = 'control-api/scripts/snapshot.mjs'
  const root = repository(t, { [path]: "import { x } from '../dist/services/client.js'\n" })
  assert.deepEqual(violations(root, census()), [])
})

test('only the schema module may use a migration; any file may read its name', t => {
  const run = "import { applyThing } from './migrations/thing.js'\n"
  assert.deepEqual(violations(repository(t, { 'control-api/src/db.ts': run }), census()), [])
  assertOne(
    violations(repository(t, { 'control-api/src/app.ts': run }), census()),
    'control-api/src/app.ts',
    'left out'
  )
  const name = "import { THING_MIGRATION } from './migrations/thing.js'\n"
  assert.deepEqual(violations(repository(t, { 'control-api/src/app.ts': name }), census()), [])
})

test('a file may use the part of a migration that is named for it, and no other', t => {
  const path = 'control-api/src/services/identity/authorityRecord.ts'
  const using = names =>
    repository(t, { [path]: `import { ${names} } from '../../migrations/a.js'\n` })
  assert.deepEqual(violations(using('createAuthorityTable'), census()), [])
  assertOne(violations(using('createAuthorityTable, applyThing'), census()), path, 'left out')
  const other = {
    'control-api/src/app.ts': "import { createAuthorityTable } from './migrations/a.js'\n",
  }
  assertOne(violations(repository(t, other), census()), 'control-api/src/app.ts', 'left out')
})

test('a step that does not exist fails', t => {
  assertOne(violations(repository(t), census({ rows: [row({ step: '99' })] })), LISTED, '"99"')
  assertOne(violations(repository(t), census({ rows: [row({ step: 3 })] })), LISTED, 'step')
  const inherited = census({ rows: [row({ step: 'toString' })] })
  assertOne(violations(repository(t), inherited), LISTED, 'toString')
})

test('a missing step fails where one is required', t => {
  const root = repository(t)
  for (const over of [
    { kind: 'authority' },
    { kind: 'credential' },
    { kind: 'ordinary', emailLookup: true },
    { kind: 'history', emailLookup: true },
  ]) {
    assertOne(violations(root, census({ rows: [row({ ...over, step: null })] })), LISTED, 'step')
  }
  for (const kind of ['history', 'ordinary']) {
    assert.deepEqual(violations(root, census({ rows: [row({ kind, step: null })] })), [])
  }
})

test('an unknown kind fails', t => {
  assertOne(
    violations(repository(t), census({ rows: [row({ kind: 'admin' })] })),
    LISTED,
    '"admin"'
  )
})

test('a row with a wrong shape fails', t => {
  const root = repository(t)
  for (const [over, part] of [
    [{ reads: 'control_admin_users' }, 'reads'],
    [{ writes: [''] }, 'writes'],
    [{ reads: [], writes: [] }, 'reads or writes nothing'],
    [{ emailLookup: undefined }, 'emailLookup'],
    [{ note: 'x' }, 'note'],
  ]) {
    assertOne(violations(root, census({ rows: [row(over)] })), LISTED, part)
  }
})

test('a duplicate row fails', t => {
  const root = repository(t)
  const again = row({ kind: 'history', step: null })
  assertOne(violations(root, census({ rows: [row(), again] })), LISTED, 'findAdmin', 'twice')
})

test('a path that is gone fails', t => {
  const gone = row({ path: 'control-api/src/services/gone.ts' })
  assertOne(violations(repository(t), census({ rows: [row(), gone] })), gone.path, 'does not exist')
})

test('a path that is not written from the root of the repository fails', t => {
  const root = repository(t)
  for (const path of [`../${basename(root)}/${LISTED}`, `./${LISTED}`, join(root, LISTED)]) {
    const again = row({ path })
    assertOne(violations(root, census({ rows: [row(), again] })), path, 'does not exist')
  }
})

test('a symbol that is gone fails, and a comment or a call does not keep it', t => {
  // A name that is not a search term, so that only the missing symbol is reported.
  const listed = census({ rows: [row({ symbol: 'listOwners' })] })
  for (const text of [
    '',
    '// function listOwners() {}\n',
    '/**\n * function listOwners() {}\n */\n',
    'const admin = listOwners()\n',
    'function listOwnersById() {}\n',
    '  listOwners(id)\n',
    '  listOwners: string\n',
    "// router.post('/a', h)\n",
  ]) {
    const root = repository(t, { [LISTED]: text })
    assertOne(violations(root, listed), LISTED, 'listOwners', 'no longer')
    const route = census({ rows: [row({ symbol: 'POST /a' })] })
    assertOne(violations(root, route), LISTED, 'POST /a', 'no longer')
  }
})

test('every form of a declared symbol is found', t => {
  const forms = {
    'a.ts': [
      ['one', 'function one() {}'],
      ['two', 'export default async function two() {}'],
      ['THREE', 'export const THREE = 1'],
      ['Four', 'export abstract class Four {\n  private async five(\n    a: string\n  ) {}\n}'],
      ['Four.five', ''],
      ['Six', 'export interface Six {}'],
      ['Seven', 'export type Seven = 1'],
      ['GET /eight', "router.get('/eight', h)"],
      ['USE /nine', "router.use('/nine', h)"],
      ['ten', 'const sql = `\n  CREATE OR REPLACE FUNCTION ten() RETURNS trigger`'],
      ['eleven', 'const more = `\n  CREATE TABLE IF NOT EXISTS eleven (`'],
    ],
    'b.sh': [
      ['twelve', 'twelve() {\n  :\n}'],
      ['TWENTY', 'TWENTY="$(cat file)"'],
    ],
    'c.tsv': [['thirteen', 'thirteen\tnone']],
    'd.yaml': [
      ['FOURTEEN', 'env:\n  - name: FOURTEEN'],
      ['fifteen', 'fifteen: 1'],
    ],
  }
  for (const [file, cases] of Object.entries(forms)) {
    const path = `deploy/${file}`
    const root = repository(t, { [path]: cases.map(([, text]) => text).join('\n') })
    const rows = cases.map(([symbol]) => row({ path, symbol }))
    assert.deepEqual(violations(root, census({ rows: [row(), ...rows] })), [])
    assertOne(violations(root, census({ rows: [row(), row({ path, symbol: 'missing' })] })), path)
  }
  const other = { 'deploy/a.ts': 'class A {\n}\nfunction b() {\n  five(1)\n}\n' }
  const method = row({ path: 'deploy/a.ts', symbol: 'A.five' })
  assertOne(violations(repository(t, other), census({ rows: [row(), method] })), 'A.five')
})

test('an unknown top-level key fails, so a second list cannot come back', t => {
  const root = repository(t)
  for (const key of ['withoutStep', 'rowsLater']) {
    for (const value of [[], [row({ step: null })]]) {
      assertOne(violations(root, census({ [key]: value })), CENSUS_PATH, key)
    }
  }
  assert.deepEqual(violations(root, census({ description: ['x'], external: 'y' })), [])
})

test('a place in another list does not count as listed', t => {
  const found = violations(repository(t), census({ rows: [], withoutStep: [row()] }))
  assert.ok(
    found.some(violation => violation.startsWith(`${LISTED}: findAdmin is not in the census`)),
    found.join('\n')
  )
})

test('the command names the file and fails', t => {
  const added = 'gfs-controller/src/added.ts'
  const root = repository(t, {
    [added]: 'SELECT actor_type',
    [CENSUS_PATH]: JSON.stringify(census()),
  })
  const run = () => spawnSync(process.execPath, [CHECK, '--root', root], { encoding: 'utf8' })
  const failed = run()
  assert.equal(failed.status, 1)
  assert.ok(failed.stderr.includes(added), failed.stderr)

  // The message has to be enough for somebody who has never seen the census.
  const example = failed.stderr.split('\n').find(line => line.trim().startsWith('{'))
  assert.deepEqual(Object.keys(JSON.parse(example)), Object.keys(row()))
  for (const part of [CENSUS_PATH, 'administrators are moving', 'step', 'null', 'NOT_A_READER']) {
    assert.ok(failed.stderr.includes(part), `${failed.stderr}\nlacks: ${part}`)
  }
  rmSync(join(root, added))
  const passed = run()
  assert.equal(passed.status, 0, passed.stderr)
  assert.ok(passed.stdout.includes('1 row'), passed.stdout)
})

test('the command fails on a census that is missing or not JSON', t => {
  for (const files of [{}, { [CENSUS_PATH]: '{' }, { [CENSUS_PATH]: '{}' }]) {
    const root = repository(t, files)
    const run = spawnSync(process.execPath, [CHECK, '--root', root], { encoding: 'utf8' })
    assert.equal(run.status, 1)
    assert.ok(run.stderr.includes(CENSUS_PATH), run.stderr)
  }
})
