'use strict'

const assert = require('node:assert/strict')
const fc = require('fast-check')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const links = require('./index.cjs')

test('runtime exports and constant values stay aligned with the declaration file', () => {
  const declarations = fs.readFileSync(path.join(__dirname, 'index.d.ts'), 'utf8')
  const declaredRuntimeExports = Array.from(
    declarations.matchAll(/export (?:declare )?(?:const|function)\s+([A-Za-z0-9_]+)/g),
    match => match[1]
  ).sort()

  assert.deepEqual(Object.keys(links).sort(), declaredRuntimeExports)
  assert.equal(links.CLERUM_OAUTH_PROTOCOL, 'clerum:')
  assert.equal(links.SANDBOX_UI_DEEP_LINK_PROTOCOL, 'evenfire:')
  assert.equal(links.SANDBOX_UI_DEEP_LINK_HOST, 'app')
  assert.equal(links.SANDBOX_UI_WEB_LINK_PATH, '/open/apps')
  assert.equal(links.GFS_RESOURCE_DEEP_LINK_HOST, 'files')
  assert.equal(links.GFS_RESOURCE_WEB_LINK_PATH, '/open/files')
  assert.match(
    declarations,
    /buildSandboxUiWebLink\(\s*profileUiBaseUrl: string,\s*parts: SandboxUiDeepLinkParts\s*\): string/
  )
  assert.match(
    declarations,
    /parseSandboxUiDeepLink\(rawUrl: string\): SandboxUiDeepLinkTarget \| null/
  )
  assert.match(
    declarations,
    /buildGfsResourceWebLink\(profileUiBaseUrl: string, uri: string\): string/
  )
  assert.match(
    declarations,
    /parseGfsResourceDeepLink\(rawUrl: string\): GfsResourceDeepLinkTarget \| null/
  )
  assert.match(declarations, /normalizeProfileUiOrigin\(raw: unknown\): string \| null/)
  assert.match(declarations, /isLoopbackProfileUiOrigin\(raw: unknown\): boolean/)
  assert.match(declarations, /isLocalOnlyProfileUiOrigin\(raw: unknown\): boolean/)
  assert.match(
    declarations,
    /buildGfsResourceLinks\(profileUiBaseUrl: string, uri: string\): GfsResourceLinks/
  )
  assert.match(declarations, /type GfsResourceLinks = \{\s*webLink: string\s*deepLink: string\s*\}/)
})

test('GFS resource links preserve canonical identity in web and desktop handoffs', () => {
  const uri = 'gfs://main/0123456789abcdef0123456789ABCDEF'
  const desktopLink = links.buildGfsResourceDeepLink(uri)
  const webLink = links.buildGfsResourceWebLink('https://profile.example.com', uri)

  assert.equal(
    desktopLink,
    'evenfire://files?uri=gfs%3A%2F%2Fmain%2F0123456789abcdef0123456789abcdef'
  )
  assert.equal(
    webLink,
    'https://profile.example.com/open/files?uri=gfs%3A%2F%2Fmain%2F0123456789abcdef0123456789abcdef'
  )
  assert.deepEqual(links.parseGfsResourceDeepLink(desktopLink), {
    uri: 'gfs://main/0123456789abcdef0123456789abcdef',
  })
})

test('GFS resource-link parsing rejects malformed identities and untrusted URL components', () => {
  for (const uri of [
    'gfs://main/name-0123456789abcdef0123456789abcdef',
    'gfs://main/0123456789abcdef0123456789abcdef/child',
    'gfs://main/0123456789abcdef0123456789abcdef?token=secret',
    'gfs://main/0123456789abcdef0123456789abcdef#fragment',
    'https://profile.example.com/open/files?uri=gfs%3A%2F%2Fmain%2F0123456789abcdef0123456789abcdef',
  ]) {
    assert.equal(links.normalizeGfsResourceUri(uri), null)
  }

  for (const rawUrl of [
    'evenfire://files:444?uri=gfs%3A%2F%2Fmain%2F0123456789abcdef0123456789abcdef',
    'evenfire://files/extra?uri=gfs%3A%2F%2Fmain%2F0123456789abcdef0123456789abcdef',
    'evenfire://files?uri=gfs%3A%2F%2Fmain%2F0123456789abcdef0123456789abcdef&uri=gfs%3A%2F%2Fmain%2F0123456789abcdef0123456789abcdef',
    'evenfire://files?uri=gfs%3A%2F%2Fmain%2F0123456789abcdef0123456789abcdef&return=https%3A%2F%2Fevil.example',
    'evenfire://files?uri=https%3A%2F%2Fevil.example',
  ]) {
    assert.equal(links.parseGfsResourceDeepLink(rawUrl), null)
  }
})

test('resource-link parser accepts only canonical identities and the shared link producers', () => {
  const uri = 'gfs://main/0123456789abcdef0123456789abcdef'
  const desktopLink = links.buildGfsResourceDeepLink(uri)
  const profileLink = links.buildGfsResourceWebLink('https://another-env.example', uri)

  assert.deepEqual(links.parseGfsResourceLink(uri), { uri })
  assert.deepEqual(links.parseGfsResourceLink(desktopLink), { uri })
  assert.deepEqual(links.parseGfsResourceLink(profileLink), { uri })
  assert.deepEqual(links.parseGfsResourceLink(profileLink.replace('main%2F', 'Main%2F')), {
    uri: 'gfs://Main/0123456789abcdef0123456789abcdef',
  })

  for (const rawLink of [
    'gfs://main/folder/report.md',
    'gfs://main/name-0123456789abcdef0123456789abcdef',
    'gfs://main/01234567-89ab-cdef-0123-456789abcdef',
    `https://profile.example/open/files?uri=${encodeURIComponent(encodeURIComponent(uri))}`,
    `${profileLink}#fragment`,
    profileLink.replace('https://another-env.example', 'https://user:secret@another-env.example'),
    `${profileLink}&uri=${encodeURIComponent(uri)}`,
    profileLink.replace('/open/files?', '/wrong/path?'),
    profileLink.replace('https:', 'ftp:'),
  ]) {
    assert.equal(links.parseGfsResourceLink(rawLink), null, rawLink)
  }

  assert.equal(
    links.normalizeGfsResourceUri('gfs://Main/0123456789ABCDEF0123456789ABCDEF'),
    'gfs://Main/0123456789abcdef0123456789abcdef'
  )
  assert.equal(links.parseGfsResourceLink(`${uri}/`), null)
})

test('web and desktop links use the same canonical route contract', () => {
  const target = {
    recipeNs: 'sandbox-recipes',
    recipeName: 'task-board',
    path: '/tasks/42',
    teamId: 'team-1',
  }

  assert.equal(
    links.buildSandboxUiWebLink('https://profile.example.com', target),
    'https://profile.example.com/open/apps/sandbox-recipes/task-board' +
      '?path=%2Ftasks%2F42&team=team-1'
  )
  assert.deepEqual(links.parseSandboxUiDeepLink(links.buildSandboxUiDeepLink(target)), {
    appRef: 'sandbox-recipes/task-board',
    path: '/tasks/42',
    teamId: 'team-1',
  })
})

test('literal percent routes use the decoded canonical wire representation', () => {
  const deepLink = links.buildSandboxUiDeepLink({
    recipeNs: 'sandbox-recipes',
    recipeName: 'task-board',
    path: '/literal%percent',
  })

  assert.equal(new URL(deepLink).searchParams.get('path'), '/literal%percent')
  assert.deepEqual(links.parseSandboxUiDeepLink(deepLink), {
    appRef: 'sandbox-recipes/task-board',
    path: '/literal%percent',
  })
})

test('route normalization canonicalizes safe percent-encoded paths once', () => {
  for (const [input, expected] of [
    ['/café', '/café'],
    ['/caf%C3%A9', '/café'],
    ['/space here', '/space here'],
    ['/space%20here', '/space here'],
    ['/literal%percent', '/literal%percent'],
    ['/literal%25percent', '/literal%percent'],
    ['/already%2520encoded', '/already encoded'],
  ]) {
    assert.equal(links.normalizeSandboxUiRoute(input), expected)
  }

  const unicode = links.parseSandboxUiDeepLink(
    links.buildSandboxUiDeepLink({
      recipeNs: 'sandbox-recipes',
      recipeName: 'task-board',
      path: '/caf%C3%A9',
    })
  )
  const decoded = links.parseSandboxUiDeepLink(
    links.buildSandboxUiDeepLink({
      recipeNs: 'sandbox-recipes',
      recipeName: 'task-board',
      path: '/café',
    })
  )

  assert.deepEqual(unicode, {
    appRef: 'sandbox-recipes/task-board',
    path: '/café',
  })
  assert.deepEqual(decoded, unicode)
  assert.equal(links.sandboxUiDeepLinkTargetsEqual(unicode, decoded), true)
})

test('route normalization rejects unstable segment-edge whitespace', () => {
  for (const input of ['/report ', '/report%20', '/%20report', '/.%20']) {
    assert.equal(links.normalizeSandboxUiRoute(input), null)
  }

  const canonical = links.normalizeSandboxUiRoute('/report summary')
  assert.equal(canonical, '/report summary')
  assert.equal(links.normalizeSandboxUiRoute(canonical), canonical)

  const parsed = links.parseSandboxUiDeepLink(
    links.buildSandboxUiDeepLink({
      recipeNs: 'sandbox-recipes',
      recipeName: 'reporting',
      path: canonical,
    })
  )
  assert.deepEqual(parsed, {
    appRef: 'sandbox-recipes/reporting',
    path: canonical,
  })
  assert.equal(
    links.sandboxUiDeepLinkTargetsEqual(
      { appRef: 'sandbox-recipes/reporting', path: canonical },
      parsed
    ),
    true
  )
})

test('accepted generated routes preserve their canonical deep-link target', () => {
  const segmentArbitrary = fc
    .array(
      fc.constantFrom('a', 'Z', '0', '-', '_', '.', 'é', '中', '+', '%', ' ', '%20', '%2520'),
      { minLength: 1, maxLength: 8 }
    )
    .map(tokens => tokens.join(''))
  const routeArbitrary = fc
    .array(segmentArbitrary, { minLength: 1, maxLength: 6 })
    .map(segments => `/${segments.join('/')}`)

  fc.assert(
    fc.property(routeArbitrary, input => {
      const canonical = links.normalizeSandboxUiRoute(input)
      if (canonical === null || canonical === undefined) return

      assert.equal(links.normalizeSandboxUiRoute(canonical), canonical)

      const target = { appRef: 'sandbox-recipes/property-app', path: canonical }
      const parsed = links.parseSandboxUiDeepLink(
        links.buildSandboxUiDeepLink({
          recipeNs: 'sandbox-recipes',
          recipeName: 'property-app',
          path: canonical,
        })
      )
      assert.deepEqual(parsed, target)
      assert.equal(links.sandboxUiDeepLinkTargetsEqual(target, parsed), true)
    }),
    { numRuns: 1_000 }
  )
})

test('route contract covers canonical tokens and rejects unsafe encoded forms', () => {
  for (const [input, expected] of [
    ['/space%20here', '/space here'],
    ['/already%2520encoded', '/already encoded'],
    ['/literal%percent', '/literal%percent'],
    ['/literal%25percent', '/literal%percent'],
    ['/plus+sign', '/plus+sign'],
    ['/café', '/café'],
  ]) {
    assert.equal(links.normalizeSandboxUiRoute(input), expected)
  }

  for (const input of [
    '/%20leading',
    '/trailing%20',
    '/%2520recursive-leading',
    '/recursive-trailing%2520',
    '/safe/..',
    '/safe/%252e%252e',
    '/safe%252Fadmin',
    '/control%2500',
  ]) {
    assert.equal(links.normalizeSandboxUiRoute(input), null)
  }
})

test('shared app links carry only client-side pathnames', () => {
  for (const pathValue of [
    '/tasks?authorization=secret',
    '/tasks#access-token',
    '//outside.example',
    '/safe/../admin',
    '/safe/%2e%2e/admin',
    '/safe/%252e%252e/admin',
    '/safe/%25252e%25252e/admin',
    '/safe/%2F..%2Fadmin',
    '/safe\\admin',
    '/tasks\u2028admin',
    '/tasks\u2029admin',
  ]) {
    assert.throws(
      () =>
        links.buildSandboxUiDeepLink({
          recipeNs: 'sandbox-recipes',
          recipeName: 'task-board',
          path: pathValue,
        }),
      /Cannot create a deep link/
    )
  }
})

test('parser rejects recursively encoded route traversal payloads', () => {
  for (const rawUrl of [
    'evenfire://app/sandbox-recipes/task-board?path=%2Fsafe%2F%25252e%25252e%2Fadmin',
    'evenfire://app/sandbox-recipes/task-board?path=%2Fsafe%2F%252F..%252Fadmin',
    'evenfire://app/sandbox-recipes/task-board?path=%2Ftasks%25E2%2580%25A8admin',
    'evenfire://app/sandbox-recipes/task-board?path=%2Ftasks%25E2%2580%25A9admin',
  ]) {
    assert.equal(links.parseSandboxUiDeepLink(rawUrl), null)
  }
})

test('parser accepts a case-insensitive host and rejects non-canonical targets', () => {
  assert.deepEqual(links.parseSandboxUiDeepLink('evenfire://APP/sandbox-recipes/task-board'), {
    appRef: 'sandbox-recipes/task-board',
  })
  for (const rawUrl of [
    'evenfire://app/sandbox-recipes/task-board/',
    'evenfire://app:444/sandbox-recipes/task-board',
    'evenfire://app/sandbox-recipes/task-board?team=other%2Fteam',
    'https://profile.example/open/apps/sandbox-recipes/task-board',
  ]) {
    assert.equal(links.parseSandboxUiDeepLink(rawUrl), null)
  }
})

test('web handoffs require a root-mounted HTTP(S) Profile UI', () => {
  const parts = { recipeNs: 'sandbox-recipes', recipeName: 'task-board' }
  for (const baseUrl of [
    'https://profile.example/settings',
    'https://profile.example/?token=secret',
    'https://user:pass@profile.example/',
    'javascript:alert(1)',
  ]) {
    assert.throws(
      () => links.buildSandboxUiWebLink(baseUrl, parts),
      /Cannot create a shareable link/
    )
  }
})

// Generated from the producers and parser these functions replaced; regenerate with
// `node packages/desktop-app-links/generate-desktop-handoff-golden.cjs` from the repo root.
const handoffGolden = require('./desktop-handoff-links.golden.json')

// Reference copies of the replaced formulas. The corpus test below pins each one to the golden
// generated from the original code, so the property tests compare against verified behaviour.
function previousEnvironmentFormula(externalRestApiBaseUrl, tenantName) {
  const params = new URLSearchParams({ externalRestApiBaseUrl, tenantName })
  return `evenfire://desktop-environment?${params.toString()}`
}

function previousSetupFormula(email, authorizationToken) {
  return `evenfire://desktop-setup?email=${encodeURIComponent(email)}&authorizationToken=${encodeURIComponent(authorizationToken)}`
}

function outcome(run) {
  try {
    return { value: run() }
  } catch (error) {
    return { throws: error.constructor.name }
  }
}

const HANDOFF_SENSITIVE_CHARS = [
  ' ',
  '+',
  '&',
  '=',
  '%',
  '!',
  "'",
  '(',
  ')',
  '*',
  '~',
  '#',
  '\t',
  '\n',
  '\u0000',
  'é',
  '😀',
]
const handoffStringArbitrary = fc.oneof(
  fc.string({ unit: 'grapheme' }),
  fc.string({ unit: fc.constantFrom(...HANDOFF_SENSITIVE_CHARS) }),
  fc.string({
    unit: fc.oneof(
      fc.constantFrom(...HANDOFF_SENSITIVE_CHARS),
      fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 })
    ),
  })
)

test('desktop handoff hosts are exported for producers and the desktop router', () => {
  assert.equal(links.DESKTOP_ENVIRONMENT_DEEP_LINK_HOST, 'desktop-environment')
  assert.equal(links.DESKTOP_SETUP_DEEP_LINK_HOST, 'desktop-setup')
})

test('desktop-environment builder emits the previous profile-ui link byte for byte', () => {
  assert.ok(handoffGolden.environmentBuilder.length > 0)
  for (const { externalRestApiBaseUrl, tenantName, link } of handoffGolden.environmentBuilder) {
    const label = JSON.stringify({ externalRestApiBaseUrl, tenantName })
    assert.equal(previousEnvironmentFormula(externalRestApiBaseUrl, tenantName), link, label)
    assert.equal(
      links.buildDesktopEnvironmentDeepLink({ externalRestApiBaseUrl, tenantName }),
      link,
      label
    )
  }
})

test('desktop-environment builder ignores caller key order and extra keys', () => {
  const parts = {
    tenantName: 'Acme Corp',
    extra: 'leak',
    externalRestApiBaseUrl: 'https://api.example.com',
  }
  assert.equal(
    links.buildDesktopEnvironmentDeepLink(parts),
    previousEnvironmentFormula('https://api.example.com', 'Acme Corp')
  )
})

test('desktop-setup builder emits the previous profile-ui link byte for byte', () => {
  assert.ok(handoffGolden.setupBuilder.some(entry => 'throws' in entry))
  for (const entry of handoffGolden.setupBuilder) {
    const { email, authorizationToken } = entry
    const expected = 'throws' in entry ? { throws: entry.throws } : { value: entry.value }
    const label = JSON.stringify({ email, authorizationToken })
    assert.deepEqual(
      outcome(() => previousSetupFormula(email, authorizationToken)),
      expected,
      label
    )
    assert.deepEqual(
      outcome(() => links.buildDesktopSetupDeepLink({ email, authorizationToken })),
      expected,
      label
    )
  }
})

test('desktop handoff builders match the previous formulas for arbitrary unicode input', () => {
  fc.assert(
    fc.property(handoffStringArbitrary, handoffStringArbitrary, (first, second) => {
      assert.equal(
        links.buildDesktopEnvironmentDeepLink({
          externalRestApiBaseUrl: first,
          tenantName: second,
        }),
        previousEnvironmentFormula(first, second)
      )
      assert.equal(
        links.buildDesktopSetupDeepLink({ email: first, authorizationToken: second }),
        previousSetupFormula(first, second)
      )
    }),
    { numRuns: 2000 }
  )
  fc.assert(
    fc.property(
      fc.string({ unit: 'binary' }),
      fc.string({ unit: 'binary' }),
      (email, authorizationToken) => {
        assert.deepEqual(
          outcome(() => links.buildDesktopSetupDeepLink({ email, authorizationToken })),
          outcome(() => previousSetupFormula(email, authorizationToken))
        )
      }
    ),
    { numRuns: 2000 }
  )
})

test('desktop handoff links round-trip well-formed non-empty fields', () => {
  const field = handoffStringArbitrary.filter(value => value.length > 0 && value.isWellFormed())
  fc.assert(
    fc.property(field, field, (first, second) => {
      assert.deepEqual(
        links.parseDesktopEnvironmentDeepLink(
          links.buildDesktopEnvironmentDeepLink({
            externalRestApiBaseUrl: first,
            tenantName: second,
          })
        ),
        { externalRestApiBaseUrl: first, appName: second }
      )
      assert.deepEqual(
        links.parseDesktopSetupDeepLink(
          links.buildDesktopSetupDeepLink({ email: first, authorizationToken: second })
        ),
        { email: first, authorizationToken: second }
      )
    }),
    { numRuns: 2000 }
  )
})

test('desktop-setup builder throws URIError for a lone surrogate like the previous builder', () => {
  assert.throws(
    () => links.buildDesktopSetupDeepLink({ email: '\uD800', authorizationToken: 'token-1' }),
    URIError
  )
  assert.throws(
    () =>
      links.buildDesktopSetupDeepLink({ email: 'user@example.com', authorizationToken: '\uDC00' }),
    URIError
  )
})

test('desktop handoff parsers accept exactly what the previous desktop router delivered', () => {
  const urls = handoffGolden.routerParse.map(entry => entry.url)
  for (const required of [
    'evenfire://DESKTOP-SETUP?email=user%40example.test&authorizationToken=token-1',
    'evenfire://desktop-setup:80?email=user%40example.test&authorizationToken=token-1',
    'evenfire://u:p@desktop-environment?externalRestApiBaseUrl=https%3A%2F%2Fapi.example.test',
    'evenfire://desktop-environment?externalRestApiBaseUrl=x&tenantName=A&appName=B',
    'evenfire://desktop-environment?externalRestApiBaseUrl=&externalRestApiBaseUrl=x',
  ]) {
    assert.ok(urls.includes(required), `golden is missing ${required}`)
  }
  for (const { url, environment, setup } of handoffGolden.routerParse) {
    assert.deepEqual(links.parseDesktopEnvironmentDeepLink(url), environment, url)
    assert.deepEqual(links.parseDesktopSetupDeepLink(url), setup, url)
  }
})

// Reference copy of buildGfsResourceWebLink as it was before it delegated base validation to
// normalizeProfileUiOrigin. It is the oracle for the "same accepted bases" property below.
function previousGfsResourceWebLink(profileUiBaseUrl, uri) {
  const canonicalUri = links.normalizeGfsResourceUri(uri)
  if (!canonicalUri) throw new Error('Cannot create a deep link for this resource')
  let baseUrl
  try {
    baseUrl = new URL(profileUiBaseUrl)
  } catch {
    throw new Error('Cannot create a shareable link for this desktop environment')
  }
  if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password) {
    throw new Error('Cannot create a shareable link for this desktop environment')
  }
  if (baseUrl.pathname !== '/' || baseUrl.search || baseUrl.hash) {
    throw new Error('Cannot create a shareable link for this desktop environment')
  }
  baseUrl.pathname = links.GFS_RESOURCE_WEB_LINK_PATH
  baseUrl.searchParams.set('uri', canonicalUri)
  return baseUrl.toString()
}

function messageOutcome(run) {
  try {
    return { value: run() }
  } catch (error) {
    return { throws: error.message }
  }
}

const CANONICAL_GFS_URI = 'gfs://main/0123456789abcdef0123456789abcdef'

const profileUiBaseArbitrary = fc
  .record({
    pad: fc.constantFrom('', ' ', '\t', '\n', '  \u0000'),
    scheme: fc.constantFrom(
      'http',
      'https',
      'HTTPS',
      'Http',
      'httpx',
      'https+unix',
      'ftp',
      'javascript',
      'evenfire',
      ''
    ),
    separator: fc.constantFrom('://', ':', ':/', ':\\\\', ':///'),
    userinfo: fc.constantFrom('', 'user@', 'user:secret@', ':secret@', ':@', '@', 'u%40x@'),
    host: fc.oneof(
      fc.domain(),
      fc.constantFrom(
        'profile.example.com',
        'PROFILE.Example.COM',
        'bücher.example',
        'xn--bcher-kva.example',
        '127.0.0.1',
        'localhost',
        '[::1]',
        '[::FFFF:127.0.0.1]',
        '127.0.0.2',
        '0.0.0.0',
        'profile.localhost',
        'localhost.',
        'localhost.example.com',
        '0x7f.1',
        'exa\tmple.com',
        '',
        'a b.example'
      )
    ),
    port: fc.constantFrom('', ':', ':443', ':80', ':3001', ':0', ':65535', ':65536', ':x'),
    path: fc.constantFrom('', '/', '//', '/x', '/.', '/%2e', '/./', '/..', '/open/files', '\\'),
    query: fc.constantFrom('', '?', '?a=1', '?uri=x'),
    hash: fc.constantFrom('', '#', '#x', '#?'),
    trail: fc.constantFrom('', ' ', '\n'),
  })
  .map(
    p =>
      `${p.pad}${p.scheme}${p.separator}${p.userinfo}${p.host}${p.port}${p.path}${p.query}${p.hash}${p.trail}`
  )

const anyBaseArbitrary = fc.oneof(
  { weight: 4, arbitrary: profileUiBaseArbitrary },
  {
    weight: 1,
    arbitrary: fc.webUrl({
      withFragments: true,
      withQueryParameters: true,
      authoritySettings: { withIPv4: true, withIPv6: true, withPort: true, withUserInfo: true },
    }),
  },
  { weight: 1, arbitrary: fc.string() }
)

const gfsUriArbitrary = fc
  .record({
    drive: fc.stringMatching(/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,30}[A-Za-z0-9])?$/),
    rid: fc.stringMatching(/^[0-9a-fA-F]{32}$/),
  })
  .map(({ drive, rid }) => `gfs://${drive}/${rid}`)

const validOriginArbitrary = anyBaseArbitrary
  .map(base => links.normalizeProfileUiOrigin(base))
  .filter(origin => origin !== null)

test('profile-ui origins normalize to the bare canonical origin', () => {
  for (const [raw, expected] of [
    ['https://profile.example.com', 'https://profile.example.com'],
    ['https://profile.example.com/', 'https://profile.example.com'],
    ['HTTPS://PROFILE.Example.COM/', 'https://profile.example.com'],
    ['https://profile.example.com:443/', 'https://profile.example.com'],
    ['http://profile.example.com:80', 'http://profile.example.com'],
    ['https://profile.example.com:80/', 'https://profile.example.com:80'],
    ['http://127.0.0.1:3001', 'http://127.0.0.1:3001'],
    ['http://localhost:3001/', 'http://localhost:3001'],
    ['http://[::1]:3001/', 'http://[::1]:3001'],
    ['https://bücher.example', 'https://xn--bcher-kva.example'],
    ['https://0x7f.1', 'https://127.0.0.1'],
    ['https://[::FFFF:127.0.0.1]', 'https://[::ffff:7f00:1]'],
    ['https:profile.example.com', 'https://profile.example.com'],
    ['  https://profile.example.com/\n', 'https://profile.example.com'],
    ['https://profile.example.com/?', 'https://profile.example.com'],
    ['https://profile.example.com/#', 'https://profile.example.com'],
  ]) {
    assert.equal(links.normalizeProfileUiOrigin(raw), expected, JSON.stringify(raw))
  }
})

test('profile-ui origin normalization rejects anything but a root-mounted HTTP(S) origin', () => {
  for (const raw of [
    undefined,
    null,
    42,
    {},
    new URL('https://profile.example.com'),
    '',
    '   ',
    'profile.example.com',
    '/open/files',
    'ftp://profile.example.com',
    'javascript:alert(1)',
    'evenfire://files',
    'https://user@profile.example.com',
    'https://user:secret@profile.example.com/',
    'https://:secret@profile.example.com/',
    'httpx://profile.example.com',
    'https://profile.example.com/settings',
    'https://profile.example.com//',
    'https://profile.example.com/?token=secret',
    'https://profile.example.com/#fragment',
    'https://profile.example.com:65536',
    'https://',
  ]) {
    assert.equal(links.normalizeProfileUiOrigin(raw), null, String(raw))
  }
})

test('profile-ui loopback classification follows the normalized origin', () => {
  for (const raw of [
    'http://localhost:3001',
    'http://LOCALHOST:3001/',
    'https://localhost',
    'http://127.0.0.1:3001',
    'http://127.1:3001',
    'http://0x7f.1',
    'http://[::1]:3001/',
    'http://[0:0:0:0:0:0:0:1]',
    '  http://127.0.0.1:3001/\n',
  ]) {
    assert.equal(links.isLoopbackProfileUiOrigin(raw), true, JSON.stringify(raw))
  }
  for (const raw of [
    'https://profile.example.com',
    'http://127.0.0.2:3001',
    'http://0.0.0.0:3001',
    'http://profile.localhost:3001',
    'http://localhost.:3001',
    'http://[::ffff:127.0.0.1]',
    'https://localhost.example.com',
    'http://localhost:3001/settings',
    'http://user@localhost:3001',
    'http://localhost:3001/?q=1',
    'ftp://localhost',
    '',
    undefined,
    null,
    new URL('http://localhost:3001'),
  ]) {
    assert.equal(links.isLoopbackProfileUiOrigin(raw), false, String(raw))
  }
})

// The fixed table above pins the host set; this property only pins that classifying the raw base
// and classifying its normalized origin always agree, so callers may pass either.
test('profile-ui loopback classification is stable under normalization', () => {
  fc.assert(
    fc.property(anyBaseArbitrary, base => {
      const origin = links.normalizeProfileUiOrigin(base)
      const classified = links.isLoopbackProfileUiOrigin(base)
      if (origin === null) {
        assert.equal(classified, false, JSON.stringify(base))
        return
      }
      assert.equal(links.isLoopbackProfileUiOrigin(origin), classified, JSON.stringify(base))
    }),
    { numRuns: 5000 }
  )
})

test('local-only classification covers every address that reaches only the opener', () => {
  for (const raw of [
    'http://localhost:3001',
    'http://LOCALHOST.:3001/',
    'http://profile.localhost:3001',
    'http://a.b.LOCALHOST.',
    'http://127.0.0.1:3001',
    'http://127.0.0.2',
    'http://127.255.255.255',
    'http://127.1',
    'http://0x7f.1',
    'http://0.0.0.0:3001',
    'http://0',
    'http://0.255.0.1',
    'http://[::1]',
    'http://[0:0:0:0:0:0:0:1]',
    'http://[::]',
    'http://[::ffff:127.0.0.1]',
    'http://[::FFFF:7f00:2]',
    'http://[::ffff:0.0.0.0]',
    '  https://localhost/\n',
    'http://localhost.localdomain:3001',
    'http://LOCALHOST6.',
    'http://localhost6.localdomain6',
    'http://ip6-localhost',
    'http://ip6-loopback/',
  ]) {
    assert.equal(links.isLocalOnlyProfileUiOrigin(raw), true, JSON.stringify(raw))
  }
  for (const raw of [
    'https://profile.example.com',
    'http://128.0.0.1',
    'http://126.255.255.255',
    'http://1.0.0.0',
    'http://10.0.0.1',
    'http://localhost.example.com',
    'http://notlocalhost',
    'http://localhostx',
    'http://a.localhost.localdomain',
    'http://localhost.localdomain.example.com',
    'http://localhost6x',
    'http://ip6-localnet',
    'http://ip6-allnodes',
    'http://[::2]',
    'http://[::ffff:808:808]',
    'http://[::ffff:128.0.0.1]',
    'http://[1::]',
    'http://localhost:3001/settings',
    'http://user@127.0.0.1',
    'http://[::1]/?q=1',
    'ftp://localhost',
    '',
    undefined,
    null,
    new URL('http://localhost:3001'),
  ]) {
    assert.equal(links.isLocalOnlyProfileUiOrigin(raw), false, String(raw))
  }
})

const octet = fc.integer({ min: 0, max: 255 })

function ipv4Mapped(a, b, c, d) {
  return `[::ffff:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}]`
}

// Written out here instead of imported so the model stays independent of the implementation.
const HOSTS_FILE_LOOPBACK_ALIASES = [
  'localhost.localdomain',
  'localhost6',
  'localhost6.localdomain6',
  'ip6-localhost',
  'ip6-loopback',
]

// Each generated host carries its expected class, decided by how it was built, so the model never
// consults the implementation.
const classifiedHostArbitrary = fc.oneof(
  fc
    .tuple(fc.constantFrom(0, 127), octet, octet, octet, fc.boolean())
    .map(([a, b, c, d, mapped]) => ({
      host: mapped ? ipv4Mapped(a, b, c, d) : `${a}.${b}.${c}.${d}`,
      local: true,
    })),
  fc
    .tuple(
      octet.filter(a => a !== 0 && a !== 127),
      octet,
      octet,
      octet,
      fc.boolean()
    )
    .map(([a, b, c, d, mapped]) => ({
      host: mapped ? ipv4Mapped(a, b, c, d) : `${a}.${b}.${c}.${d}`,
      local: false,
    })),
  fc
    .tuple(
      fc.array(fc.stringMatching(/^[a-z0-9](?:[a-z0-9-]{0,8}[a-z0-9])?$/), { maxLength: 3 }),
      fc.constantFrom('localhost', 'LocalHost'),
      fc.constantFrom('', '.')
    )
    .map(([labels, name, dot]) => ({ host: [...labels, name].join('.') + dot, local: true })),
  fc
    .tuple(
      fc.constantFrom('localhost', 'LOCALHOST'),
      fc.constantFrom('x', '-a', '.example.com', '.localdomain.example', '6x')
    )
    .map(([name, suffix]) => ({ host: `${name}${suffix}`, local: false })),
  fc
    .tuple(fc.constantFrom(...HOSTS_FILE_LOOPBACK_ALIASES), fc.boolean(), fc.constantFrom('', '.'))
    .map(([alias, upper, dot]) => ({
      host: (upper ? alias.toUpperCase() : alias) + dot,
      local: true,
    })),
  fc.constantFrom({ host: '[::1]', local: true }, { host: '[::]', local: true }),
  fc
    .array(fc.integer({ min: 0, max: 0xffff }), { minLength: 8, maxLength: 8 })
    .filter(groups => groups.some((group, index) => index < 5 && group !== 0))
    .map(groups => ({ host: `[${groups.map(g => g.toString(16)).join(':')}]`, local: false })),
  fc.domain().map(host => ({
    host,
    local:
      /(^|\.)localhost$/i.test(host) || HOSTS_FILE_LOOPBACK_ALIASES.includes(host.toLowerCase()),
  }))
)

test('local-only classification matches a model built from how each host was made', () => {
  fc.assert(
    fc.property(
      classifiedHostArbitrary,
      fc.constantFrom('http', 'https'),
      fc.constantFrom('', ':3001', ':443'),
      fc.constantFrom('', '/'),
      ({ host, local }, scheme, port, slash) => {
        const raw = `${scheme}://${host}${port}${slash}`
        assert.equal(links.isLocalOnlyProfileUiOrigin(raw), local, raw)
        const origin = links.normalizeProfileUiOrigin(raw)
        assert.notEqual(origin, null, raw)
        assert.equal(links.isLocalOnlyProfileUiOrigin(origin), local, raw)
      }
    ),
    { numRuns: 20000 }
  )
})

test('every loopback origin is also local-only', () => {
  fc.assert(
    fc.property(
      fc.oneof(
        anyBaseArbitrary,
        classifiedHostArbitrary.map(h => `http://${h.host}`)
      ),
      base => {
        if (links.isLoopbackProfileUiOrigin(base)) {
          assert.equal(links.isLocalOnlyProfileUiOrigin(base), true, JSON.stringify(base))
        }
        if (links.normalizeProfileUiOrigin(base) === null) {
          assert.equal(links.isLocalOnlyProfileUiOrigin(base), false, JSON.stringify(base))
        }
      }
    ),
    { numRuns: 20000 }
  )
})

test('buildGfsResourceWebLink accepts the same bases and emits the same link as before', () => {
  fc.assert(
    fc.property(anyBaseArbitrary, base => {
      const previous = messageOutcome(() => previousGfsResourceWebLink(base, CANONICAL_GFS_URI))
      const current = messageOutcome(() => links.buildGfsResourceWebLink(base, CANONICAL_GFS_URI))
      assert.equal('value' in current, 'value' in previous, JSON.stringify(base))
      if ('throws' in previous) {
        assert.equal(current.throws, previous.throws, JSON.stringify(base))
        return
      }
      // The previous builder kept an empty fragment marker (`https://p/#` produced `...#`).
      // An empty fragment carries no data and every parser ignores it, so dropping it is the
      // only accepted byte difference.
      const previousWithoutEmptyFragment = previous.value.endsWith('#')
        ? previous.value.slice(0, -1)
        : previous.value
      assert.equal(current.value, previousWithoutEmptyFragment, JSON.stringify(base))
    }),
    { numRuns: 20000 }
  )
})

test('buildGfsResourceWebLink no longer stringifies a non-string base', () => {
  // The previous builder passed the base to `new URL`, which stringified objects, so a URL
  // instance happened to work although the declared type is `string`. Delegating to
  // normalizeProfileUiOrigin rejects it; this is the one accepted difference in accepted bases.
  const base = new URL('https://profile.example.com/')
  assert.equal(
    previousGfsResourceWebLink(base, CANONICAL_GFS_URI),
    links.buildGfsResourceWebLink('https://profile.example.com/', CANONICAL_GFS_URI)
  )
  assert.throws(
    () => links.buildGfsResourceWebLink(base, CANONICAL_GFS_URI),
    /^Error: Cannot create a shareable link for this desktop environment$/
  )
})

// Reference copy of buildSandboxUiWebLink as it was before it delegated base validation to
// normalizeProfileUiOrigin: it dropped a fragment instead of rejecting the base.
function previousSandboxUiWebLink(profileUiBaseUrl, parts) {
  let baseUrl
  try {
    baseUrl = new URL(profileUiBaseUrl)
  } catch {
    throw new Error('Cannot create a shareable link for this desktop environment')
  }
  if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password) {
    throw new Error('Cannot create a shareable link for this desktop environment')
  }
  if (baseUrl.pathname !== '/' || baseUrl.search) {
    throw new Error('Cannot create a shareable link for this desktop environment')
  }
  baseUrl.hash = ''
  baseUrl.pathname = `${links.SANDBOX_UI_WEB_LINK_PATH}/${parts.recipeNs}/${parts.recipeName}`
  const search = new URLSearchParams()
  if (parts.path) search.set('path', parts.path)
  if (parts.teamId) search.set('team', parts.teamId)
  baseUrl.search = search.toString()
  return baseUrl.toString()
}

const SANDBOX_UI_PARTS = {
  recipeNs: 'sandbox-recipes',
  recipeName: 'task-board',
  path: '/tasks/42',
  teamId: 'team-1',
}

test('both web-link builders accept exactly the bases normalizeProfileUiOrigin accepts', () => {
  fc.assert(
    fc.property(anyBaseArbitrary, base => {
      const accepted = links.normalizeProfileUiOrigin(base) !== null
      const sandbox = messageOutcome(() => links.buildSandboxUiWebLink(base, SANDBOX_UI_PARTS))
      const gfs = messageOutcome(() => links.buildGfsResourceWebLink(base, CANONICAL_GFS_URI))
      assert.equal('value' in sandbox, accepted, JSON.stringify(base))
      assert.equal('value' in gfs, accepted, JSON.stringify(base))
    }),
    { numRuns: 20000 }
  )
})

test('buildSandboxUiWebLink emits the same link as before for every base it still accepts', () => {
  fc.assert(
    fc.property(anyBaseArbitrary, base => {
      const current = messageOutcome(() => links.buildSandboxUiWebLink(base, SANDBOX_UI_PARTS))
      const previous = messageOutcome(() => previousSandboxUiWebLink(base, SANDBOX_UI_PARTS))
      if ('throws' in current) {
        assert.equal(
          current.throws,
          'Cannot create a shareable link for this desktop environment',
          JSON.stringify(base)
        )
        return
      }
      assert.deepEqual(current, previous, JSON.stringify(base))
    }),
    { numRuns: 20000 }
  )
})

test('buildSandboxUiWebLink rejects a base with a fragment instead of dropping it', () => {
  for (const base of ['https://profile.example.com/#x', 'https://profile.example.com/#?']) {
    assert.ok('value' in messageOutcome(() => previousSandboxUiWebLink(base, SANDBOX_UI_PARTS)))
    assert.throws(
      () => links.buildSandboxUiWebLink(base, SANDBOX_UI_PARTS),
      /^Error: Cannot create a shareable link for this desktop environment$/
    )
  }
  assert.throws(
    () => links.buildSandboxUiWebLink(new URL('https://profile.example.com/'), SANDBOX_UI_PARTS),
    /^Error: Cannot create a shareable link for this desktop environment$/
  )
})

test('buildGfsResourceWebLink keeps rejecting an invalid URI before looking at the base', () => {
  for (const base of ['https://profile.example.com', 'not a url']) {
    assert.throws(
      () => links.buildGfsResourceWebLink(base, 'gfs://main/folder/report.md'),
      /^Error: Cannot create a deep link for this resource$/
    )
  }
})

test('profile-ui origin normalization is idempotent and always feeds a valid web link', () => {
  fc.assert(
    fc.property(anyBaseArbitrary, base => {
      const origin = links.normalizeProfileUiOrigin(base)
      if (origin === null) return
      assert.equal(links.normalizeProfileUiOrigin(origin), origin)
      assert.ok(!origin.endsWith('/'), origin)
      const webLink = links.buildGfsResourceWebLink(origin, CANONICAL_GFS_URI)
      assert.equal(webLink, links.buildGfsResourceWebLink(base, CANONICAL_GFS_URI))
      assert.ok(webLink.startsWith(`${origin}/open/files?uri=`), webLink)
    }),
    { numRuns: 20000 }
  )
})

test('combined GFS links round-trip to the canonical URI through the shared parser', () => {
  fc.assert(
    fc.property(validOriginArbitrary, gfsUriArbitrary, (origin, uri) => {
      const canonicalUri = links.normalizeGfsResourceUri(uri)
      const combined = links.buildGfsResourceLinks(origin, uri)
      assert.deepEqual(Object.keys(combined).sort(), ['deepLink', 'webLink'])
      assert.deepEqual(links.parseGfsResourceLink(combined.webLink), { uri: canonicalUri })
      assert.deepEqual(links.parseGfsResourceLink(combined.deepLink), { uri: canonicalUri })
      assert.equal(combined.webLink, links.buildGfsResourceWebLink(origin, uri))
      assert.equal(combined.deepLink, links.buildGfsResourceDeepLink(uri))
    }),
    { numRuns: 5000 }
  )
})

test('combined GFS links throw the web-link error for an invalid base or URI', () => {
  for (const [base, uri] of [
    ['https://profile.example.com/settings', CANONICAL_GFS_URI],
    ['https://user:secret@profile.example.com', CANONICAL_GFS_URI],
    ['https://profile.example.com', 'gfs://main/folder/report.md'],
    ['not a url', 'not a uri'],
  ]) {
    const expected = messageOutcome(() => links.buildGfsResourceWebLink(base, uri))
    assert.ok('throws' in expected)
    assert.deepEqual(
      messageOutcome(() => links.buildGfsResourceLinks(base, uri)),
      expected
    )
  }
})
