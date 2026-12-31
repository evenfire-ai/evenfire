#!/usr/bin/env node
// Keeps docs/architecture/identity-authority-census.json complete: the list of
// every place that reads or writes administrator identity. Until the old accounts
// are gone, each place has to know both kinds, so one that is not on the list
// would be forgotten.
//
// The check fails when
//   - a production file contains one of SEARCH_TERMS and the census does not name
//     the place. In TypeScript the place is the declaration around the match: a
//     function, a method, a route, a constant or a type. In other files it is the
//     file. A term that needs no row there is named in NOT_A_READER with the reason;
//     Every top-level folder is searched, except those of NOT_SEARCHED, so a new
//     service is searched from its first day;
//   - a route that is not a GET, or a handler mounted with `use` and a path, is not
//     in the census. This holds for ROUTE_FILES, and for the routes under `/admin`
//     in all of control-api. Most of them contain none of the terms, because the
//     guard is mounted above them;
//   - a TypeScript file has an `export ... from` whose module or name has a term.
//     Whoever uses the name from there would not be found;
//   - a listed path or symbol no longer exists, a row is listed twice, or a row
//     has an unknown kind, a step that does not exist, or no step where one is
//     needed (`authority`, `credential`, and every lookup by email address).
//
// What it does not search: the folders of NOT_SEARCHED, folders with a dot in front
// such as .github, files at the top level such as the Makefile, tests, and the
// migrations of control-api. So a new migration that leaves a trigger on
// administrators passes.
//
// What it cannot see in a file that it searches:
//   - a further read inside a declaration that has a row, such as the list of
//     migrations in db.ts, and a second read in a listed file that is not TypeScript;
//   - a reader that contains none of the terms, such as a call over HTTP;
//   - an `UPDATE users` with a quoted alias, a comment or a concatenation before SET;
//   - outside ROUTE_FILES, a router whose `/admin` path comes from an imported constant;
//   - a name that is imported in one statement and exported again in another.
// Rows for those are written by hand.
//
// A place that needs no change has `step` null. Only `history` and `ordinary`
// may have that. There is one list: a key that the census does not know fails the
// check, so that places without a step cannot be put aside in a second one.
//
// Usage: check-identity-authority-census.mjs [--root <repository>]
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const CENSUS_PATH = 'docs/architecture/identity-authority-census.json'

// Top-level folders that are no part of a running system. Folders with a dot in
// front (tools of the repository, local caches) are not searched either.
const NOT_SEARCHED = {
  docs: 'text for people',
  scripts:
    'run by developers and CI; outside scripts/tests, those that create an administrator or copy a password have rows',
  tests: 'tests across the services',
}
const SEARCH_TERMS = {
  control_admin_: /control_admin_/i,
  authenticateAdminSession: /authenticateAdminSession/,
  requireAuthForControlUI: /requireAuthForControlUI/,
  verifyAdminToken: /verifyAdminToken/,
  signAdminToken: /signAdminToken/,
  // The session of an administrator on a request, and the module that reads and
  // writes administrators: whatever is imported from it counts as a match.
  adminAuth: /adminAuth/,
  findAdmin: /findAdmin\w/,
  CONTROL_UI_ADMIN_SESSION_COOKIE: /CONTROL_UI_ADMIN_SESSION_COOKIE/,
  'INSERT INTO users': /INSERT\s+INTO\s+(?:public\.)?"?users\b/i,
  // With SET, because "Update users" is also what a button may say.
  'UPDATE users': /UPDATE\s+(?:ONLY\s+)?(?:public\.)?"?users"?(?:\s+(?:AS\s+)?\w+)?\s+SET\b/i,
  // The table alone is no term, because members are read everywhere. An address is
  // how an administrator and a member are found to be the same person.
  'users by email':
    /(?:FROM|JOIN)\s+(?:public\.)?"?users\b[^;`]*?\bemail\b\s*\)*\s*(?:=|IN\b|I?LIKE\b)/i,
  external_channel_exclusions: /external_channel_exclusions/i,
  actor_type: /actor_type/i,
  gfs_desktop_operator_links: /gfs_desktop_operator_links/i,
  // Everybody asks this service, and not the table, whether a member is linked to an
  // administrator.
  gfsDesktopOperatorLinkService: /gfsDesktopOperatorLinkService/,
  is_administrator: /is_administrator/i,
  operator_sub: /operator_sub/i,
  identity_authority: /identity_authority/i,
  identity_admin_mappings: /identity_admin_mappings/i,
}
// Terms that need no row in one place, each with the reason. The key is
// `path: symbol: term`, or `path: term` where the place is the whole file. Every
// other term in that place still fails.
export const NOT_A_READER = {
  'control-api/src/main.ts: main: startAdminRevokedTokenCleanup':
    'starts the cleanup of ended sessions, which has a row',
  'control-api/src/main.ts: shutdown: stopAdminRevokedTokenCleanup':
    'stops the cleanup of ended sessions, which has a row',
  'control-api/src/gfs/externalAuthority.ts: defaultDesktopUserLifecycleGuard: gfsDesktopOperatorLinkService':
    'asks only whether a member is active',
  'control-api/src/services/gfsDesktopOperatorLinkService.ts: GfsDesktopOperatorLinkErrorCode: control_admin_':
    'names of errors',
  'control-api/src/services/gfsDesktopOperatorLinkService.ts: gfsDesktopOperatorLinkService: gfsDesktopOperatorLinkService':
    'the service itself, whose methods have rows',
  'control-api/src/services/gfsDesktopOperatorLinkService.ts: ACTIVE_LINK_KEYS: gfs_desktop_operator_links':
    'names of indexes, to say which side of a link is taken',
  'control-api/src/gfs/externalAuthority.ts: resolvedLink: GfsDesktopOperatorLinkError':
    'turns errors of the link service into answers',
  'control-api/src/routes/admin/canonicalOperatorLinks.ts: STATUS: GfsDesktopOperatorLinkErrorCode':
    'the status code of each error',
  'control-api/src/routes/admin/canonicalOperatorLinks.ts: answered: GfsDesktopOperatorLinkError':
    'turns errors of the link service into answers',
  'control-api/src/routes/admin/oidcSignIn.ts: rateLimits: control_admin_':
    'names of rate limits, which count sign-in attempts and addresses of the network',
  'control-api/src/services/directory/membership.ts: ManagedRetirementRefusal: is_administrator':
    'names of refusals; the function that finds them has a row',
  'external-rest-api/src/services/invitationPasswordService.ts: invitationPasswordDomainError: is_administrator':
    'the name of a refusal of control-api; the function that decides it has a row',
  'external-rest-api/src/services/invitationPasswordService.ts: setupInvitationPassword: is_administrator':
    'the name of a refusal of control-api; the function that decides it has a row',
  'external-rest-api/src/routes/invitations.ts: sendInvitationPasswordError: is_administrator':
    'the answer for a refusal of control-api; the function that decides it has a row',
  'external-rest-api/src/routes/invitations.ts: administratorAcceptedResponse: is_administrator':
    'the answer for a refusal of control-api; the function that decides it has a row',
  'profile-ui/app/invitations/[token]/InvitationClient.tsx: InvitationClient: is_administrator':
    'the name of a refusal of control-api; the function that decides it has a row',
  'profile-ui/lib/invitationErrors.ts: TERMINAL_PASSWORD_ERROR_CODES: is_administrator':
    'the name of a refusal of control-api; the function that decides it has a row',
  'control-api/src/services/identity/canonicalConstraints.ts: LEGACY_SEAL: control_admin_':
    'the name of a constraint; what reads and publishes it has rows',
}
const ROUTE_FILES = /^control-api\/src\/routes\/(?:(?:admin|gfs|workflows)\/|registry\.ts$)/
const ADMIN_PATH = /['"`]\/admin(?:\/|['"`])/
// A route with a literal path under another folder.
const OTHER_ROUTE = /^[A-Z]+ \/(?!admin(?:\/|$))/

// Every file of a service is searched, whatever its folder and extension, except
// the files of these two lists.
//
// Installed packages and build output. Neither can hide a source file:
// .gitignore names them all, and check-tracked-ignored-files.sh fails on a file in
// git that .gitignore names. The list is for a copy without git; where git knows
// the repository, everything that it ignores there is left out.
const NOT_IN_GIT = /(?:^|\/)(?:node_modules|dist|\.next)\//
// Files in git that do not run in production by themselves. A searched file that
// imports one of them fails the check, so none of them can hide a reader.
const LEFT_OUT = [
  // Tests with their fixtures and settings, and benchmarks. The extension is optional
  // because an import may leave it out.
  /^[^/]+\/tests?(?:\/|$)/,
  /(?:^|\/)__tests__(?:\/|$)/,
  /\.(?:test|spec|testFixtures)(?:\.[cm]?[jt]sx?)?$/,
  /^gfs-controller\/bench(?:\/|$)/,
  /^desktop-app\/scripts\/bench-[^/]+(?:\/|$)/,
  /^[^/]+\/vitest(?:\.\w+)?\.config(?:\.[cm]?[jt]s)?$/,
  // Migrations run once, from db.ts, and are never changed afterwards. What they
  // leave behind (tables, triggers) gets its rows by hand: nothing here notices it.
  /^control-api\/src\/migrations(?:\/|$)/,
  // Text for people.
  /\.md$/,
]
const MIGRATIONS = LEFT_OUT.at(-2)
const MIGRATION_CALLER = 'control-api/src/db.ts'
const MIGRATION_NAME = /^[A-Z0-9_]+_MIGRATION$/
// What other files use of a migration, by name. Each of these has a row of its own.
const MIGRATION_PARTS = {
  // An empty database gets the authority record before its first migration.
  'control-api/src/services/identity/authorityRecord.ts': ['createAuthorityTable'],
}

const KINDS = new Set(['authority', 'history', 'credential', 'ordinary'])
const KINDS_WITH_STEP = new Set(['authority', 'credential'])
const CENSUS_KEYS = ['description', 'steps', 'external', 'rows']
const ROW_KEYS = ['path', 'symbol', 'reads', 'writes', 'kind', 'emailLookup', 'step']

const TYPESCRIPT = /\.[cm]?[jt]sx?$/
const TOP_LEVEL =
  /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|const|let|class|interface|type|enum)\s+([\w$]+)/
const METHOD = /^ {2}(?:(?:public|private|protected|static|async|override|get|set)\s+)*([\w$]+)[(<]/
// A function or a constant beside the routes, inside the function that adds them.
const ROUTE_HELPER = /^ {2}(?:(?:async\s+)?function|const)\s+([\w$]+)/
const COMMENTS = /^[ \t]*(?:\/\*[^]*?\*\/|\/\/.*|--.*)/gm
// Only names, `*` and one pair of braces may stand before `from`. Otherwise a type above
// an `export ... from` would count as a part of it, and its fields would go unread.
const IMPORTS =
  /^(?:import|export)\s(?!default\b)(?:[\w$\s,*]*(?:\{[^{}'"`;=()]*\}\s*)?\bfrom\s*)?['"]([^'"]*)['"]/gm
const IMPORTED = /([\w$*]+)(?:\s+as\s+([\w$]+))?\s*(?:[,}]|\bfrom\b)/g

const blank = found => found.replace(/[^\n]/g, ' ')
const termsIn = text => Object.keys(SEARCH_TERMS).filter(term => SEARCH_TERMS[term].test(text))
const isLeftOut = path => LEFT_OUT.some(pattern => pattern.test(path))
const lineAt = (text, index) => text.slice(0, index).split('\n').length
const isText = value => typeof value === 'string' && value.trim() !== ''
const nameOf = row => `${row?.path}: ${row?.symbol}`

export function loadCensus(root) {
  let census
  try {
    census = JSON.parse(readFileSync(join(root, CENSUS_PATH), 'utf8'))
  } catch (error) {
    throw new Error(`${CENSUS_PATH}: ${error.message}`)
  }
  if (!census?.steps || !Array.isArray(census.rows)) {
    throw new Error(`${CENSUS_PATH}: needs \`steps\` and \`rows\``)
  }
  return census
}

// Output and local files of this machine: what git ignores and does not contain.
// A file in git is never on this list. Without git the list is empty, so that
// more is searched and not less.
function ignoredFiles(root) {
  const git = spawnSync(
    'git',
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
    { cwd: root, encoding: 'utf8' }
  )
  const paths = git.status === 0 ? git.stdout.split('\0') : []
  return new Set(paths.map(path => path.replace(/\/$/, '')))
}

// The production files of the services, as paths relative to the root.
function* productionFiles(root, folder, ignored) {
  for (const name of readdirSync(join(root, folder))) {
    const path = `${folder}/${name}`
    if (isLeftOut(path) || NOT_IN_GIT.test(`${path}/`) || ignored.has(path)) continue
    // statSync follows a link, so a linked directory is searched too.
    const found = statSync(join(root, path))
    if (found.isDirectory()) yield* productionFiles(root, path, ignored)
    else if (found.isFile()) yield path
  }
}

function importsOfLeftOutFiles(path, text) {
  const found = []
  const imports = [
    ...text.matchAll(/\b(?:import|export)\s+(?:type\s+)?([^'";]*?)\s*\bfrom\s*['"](\.[^'"]*)['"]/g),
    ...text.matchAll(/\b(?:import|require|new\s+URL)()\s*\(?\s*['"](\.[^'"]*)['"]/g),
  ]
  for (const match of imports) {
    const target = posix.join(posix.dirname(path), match[2])
    if (!isLeftOut(target)) continue
    if (MIGRATIONS.test(target)) {
      const names = match[1]
        .replace(/[{}\s]/g, '')
        .split(',')
        .filter(Boolean)
      if (path === MIGRATION_CALLER) continue
      const isAllowed = name => MIGRATION_NAME.test(name) || MIGRATION_PARTS[path]?.includes(name)
      if (names.length > 0 && names.every(isAllowed)) continue
    }
    found.push(
      `${path}: line ${lineAt(text, match.index)} uses ${target}, which the census search has left out`
    )
  }
  return found
}

// `POST /admin/teams`: the method and the path as they are in the source. A path
// built from a constant keeps its source text, such as `POST ${BASE}/:name`.
function routesOf(text) {
  const routes = []
  const calls =
    /^(?!\s*(?:\/\/|\*)).*?([\w$]+)\s*\.\s*(get|post|put|patch|delete|all|use|route)\s*\(\s*(?:(['"`])(.*?)\3|([\w$.]+))?\s*([,)])?/gm
  for (const match of text.matchAll(calls)) {
    const [, receiver, method, , literal, expression, end] = match
    if (!/(?:router|app)$/i.test(receiver) && !literal?.startsWith('/')) continue
    // `use` with a path mounts a proxy or a guard; without one it only nests a router.
    if (method === 'use' && end !== ',') continue
    const path = end && method !== 'route' ? (literal ?? expression) : undefined
    routes.push({
      line: lineAt(text, match.index),
      changes: method !== 'get',
      symbol: path && `${method.toUpperCase()} ${path}`,
    })
  }
  return routes
}

// The declaration that each line belongs to, which is the nearest one above it:
// in a class the method, in a function that adds routes the route or the helper.
// Null above the first declaration.
function placesOf(text) {
  const lines = text.split('\n')
  const routes = new Map(routesOf(text).map(route => [route.line - 1, route.symbol]))
  const starts = lines.flatMap((line, start) => {
    const [, kind, name] = TOP_LEVEL.exec(line) ?? []
    return name ? [{ start, kind, name }] : []
  })
  return [{ start: 0, name: null }, ...starts].flatMap(({ start, kind, name }, index) => {
    const end = starts[index]?.start ?? lines.length
    const hasRoutes = [...routes.keys()].some(line => line >= start && line < end)
    const inner = kind === 'class' ? METHOD : hasRoutes ? ROUTE_HELPER : null
    let place = name
    return lines.slice(start, end).map((line, offset) => {
      const found = inner?.exec(line)?.[1]
      if (found) place = kind === 'class' ? `${name}.${found}` : found
      place = routes.get(start + offset) ?? place
      return place
    })
  })
}

// The places of a TypeScript file that contain a term, with the terms: the name of
// the declaration, or the number of the line where there is none. Comments and
// import statements do not count, but a name counts when it was imported under a
// name with a term or from a module with one, such as the administrator service.
function matchesOf(text) {
  const matches = new Map()
  const isTerm = value => termsIn(value).length > 0
  if (!isTerm(text)) return matches
  const withImports = text.replace(COMMENTS, blank)
  const code = withImports.replace(IMPORTS, blank)
  const terms = Object.entries(SEARCH_TERMS)
  for (const [statement, from] of withImports.matchAll(IMPORTS)) {
    // `export ... from` gives this file no name to use; passedOn reports it.
    if (statement.startsWith('export')) continue
    for (const [, name, local = name] of statement.matchAll(IMPORTED)) {
      if (isTerm(from) || isTerm(name)) terms.push([local, new RegExp(`\\b${local}\\b`)])
    }
  }
  const places = placesOf(code)
  for (const [term, pattern] of terms) {
    for (const { index } of code.matchAll(new RegExp(pattern, `${pattern.flags}g`))) {
      const line = lineAt(code, index)
      const place = places[line - 1] ?? line
      matches.set(place, (matches.get(place) ?? new Set()).add(term))
    }
  }
  return matches
}

// What a file passes on with `export ... from`. Whoever imports it from there has
// neither the term nor the module in sight, so the check would miss every use. A row
// would not help against that, so there is none for it.
function passedOn(path, text) {
  return [...text.replace(COMMENTS, blank).matchAll(IMPORTS)].flatMap(match => {
    const [statement, from] = match
    const terms = statement.startsWith('export') ? termsIn(statement) : []
    if (terms.length === 0) return []
    const line = lineAt(text, match.index)
    return `${path}: line ${line} passes on ${terms.join(', ')} from ${from}, which hides who uses it. Import it from ${from} where it is used`
  })
}

function declares(path, text, symbol) {
  if (/^[A-Z]+ \S/.test(symbol)) return routesOf(text).some(route => route.symbol === symbol)
  const [name, method] = symbol.split('.').map(part => part.replace(/[^\w-]/g, '\\$&'))
  if (method) {
    const body = new RegExp(`^(?:export )?(?:abstract )?class ${name}\\b[^]*?^}`, 'm').exec(text)
    return (body?.[0] ?? '').split('\n').some(line => METHOD.exec(line)?.[1] === method)
  }
  const forms = TYPESCRIPT.test(path)
    ? [
        `^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\*?\\s+${name}\\b`,
        `^\\s*(?:export\\s+)?(?:abstract\\s+)?(?:const|let|class|interface|type|enum)\\s+${name}\\b`,
        // SQL inside a source file.
        `^\\s*CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:FUNCTION|TRIGGER|TABLE)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${name}\\b`,
      ]
    : [
        // A function or a variable of a shell script, a key of a data file.
        `^${name}(?:\\s*\\(\\)\\s*\\{|=)`,
        `^\\s*(?:-\\s+)?(?:name:\\s*)?${name}(?::|\\t|$)`,
      ]
  return forms.some(form => new RegExp(form, 'm').test(text))
}

function shapeViolations(row, steps) {
  const found = []
  for (const key of Object.keys(row)) {
    if (!ROW_KEYS.includes(key)) found.push(`unknown field ${key}`)
  }
  for (const key of ['reads', 'writes']) {
    if (!Array.isArray(row[key]) || !row[key].every(isText))
      found.push(`${key} is not a list of names`)
  }
  if (row.reads?.length === 0 && row.writes?.length === 0) found.push('reads or writes nothing')
  if (!KINDS.has(row.kind)) found.push(`unknown kind "${row.kind}"`)
  if (typeof row.emailLookup !== 'boolean') found.push('emailLookup is not true or false')
  if (row.step === null) {
    if (KINDS_WITH_STEP.has(row.kind) || row.emailLookup === true) found.push('needs a step')
  } else if (typeof row.step !== 'string') {
    found.push('step is neither a number in quotes nor null')
  } else if (!Object.hasOwn(steps, row.step)) {
    found.push(`step "${row.step}" does not exist`)
  }
  return found
}

function rowViolations(root, census) {
  const found = []
  const seen = new Set()
  const texts = new Map()
  const textOf = path => {
    if (!texts.has(path)) {
      let text = null
      const inside = isText(path) && posix.normalize(path) === path && !/^(?:\.\.|\/)/.test(path)
      try {
        if (inside) text = readFileSync(join(root, path), 'utf8')
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) throw error
      }
      texts.set(path, text)
    }
    return texts.get(path)
  }
  for (const row of census.rows) {
    const name = nameOf(row)
    for (const problem of shapeViolations(row, census.steps)) found.push(`${name}: ${problem}`)
    if (seen.has(name)) found.push(`${name}: listed twice`)
    seen.add(name)
    const text = textOf(row.path)
    if (text === null) found.push(`${name}: the file does not exist`)
    else if (!isText(row.symbol) || !declares(row.path, text, row.symbol)) {
      found.push(`${name}: the file no longer declares this symbol`)
    }
  }
  return found
}

// The top-level folders that are searched.
function searchedFolders(root, ignored) {
  return readdirSync(root).filter(
    name =>
      !name.startsWith('.') &&
      !Object.hasOwn(NOT_SEARCHED, name) &&
      !ignored.has(name) &&
      statSync(join(root, name)).isDirectory()
  )
}

// What a file contains and the census does not name. `listed` has the paths of the
// census, and its places as `path: symbol`.
function unlistedInFile(path, text, listed, notReaders) {
  const found = []
  const exceptions = Object.keys(notReaders).filter(name => name.startsWith(`${path}: `))
  const unused = new Set(exceptions)
  // The terms that neither a row nor an exception covers.
  const openTerms = (name, terms) =>
    listed.has(name) ? [] : [...terms].filter(term => !unused.delete(`${name}: ${term}`))

  const matches = TYPESCRIPT.test(path) ? matchesOf(text) : new Map()
  const hidden = TYPESCRIPT.test(path) ? passedOn(path, text) : []
  found.push(...hidden)
  const reported = new Set()
  for (const [place, terms] of matches) {
    if (typeof place === 'number') {
      const has = [...terms].join(', ')
      found.push(`${path}: line ${place} has ${has} above every declaration, so no row can name it`)
      continue
    }
    const open = openTerms(`${path}: ${place}`, terms)
    if (open.length === 0) continue
    found.push(`${path}: ${place} is not in the census, but has ${open.join(', ')}`)
    reported.add(place)
  }
  if (matches.size === 0 && hidden.length === 0) {
    const open = openTerms(path, termsIn(text))
    if (open.length > 0) found.push(`${path}: not in the census, but has ${open.join(', ')}`)
  }
  for (const name of exceptions) {
    if (!isText(notReaders[name])) found.push(`${name}: the exception has no reason`)
    if (unused.has(name)) found.push(`${name}: the exception is not needed`)
  }

  const isAdminFile = path.startsWith('control-api/src/') && ADMIN_PATH.test(text)
  if (!isAdminFile && !ROUTE_FILES.test(path)) return found
  for (const { line, changes, symbol } of routesOf(text)) {
    if (!changes || (OTHER_ROUTE.test(symbol) && !ROUTE_FILES.test(path))) continue
    if (!symbol) found.push(`${path}: cannot read the path of the route on line ${line}`)
    else if (!listed.has(`${path}: ${symbol}`) && !reported.has(symbol)) {
      found.push(`${path}: ${symbol} is not in the census`)
    }
  }
  return found
}

function unlistedViolations(root, census, notReaders) {
  const listed = new Set(census.rows.flatMap(row => [row.path, nameOf(row)]))
  const ignored = ignoredFiles(root)
  return searchedFolders(root, ignored)
    .flatMap(folder => [...productionFiles(root, folder, ignored)])
    .flatMap(path => {
      const text = readFileSync(join(root, path), 'utf8')
      return [
        ...importsOfLeftOutFiles(path, text),
        ...unlistedInFile(path, text, listed, notReaders),
      ]
    })
}

export function checkCensus(root, census, notReaders = NOT_A_READER) {
  const unknown = Object.keys(census).filter(key => !CENSUS_KEYS.includes(key))
  return [
    ...unknown.map(key => `${CENSUS_PATH}: unknown key ${key}`),
    ...rowViolations(root, census),
    ...unlistedViolations(root, census, notReaders),
  ]
}

const HELP = `
The census lists every place that reads or writes administrator identity. The
administrators are moving into the users table, and a place that is not on the
list would keep reading the old one without anybody noticing.

Add a row for a new place, or correct the row of a place that moved. The file is
${CENSUS_PATH}, and a row looks like this:

  {"path":"control-api/src/services/example.ts","symbol":"findOwner","reads":["control_admin_users.email"],"writes":[],"kind":"authority","emailLookup":true,"step":"7"}

symbol       a function, a constant, Class.method, or a route such as POST /admin/teams
kind         authority: decides who is an administrator or what one may do
             credential: a password, a session, a link or an invitation
             history: records who did something
             ordinary: none of these
emailLookup  true if this place itself compares an email address
step         the step of the move that changes this place: the number under \`steps\`
             in the file whose title fits, or the one of the rows beside it.
             null if nothing has to change here; only for history and ordinary,
             and not with emailLookup true

A match that touches no administrator needs no row. Name its place and the term,
with the reason, in NOT_A_READER in scripts/ci/check-identity-authority-census.mjs.`

function main(args) {
  const root = args[0] === '--root' && args[1] ? resolve(args[1]) : REPO_ROOT
  const census = loadCensus(root)
  const violations = checkCensus(root, census)
  const count = census.rows.length
  console.log(`identity authority census: ${count} ${count === 1 ? 'row' : 'rows'}`)
  if (violations.length === 0) return
  console.error(`Problems with ${CENSUS_PATH}: ${violations.length}`)
  for (const violation of violations) console.error(`  ${violation}`)
  console.error(HELP)
  process.exitCode = 1
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
