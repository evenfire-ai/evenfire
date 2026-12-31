// Only the two sign-in helpers know what an administrator signs in with, which is a
// username or an email address, depending on the accounts of the installation:
// scripts/lib/admin-login.sh and tests/e2e/helpers/adminLogin.ts. A script or a test
// that posts to the sign-in or to the first setup by itself works with one of the two
// only. This test refuses it, and also a browser test that types a fixed username, and a
// script of the helper that shows the password under `bash -x`.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SEARCHED = [
  'scripts',
  'tests',
  'tools',
  'deploy',
  'control-ui/e2e',
  'desktop-app/test',
  'desktop-app/scripts',
  'profile-ui',
  '.github',
  'Makefile',
]

// The file, how many lines of it name one of the two routes, and why it may. The number
// is there so that a request that is added to one of these files is noticed too.
const ALLOWED = {
  'scripts/lib/admin-login.sh': [2, 'the helper for scripts'],
  'tests/e2e/helpers/adminLogin.ts': [1, 'the helper for tests'],
  'deploy/scripts/identity-migration-client.sh': [
    1,
    'operators copy this one file; it runs before the switch only, with the old accounts',
  ],
  'scripts/e2e/unified-identity-cutover.sh': [
    1,
    'wants the refusal: the helper sends no password while the accounts cannot be verified',
  ],

  // They answer the request, or compare what was recorded.
  'scripts/tests/admin-login-helper.test.mjs': [2, 'tests the helper'],
  'scripts/tests/test-admin-login-helper.sh': [3, 'tests the helper'],
  'scripts/tests/test-identity-migration-client.sh': [1, 'stands for control-api'],
  'scripts/tests/test-identity-migration-rehearsal.sh': [2, 'stands for control-api'],
  'scripts/tests/test-e2e-seed-port-forward.sh': [8, 'stands for control-api'],
  'scripts/tests/test-plugin-workload-sdk-auth-bootstrap.sh': [1, 'stands for control-api'],
  'scripts/tests/measure-control-api-authorize-memory.test.mjs': [4, 'stands for control-api'],
  'scripts/tests/fixtures/slack-lane-kubectl-stub.pl': [1, 'stands for control-api'],
  'scripts/e2e/e2e-hcc-storage-layout-switch.test.mjs': [1, 'stands for control-api'],
  'desktop-app/test/adminCreateTeamForUser.test.ts': [2, 'stands for control-api'],

  // They wait for the request that the sign-in form of Control UI sends.
  'control-ui/e2e/artifact-full-flow.spec.ts': [1, 'waits for the answer to the form'],
  'control-ui/e2e/qa-recorder-admin-rate-limit-recovery.spec.ts': [
    1,
    'waits for the answer to the form',
  ],
  'tests/e2e/playwright/helpers/visible-login.ts': [1, 'waits for the answer to the form'],
  'tests/e2e/playwright/control-ui/unified-administrators.spec.ts': [
    1,
    'waits for the answer to the form, a refusal too',
  ],

  // They only name the route.
  'scripts/minikube/full-setup.sh': [4, 'messages'],
  'scripts/e2e/seed-e2e-data.sh': [2, 'messages'],
  'scripts/tests/test-minikube-full-setup.sh': [1, 'a message'],
  'desktop-app/test/e2e-playwright/gfsDesktopOperatorParityContract.ts': [
    1,
    'the name for messages',
  ],
}

// The path of the sign-in or of the first setup, also when the last part of it, or the
// first, comes from somewhere else. The other routes there need no name.
const ROUTE = /admin\/auth(?!\/(?:capabilities|logout|me)\b|\.ts\b)|\bauth\/(?:login|setup)\b/
const COMMENT = /^\s*(?:#|\/\/|\/\*|\*(?:\s|\/?$))/

const routeLines = text =>
  text.split('\n').filter(line => ROUTE.test(line) && !COMMENT.test(line)).length

// The first field of the form has the id `cu-login-user`. Older tests find it by its
// place, so what is typed is looked at as well.
const TYPED = /\.(?:fill|type|pressSequentially)\((.*)/
const LOGIN_FIELD = /cu-login-user|CUI_AUTH\.USERNAME_INPUT/
const FIXED_USERNAME = /\b\w*ADMIN_USER(?:NAME)?\b|\bcredentials\.username\b|['"`]admin['"`]/

// It edits the username of an administrator in the settings, not in the sign-in form.
const EDITS_A_USERNAME = 'control-ui/e2e/qa-recorder-settings-account.spec.ts'

const typesFixedUsername = line => {
  const typed = TYPED.exec(line)?.[1]
  if (!typed || COMMENT.test(line) || typed.includes('adminSignInName')) return false
  return FIXED_USERNAME.test(typed) || (LOGIN_FIELD.test(line) && !/email/i.test(typed))
}

// With the files that are not committed yet, so that it fails before the commit.
const files = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SEARCHED],
  { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
)
  .split('\0')
  .filter(file => file && !/\.(?:md|png|jpe?g|gif|ico|pdf|woff2?|zip|gz)$/.test(file))
  .filter(file => file !== 'scripts/tests/admin-login-callers.test.mjs')
  // A file that was deleted and not staged is still in the index.
  .filter(file => existsSync(path.join(ROOT, file)))
const read = file => readFileSync(path.join(ROOT, file), 'utf8')

test('no file outside the helpers posts to the sign-in or to the first setup', () => {
  assert.ok(files.length > 500, `only ${files.length} files were found`)
  const found = {}
  const allowed = {}
  for (const file of files) {
    const count = routeLines(read(file))
    if (count > 0) found[file] = count
  }
  for (const [file, [count]] of Object.entries(ALLOWED)) allowed[file] = count
  assert.deepEqual(
    found,
    allowed,
    'use admin_login of scripts/lib/admin-login.sh, or adminLogin of tests/e2e/helpers/adminLogin.ts'
  )
})

test('no browser test types a fixed username into the sign-in form', () => {
  const found = files
    .filter(file => /\.(?:[cm]?[jt]s|tsx)$/.test(file) && file !== EDITS_A_USERNAME)
    .flatMap(file =>
      read(file)
        .split('\n')
        .filter(typesFixedUsername)
        .map(line => `${file}: ${line.trim()}`)
    )
  assert.deepEqual(found, [], 'type `await adminSignInNameOn(page, username)` instead')
})

// A script that signs in the administrator and a member too. control-api checks one
// password every few seconds for the whole installation, so the second one is refused when
// it comes right after the first.
const MEMBER_ROUTE = /\bauth\/password-login\b/
// The second one is the pause of the rehearsals between two sign-ins.
const IN_TURN = /\badmin_login_in_turn\s+[A-Z_a-z]|\bafter_a_pause\s+\w/

const codeLines = (text, pattern) =>
  text.split('\n').filter(line => pattern.test(line) && !COMMENT.test(line)).length

test('a script that loads the helper sends the sign-in of a member in turn too', () => {
  const signIn = files
    .filter(file => file.endsWith('.sh') && !file.startsWith('scripts/tests/'))
    .map(file => [file, read(file)])
    .filter(([, text]) => text.split('\n').some(line => loads(line, 'admin-login.sh')))
    .map(([file, text]) => [file, codeLines(text, MEMBER_ROUTE), codeLines(text, IN_TURN)])
    .filter(([, sent]) => sent > 0)
  assert.ok(signIn.length >= 6, `only ${signIn.length} scripts sign in both`)
  const found = signIn.filter(([, sent, inTurn]) => inTurn < sent).map(([file]) => file)
  assert.deepEqual(found, [], 'send it with admin_login_in_turn of scripts/lib/admin-login.sh')
})

// The helper turns the trace of `bash -x` off, from the line on that loads it. A script
// that has a password before that line has to do it by itself, before the password.
const TRACE_OFF = '{ set +x; } 2>/dev/null'
const HAS_A_SECRET =
  /\bdotenv_load|\be2e_resolve_admin_password\b|(?:_PASS|PASSWORD|TOKEN|SECRET)\b/i
const loads = (line, name) =>
  /^\s*(?:source|\.)\s/.test(line) &&
  new RegExp(`/${name.replaceAll('.', '\\.')}"?\\s*$`).test(line)

/** The first line with a secret before the helper is loaded, while the trace may be on. */
const tracedSecret = (text, name) => {
  for (const line of text.split('\n')) {
    if (line.trim() === TRACE_OFF || loads(line, name)) return undefined
    if (!COMMENT.test(line) && HAS_A_SECRET.test(line)) return line.trim()
  }
  return undefined
}

test('no script that loads the helper shows a password under `bash -x`', () => {
  const callersOf = name =>
    files.filter(
      file =>
        file.endsWith('.sh') &&
        // The tests have fixtures instead of passwords.
        !file.startsWith('scripts/tests/') &&
        read(file)
          .split('\n')
          .some(line => loads(line, name))
    )
  const direct = callersOf('admin-login.sh').map(file => [file, 'admin-login.sh'])
  // A library that loads the helper is loaded by scripts too.
  const indirect = direct.flatMap(([file]) =>
    callersOf(path.basename(file)).map(caller => [caller, path.basename(file)])
  )
  assert.ok(direct.length >= 18, `only ${direct.length} scripts load the helper`)
  assert.ok(indirect.length >= 2, `only ${indirect.length} scripts load a library that loads it`)
  const found = [...direct, ...indirect].flatMap(([file, name]) => {
    const line = tracedSecret(read(file), name)
    return line ? [`${file}: ${line}`] : []
  })
  assert.deepEqual(found, [], `write \`${TRACE_OFF}\` before this line`)
})

test('the patterns find what they have to find, and nothing else', () => {
  for (const line of [
    'curl -d "$body" "$URL/api/v1/admin/auth/login"',
    'await fetch(`${base}/api/v1/admin/auth/setup`, options)',
    'const url = `${base}/api/v1/admin/auth/${action}`',
    "const AUTH = '/api/v1/admin/auth'",
    'curl "$ADMIN_API/auth/login"',
    // A pattern of `case`, not the end of a comment.
    '    */admin/auth/login) reply 200 ;;',
  ]) {
    assert.equal(routeLines(line), 1, line)
  }
  for (const line of [
    "await fetch('/api/v1/admin/auth/me')",
    'curl "$URL/api/v1/admin/auth/capabilities"',
    '# POST /api/v1/admin/auth/login signs in',
    ' * see control-api/src/routes/admin/auth.ts',
    'the shape of control-api/src/routes/admin/auth.ts',
  ]) {
    assert.equal(routeLines(line), 0, line)
  }

  for (const line of [
    'await inputs.nth(0).fill(ADMIN_USER)',
    'await field.fill(process.env.TEST_ADMIN_USERNAME)',
    "await page.fill('#cu-login-user', name)",
    "await page.locator('#cu-login-user').fill('admin')",
    'await page.getByRole("textbox").first().pressSequentially(credentials.username)',
  ]) {
    assert.ok(typesFixedUsername(line), line)
  }
  for (const line of [
    'await inputs.nth(0).fill(await adminSignInNameOn(page, ADMIN_USER))',
    "await page.fill('#cu-login-user', await adminSignInNameOn(page, 'admin'))",
    "await page.locator('#cu-login-user').fill(this.operatorEmail)",
    'await inputs.nth(1).fill(ADMIN_PASS)',
  ]) {
    assert.ok(!typesFixedUsername(line), line)
  }

  const load = 'source "${SCRIPT_DIR}/../lib/admin-login.sh"'
  for (const line of [
    'ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"',
    'dotenv_load_canonical_root "${REPO_ROOT}"',
    'E2E_ADMIN_AUTH="${E2E_CONTROL_API_ADMIN_TOKEN:-}"',
  ]) {
    assert.equal(tracedSecret(`${line}\n${load}`, 'admin-login.sh'), line)
    assert.equal(tracedSecret(`${load}\n${line}`, 'admin-login.sh'), undefined, line)
    assert.equal(tracedSecret(`${TRACE_OFF}\n${line}\n${load}`, 'admin-login.sh'), undefined, line)
  }
  for (const line of ['# ADMIN_PASSWORD is needed', 'source "${SCRIPT_DIR}/load-dotenv.sh"']) {
    assert.equal(tracedSecret(`${line}\n${load}`, 'admin-login.sh'), undefined, line)
  }
})
