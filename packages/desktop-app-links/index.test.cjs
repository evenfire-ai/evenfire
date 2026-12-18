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

// Bases built to pass normalizeProfileUiOrigin, so the properties below spend most runs on accepted
// bases instead of rejections: varied hosts (the local-only and non-local spellings of
// spelledHostArbitrary, defined further down and read lazily), explicit, default and padded ports,
// mixed-case schemes and an optional root slash.
const acceptedBaseArbitrary = fc
  .record({
    scheme: fc.constantFrom('http', 'https', 'HTTP', 'Https'),
    host: fc.oneof(
      { weight: 3, arbitrary: fc.constant(null).chain(() => spelledHostArbitrary) },
      { weight: 1, arbitrary: fc.domain().filter(host => !hasAceLabel(host)) },
      {
        weight: 1,
        arbitrary: fc.constantFrom('PROFILE.Example.COM', 'profile.example.com', 'bücher.example'),
      }
    ),
    port: fc.oneof(
      fc.constantFrom('', '', ':80', ':443', ':3001', ':0', ':65535', ':08080'),
      fc.integer({ min: 0, max: 65535 }).map(port => `:${port}`)
    ),
    slash: fc.constantFrom('', '/'),
  })
  .map(
    ({ scheme, host, port, slash }) =>
      `${scheme}://${typeof host === 'string' ? host : host.host}${port}${slash}`
  )

const anyBaseArbitrary = fc.oneof(
  { weight: 4, arbitrary: acceptedBaseArbitrary },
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

// Classifying the raw base and its normalized origin always agree, so callers may pass either, and
// anything normalization rejects is never loopback. The host set itself is pinned by the fixed
// table above and by the model property further down.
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
    'http://[::127.0.0.1]',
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

// Written out here instead of imported so the model stays independent of the implementation.
const HOSTS_FILE_LOOPBACK_ALIASES = [
  'localhost.localdomain',
  'localhost6',
  'localhost6.localdomain6',
  'ip6-localhost',
  'ip6-loopback',
]

// Each generated host is an identity (IPv4 octets, IPv6 groups or a DNS name) plus one of the many
// spellings the WHATWG URL parser accepts for it. The expected class comes from the identity, never
// from the text, so a classifier that reads the spelling instead of the parsed host disagrees.

const octet = fc.oneof(fc.integer({ min: 0, max: 255 }), fc.constantFrom(0, 1, 126, 127, 128, 255))
const hexDigitCase = fc.boolean()

function caseHex(text, upper) {
  return upper ? text.toUpperCase() : text
}

// A number in the radix the WHATWG IPv4 parser infers from its prefix: decimal, 0x hex or 0 octal.
const ipv4PartSpelling = value =>
  fc.oneof(
    fc.constant(String(value)),
    fc
      .tuple(fc.constantFrom('0x', '0X'), hexDigitCase, fc.integer({ min: 0, max: 2 }))
      .map(([prefix, upper, pad]) => prefix + '0'.repeat(pad) + caseHex(value.toString(16), upper)),
    fc.integer({ min: 1, max: 2 }).map(zeros => '0'.repeat(zeros) + value.toString(8))
  )

// `127.1`, `127.0.1` and `2130706433` all spell 127.0.0.1: the last part fills the remaining bytes.
function ipv4Spelling([a, b, c, d]) {
  return fc
    .integer({ min: 1, max: 4 })
    .chain(partCount => {
      const value = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0
      const leading = [a, b, c].slice(0, partCount - 1)
      const restBits = 8 * (5 - partCount)
      const last = restBits === 32 ? value : value % 2 ** restBits
      return fc.tuple(...[...leading, last].map(ipv4PartSpelling), fc.constantFrom('', '.'))
    })
    .map(([...parts]) => {
      const trailing = parts.pop()
      return parts.join('.') + trailing
    })
}

function ipv6GroupSpelling(group) {
  const digits = group.toString(16)
  return fc
    .tuple(fc.integer({ min: digits.length, max: 4 }), hexDigitCase)
    .map(([width, upper]) => caseHex(digits.padStart(width, '0'), upper))
}

// Optional dotted IPv4 tail and an optional `::` over any run of zero groups.
function ipv6Spelling(groups) {
  return fc
    .tuple(fc.boolean(), fc.nat(), fc.nat(), fc.boolean())
    .chain(([dottedTail, startSeed, lengthSeed, compress]) => {
      const hexCount = dottedTail ? 6 : 8
      const zeroRuns = []
      for (let start = 0; start < hexCount; start += 1) {
        for (let end = start + 1; end <= hexCount && groups[end - 1] === 0; end += 1) {
          zeroRuns.push([start, end])
        }
      }
      const run =
        compress && zeroRuns.length > 0
          ? zeroRuns[(startSeed + lengthSeed) % zeroRuns.length]
          : null
      return fc.tuple(...groups.slice(0, hexCount).map(ipv6GroupSpelling)).map(spelled => {
        const hex = run
          ? `${spelled.slice(0, run[0]).join(':')}::${spelled.slice(run[1]).join(':')}`
          : spelled.join(':')
        if (!dottedTail) return `[${hex}]`
        const tail = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.')
        return `[${hex}${hex.endsWith(':') ? '' : ':'}${tail}]`
      })
    })
}

const FULLWIDTH_OFFSET = 0xff01 - 0x21

// Per-character spellings the host parser folds back: case, percent-encoding, full-width forms
// and ideographic full stops. Applied to names and to IPv4 text alike.
function hostTextSpelling(text) {
  return fc
    .array(fc.integer({ min: 0, max: 5 }), { minLength: text.length, maxLength: text.length })
    .map(choices =>
      Array.from(text, (char, index) => {
        const choice = choices[index]
        if (choice === 1 && /[a-z]/.test(char)) return char.toUpperCase()
        if (choice === 2) {
          const hex = char.charCodeAt(0).toString(16)
          return `%${index % 2 ? hex.toUpperCase() : hex}`
        }
        if (choice === 3 && /[A-Za-z0-9]/.test(char)) {
          return String.fromCharCode(char.charCodeAt(0) + FULLWIDTH_OFFSET)
        }
        if (choice === 3 && char === '.') return '。'
        if (choice === 4 && char === '.') return '．'
        return char
      }).join('')
    )
}

// Biased towards the local first octets so both classes show up often.
const firstOctet = fc.oneof(octet, fc.constantFrom(0, 127))

const ipv4IdentityArbitrary = fc
  .tuple(firstOctet, octet, octet, octet)
  .map(octets => ({ kind: 'ipv4', octets }))

const ipv4MappedIdentityArbitrary = fc
  .tuple(firstOctet, octet, octet, octet)
  .map(([a, b, c, d]) => ({
    kind: 'ipv6',
    groups: [0, 0, 0, 0, 0, 0xffff, (a << 8) | b, (c << 8) | d],
  }))

const ipv6Group = fc.oneof(
  fc.integer({ min: 0, max: 0xffff }),
  fc.constantFrom(0, 1, 2, 0xffff, 0x7f00, 0x7f00 | 1)
)

// `::/80`: the unspecified and loopback addresses, IPv4-mapped (`::ffff:0:0/96`) and everything the
// local-only set leaves out on purpose, such as the deprecated IPv4-compatible `::a.b.c.d`.
const ipv6LowIdentityArbitrary = fc
  .tuple(fc.constantFrom(0, 0, 0xffff, 1, 0xfffe), ipv6Group, ipv6Group)
  .map(([g5, g6, g7]) => ({ kind: 'ipv6', groups: [0, 0, 0, 0, 0, g5, g6, g7] }))

const ipv6HighIdentityArbitrary = fc
  .array(ipv6Group, { minLength: 8, maxLength: 8 })
  .filter(groups => groups.some((group, index) => index < 5 && group !== 0))
  .map(groups => ({ kind: 'ipv6', groups }))

// A random `xn--` label is almost never valid punycode. Whether the parser rejects it depends on the
// rest of the host (an all-ASCII host skips the decode, a full-width character forces it), so the
// generators that promise a parseable host leave ACE labels out rather than let the model guess.
function hasAceLabel(host) {
  return host.split('.').some(label => /^xn--/i.test(label))
}

const dnsLabel = fc
  .stringMatching(/^[a-z0-9](?:[a-z0-9-]{0,8}[a-z0-9])?$/)
  .filter(label => !hasAceLabel(label))

const nameIdentityArbitrary = fc
  .tuple(
    fc.oneof(
      fc.constantFrom('localhost', ...HOSTS_FILE_LOOPBACK_ALIASES),
      fc
        .array(dnsLabel, { minLength: 1, maxLength: 3 })
        .map(labels => `${labels.join('.')}.localhost`),
      fc
        .tuple(
          fc.constantFrom('localhost', ...HOSTS_FILE_LOOPBACK_ALIASES),
          fc.constantFrom('x', '-a', '.example.com', '.localdomain.example', '6x', '.local')
        )
        .map(([name, suffix]) => `${name}${suffix}`),
      fc.constantFrom('notlocalhost', 'a.localhost.localdomain', 'ip6-localnet', 'ip6-allnodes'),
      fc.domain().filter(host => !hasAceLabel(host))
    ),
    fc.boolean()
  )
  .map(([name, trailingDot]) => ({ kind: 'name', name, trailingDot }))

function spellIdentity(identity) {
  if (identity.kind === 'ipv4') return ipv4Spelling(identity.octets).chain(hostTextSpelling)
  if (identity.kind === 'ipv6') return ipv6Spelling(identity.groups)
  return hostTextSpelling(identity.name + (identity.trailingDot ? '.' : ''))
}

// Reaches only the machine that opens the link: 127/8 and 0/8 (directly or IPv4-mapped), `::`,
// `::1`, `localhost` with its `.localhost` subdomains, and the stock /etc/hosts loopback aliases.
function localOnlyModel(identity) {
  if (identity.kind === 'ipv4') return identity.octets[0] === 0 || identity.octets[0] === 127
  if (identity.kind === 'ipv6') {
    const [g0, g1, g2, g3, g4, g5, g6, g7] = identity.groups
    if (g0 || g1 || g2 || g3 || g4) return false
    if (g5 === 0xffff) return g6 >> 8 === 0 || g6 >> 8 === 127
    return g5 === 0 && g6 === 0 && g7 <= 1
  }
  const name = identity.name.toLowerCase()
  return (
    name === 'localhost' ||
    name.endsWith('.localhost') ||
    HOSTS_FILE_LOOPBACK_ALIASES.includes(name)
  )
}

const hostIdentityArbitrary = fc.oneof(
  ipv4IdentityArbitrary,
  ipv4MappedIdentityArbitrary,
  ipv6LowIdentityArbitrary,
  ipv6HighIdentityArbitrary,
  nameIdentityArbitrary
)

const spelledHostArbitrary = hostIdentityArbitrary.chain(identity =>
  spellIdentity(identity).map(host => ({ identity, host }))
)

const classifiedHostArbitrary = spelledHostArbitrary.map(({ identity, host }) => ({
  host,
  local: localOnlyModel(identity),
}))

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

// The desktop's allow set, narrower than local-only on purpose: exactly `localhost`, 127.0.0.1 and
// `::1`, however they are spelled. `localhost.`, subdomains, the rest of 127/8, `0.0.0.0`, `::` and
// IPv4-mapped loopback are all outside it.
function loopbackModel(identity) {
  if (identity.kind === 'ipv4') return identity.octets.join('.') === '127.0.0.1'
  if (identity.kind === 'ipv6') return identity.groups.join(':') === '0:0:0:0:0:0:0:1'
  return identity.name.toLowerCase() === 'localhost' && !identity.trailingDot
}

const nearLoopbackIdentityArbitrary = fc.oneof(
  fc
    .constantFrom(
      [127, 0, 0, 1],
      [127, 0, 0, 1],
      [127, 0, 0, 1],
      [0, 0, 0, 0],
      [127, 0, 0, 0],
      [127, 0, 0, 2],
      [127, 1, 0, 1],
      [126, 0, 0, 1],
      [128, 0, 0, 1],
      [1, 0, 0, 127]
    )
    .map(octets => ({ kind: 'ipv4', octets })),
  fc
    .constantFrom(
      [0, 0, 0, 0, 0, 0, 0, 1],
      [0, 0, 0, 0, 0, 0, 0, 1],
      [0, 0, 0, 0, 0, 0, 0, 1],
      [0, 0, 0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0, 2],
      [0, 0, 0, 0, 0, 0, 1, 1],
      [0, 0, 0, 0, 0, 0xffff, 0x7f00, 1],
      [0, 0, 0, 0, 0, 0, 0x7f00, 1],
      [1, 0, 0, 0, 0, 0, 0, 1],
      [0, 0, 0, 0, 0, 0, 0x100, 0]
    )
    .map(groups => ({ kind: 'ipv6', groups })),
  fc
    .tuple(
      fc.constantFrom(
        'localhost',
        'localhost',
        'localhost',
        'a.localhost',
        'localhost6',
        'localhost.localdomain',
        'ip6-localhost',
        'localhostx',
        'xlocalhost',
        'profile.example.com'
      ),
      fc.boolean()
    )
    .map(([name, trailingDot]) => ({ kind: 'name', name, trailingDot }))
)

// Base suffixes and userinfo decide structural acceptance, which the model states on its own.
const ACCEPTED_BASE_SUFFIXES = ['', '/', '/?', '/#']
const REJECTED_BASE_SUFFIXES = ['/x', '//', '/?q=1', '/#f']

test('loopback classification matches a model of the desktop allow set', () => {
  fc.assert(
    fc.property(
      fc
        .oneof(
          { weight: 3, arbitrary: nearLoopbackIdentityArbitrary },
          { weight: 1, arbitrary: hostIdentityArbitrary }
        )
        .chain(identity => spellIdentity(identity).map(host => ({ identity, host }))),
      fc.constantFrom('http', 'https', 'HTTP'),
      fc.constantFrom('', '', '', 'user@', 'user:secret@'),
      fc.constantFrom('', ':3001', ':80', ':443'),
      fc.constantFrom(
        ...ACCEPTED_BASE_SUFFIXES,
        ...ACCEPTED_BASE_SUFFIXES,
        ...REJECTED_BASE_SUFFIXES
      ),
      ({ identity, host }, scheme, userinfo, port, suffix) => {
        const raw = `${scheme}://${userinfo}${host}${port}${suffix}`
        const structurallyValid = userinfo === '' && ACCEPTED_BASE_SUFFIXES.includes(suffix)
        const expected = structurallyValid && loopbackModel(identity)
        assert.equal(links.isLoopbackProfileUiOrigin(raw), expected, raw)
        const origin = links.normalizeProfileUiOrigin(raw)
        assert.equal(origin !== null, structurallyValid, raw)
        if (origin !== null) assert.equal(links.isLoopbackProfileUiOrigin(origin), expected, raw)
      }
    ),
    { numRuns: 10000 }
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

// Reference copy of buildSandboxUiWebLink (and the part validation it ran) as it was before it
// delegated base validation to normalizeProfileUiOrigin: it dropped a fragment instead of rejecting
// the base. Route canonicalization is the exported normalizeSandboxUiRoute, which that change did
// not touch and whose own tests pin it.
function previousIsValidAppSegment(value) {
  return (
    value.length > 0 &&
    value.length <= 253 &&
    /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(value)
  )
}

function previousNormalizeTeamId(rawTeamId) {
  const teamId = String(rawTeamId || '').trim()
  if (!teamId) return ''
  if (teamId.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(teamId)) return null
  return teamId
}

function previousValidateParts(parts) {
  const recipeNs = String(parts.recipeNs || '').trim()
  const recipeName = String(parts.recipeName || '').trim()
  const routePath = links.normalizeSandboxUiRoute(parts.path)
  const teamId = previousNormalizeTeamId(parts.teamId)
  if (
    !previousIsValidAppSegment(recipeNs) ||
    !previousIsValidAppSegment(recipeName) ||
    routePath === null ||
    teamId === null
  ) {
    return null
  }
  return { recipeNs, recipeName, path: routePath, teamId: teamId || undefined }
}

function previousSandboxUiWebLink(profileUiBaseUrl, parts) {
  const valid = previousValidateParts(parts)
  if (!valid) throw new Error('Cannot create a deep link for this app route')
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
  baseUrl.pathname =
    `${links.SANDBOX_UI_WEB_LINK_PATH}/${encodeURIComponent(valid.recipeNs)}/` +
    encodeURIComponent(valid.recipeName)
  const search = new URLSearchParams()
  if (valid.path) search.set('path', valid.path)
  if (valid.teamId) search.set('team', valid.teamId)
  baseUrl.search = search.toString()
  return baseUrl.toString()
}

const partPadding = fc.constantFrom('', '', ' ', '\t', ' \n')

function padded(arbitrary) {
  return fc
    .tuple(partPadding, arbitrary, partPadding)
    .map(([before, value, after]) => before + value + after)
}

// Route characters that URLSearchParams escapes differently from encodeURIComponent (space, `+`,
// `!'()*`), reserved delimiters, percent escapes and non-ASCII, plus the odd invalid segment.
const routeSegmentArbitrary = fc.string({
  unit: fc.constantFrom(
    'a',
    'Z',
    '0',
    '-',
    '.',
    '_',
    '~',
    ' ',
    '+',
    '&',
    '=',
    ';',
    ',',
    ':',
    '@',
    '$',
    '!',
    "'",
    '(',
    ')',
    '*',
    '%',
    '%20',
    '%2B',
    '%26',
    'ü',
    '\u00e9',
    '\u{1f600}',
    '#',
    '?'
  ),
  maxLength: 8,
})

const sandboxUiPartsArbitrary = fc.record({
  recipeNs: fc.oneof(
    {
      weight: 6,
      arbitrary: padded(fc.stringMatching(/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,12}[A-Za-z0-9])?$/)),
    },
    { weight: 1, arbitrary: fc.string({ maxLength: 6 }) }
  ),
  recipeName: fc.oneof(
    {
      weight: 6,
      arbitrary: padded(fc.stringMatching(/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,12}[A-Za-z0-9])?$/)),
    },
    { weight: 1, arbitrary: fc.string({ maxLength: 6 }) }
  ),
  path: fc.oneof(
    fc.constant(undefined),
    fc.constant(''),
    fc.array(routeSegmentArbitrary, { maxLength: 4 }).map(segments => `/${segments.join('/')}`)
  ),
  teamId: fc.oneof(
    fc.constant(undefined),
    padded(fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,12}$/)),
    fc.string({ maxLength: 6 })
  ),
})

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

test('buildSandboxUiWebLink emits the same link as before for every base and parts it still accepts', () => {
  fc.assert(
    fc.property(
      fc.oneof(anyBaseArbitrary, validOriginArbitrary),
      sandboxUiPartsArbitrary,
      (base, parts) => {
        const label = JSON.stringify({ base, parts })
        const current = messageOutcome(() => links.buildSandboxUiWebLink(base, parts))
        const previous = messageOutcome(() => previousSandboxUiWebLink(base, parts))
        if ('throws' in current && 'value' in previous) {
          // The one accepted difference: a base the previous builder silently stripped of a fragment.
          assert.equal(
            current.throws,
            'Cannot create a shareable link for this desktop environment',
            label
          )
          assert.equal(links.normalizeProfileUiOrigin(base), null, label)
          return
        }
        assert.deepEqual(current, previous, label)
      }
    ),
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

const EDGE_FIXTURE_PATH = path.join(
  __dirname,
  '../../external-rest-api/test/fixtures/oidc-desktop-sign-in/edge.json'
)
const SIGN_IN_URL = 'https://profile.example.test/desktop-login'
const CHALLENGE = 'c'.repeat(43)
const STATE = 's'.repeat(43)
const CODE = 'k'.repeat(43)
const ENVIRONMENT = 'https://edge-fixture.example.test'
const EXPECTED_ERRORS = ['refused', 'cancelled', 'unavailable', 'failed']
const EXPECTED_REFUSAL_REASONS = [
  'account_disabled',
  'identity_conflict',
  'account_needs_attention',
  'email_claim_missing',
  'email_unverified',
  'not_eligible',
  'no_account',
  'provider_configuration',
]
const BASE64URL_ALPHABET = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_']
const desktopLoginValueArbitrary = fc.string({
  unit: fc.constantFrom(...BASE64URL_ALPHABET),
  minLength: 43,
  maxLength: 43,
})
const hostArbitrary = fc
  .array(
    fc.string({
      unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'),
      minLength: 1,
      maxLength: 20,
    }),
    { minLength: 1, maxLength: 3 }
  )
  .map(labels => `${labels.join('.')}.example.test`)
const portSuffixArbitrary = fc.option(
  fc
    .integer({ min: 1, max: 65535 })
    .filter(port => port !== 80 && port !== 443)
    .map(port => `:${port}`),
  { nil: '' }
)
// A canonical signInUrl: the parser returns origin + path, so no default port.
const signInUrlArbitrary = fc
  .tuple(hostArbitrary, portSuffixArbitrary)
  .map(([host, port]) => `https://${host}${port}/desktop-login`)
// An environment comes back unchanged, so its path may hold characters the
// link has to percent-encode.
const environmentArbitrary = fc
  .tuple(
    fc.constantFrom('http', 'https'),
    hostArbitrary,
    portSuffixArbitrary,
    fc.option(
      fc
        .string({ unit: fc.constantFrom(...'az09-._~/+&=% é中'), maxLength: 30 })
        .map(pathValue => `/${pathValue}`),
      { nil: '' }
    )
  )
  .map(([scheme, host, port, pathValue]) => `${scheme}://${host}${port}${pathValue}`)

function readEdgeFixture(key) {
  const records = JSON.parse(fs.readFileSync(EDGE_FIXTURE_PATH, 'utf8'))
  assert.ok(records[key], `edge fixture record ${key}`)
  return records[key]
}

function desktopLoginLink(query) {
  return `evenfire://desktop-login?${query}`
}

test('the Desktop sign-in constants hold the contract values', () => {
  assert.equal(links.DESKTOP_LOGIN_PATH, '/desktop-login')
  assert.equal(links.DESKTOP_LOGIN_DEEP_LINK_HOST, 'desktop-login')
  assert.deepEqual([...links.DESKTOP_LOGIN_ERRORS], EXPECTED_ERRORS)
  assert.deepEqual([...links.DESKTOP_LOGIN_REFUSAL_REASONS], EXPECTED_REFUSAL_REASONS)
  assert.equal(Object.isFrozen(links.DESKTOP_LOGIN_ERRORS), true)
  assert.equal(Object.isFrozen(links.DESKTOP_LOGIN_REFUSAL_REASONS), true)
  assert.equal(links.DESKTOP_LOGIN_REFUSAL_REASONS.includes('invitation_email_mismatch'), false)
})

test('every Desktop sign-in builder round-trips through its parser', () => {
  fc.assert(
    fc.property(
      signInUrlArbitrary,
      desktopLoginValueArbitrary,
      desktopLoginValueArbitrary,
      (signInUrl, challenge, state) => {
        assert.equal(links.parseDesktopLoginSignInUrl(signInUrl), signInUrl)
        const pageUrl = links.buildDesktopLoginPageUrl(signInUrl, { challenge, state })
        assert.deepEqual(links.parseDesktopLoginPageUrl(pageUrl), { signInUrl, challenge, state })
        assert.deepEqual(links.parseDesktopLoginFragment(new URL(pageUrl).hash), {
          valid: true,
          challenge,
          state,
        })
      }
    ),
    { numRuns: 500 }
  )

  fc.assert(
    fc.property(
      desktopLoginValueArbitrary,
      desktopLoginValueArbitrary,
      environmentArbitrary,
      (state, code, environment) => {
        const link = links.buildDesktopLoginCodeLink({ state, code, environment })
        assert.deepEqual(links.parseDesktopLoginLink(link), {
          kind: 'code',
          state,
          code,
          environment,
        })
      }
    ),
    { numRuns: 500 }
  )

  fc.assert(
    fc.property(
      desktopLoginValueArbitrary,
      fc.constantFrom(...EXPECTED_ERRORS),
      fc.option(fc.oneof(fc.constantFrom(...EXPECTED_REFUSAL_REASONS), fc.string()), {
        nil: undefined,
      }),
      (state, error, reason) => {
        const link = links.buildDesktopLoginErrorLink({
          state,
          error,
          ...(reason === undefined ? {} : { reason }),
        })
        let expected = { kind: 'error', state, error }
        if (error === 'refused') {
          expected = EXPECTED_REFUSAL_REASONS.includes(reason)
            ? { kind: 'error', state, error: 'refused', reason }
            : { kind: 'error', state, error: 'failed' }
        }
        assert.deepEqual(links.parseDesktopLoginLink(link), expected)
      }
    ),
    { numRuns: 500 }
  )
})

test('the page URL carries the values in the fragment and none in the query', () => {
  const built = links.buildDesktopLoginPageUrl(SIGN_IN_URL, { challenge: CHALLENGE, state: STATE })

  assert.equal(built, `${SIGN_IN_URL}#challenge=${CHALLENGE}&state=${STATE}`)
  const url = new URL(built)
  assert.equal(url.search, '')
  assert.equal(built.includes('?'), false)
  assert.equal(url.pathname, '/desktop-login')
  assert.equal(url.hash, `#challenge=${CHALLENGE}&state=${STATE}`)
  assert.equal(
    links.parseDesktopLoginPageUrl(`${SIGN_IN_URL}?challenge=${CHALLENGE}&state=${STATE}`),
    null
  )
  assert.equal(
    links.parseDesktopLoginPageUrl(`${SIGN_IN_URL}?#challenge=${CHALLENGE}&state=${STATE}`),
    null
  )
  assert.equal(links.parseDesktopLoginPageUrl(SIGN_IN_URL), null)

  for (const [signInUrl, values] of [
    ['http://profile.example.test/desktop-login', { challenge: CHALLENGE, state: STATE }],
    [`${SIGN_IN_URL}?`, { challenge: CHALLENGE, state: STATE }],
    [SIGN_IN_URL, { challenge: CHALLENGE.slice(1), state: STATE }],
    [SIGN_IN_URL, { challenge: CHALLENGE, state: `${STATE.slice(1)}=` }],
  ]) {
    assert.throws(
      () => links.buildDesktopLoginPageUrl(signInUrl, values),
      /Cannot create a Desktop sign-in page URL/
    )
  }
})

test('the fragment parser rejects duplicates, extra keys and bad values, and keeps a well-formed state', () => {
  const valid = { valid: true, challenge: CHALLENGE, state: STATE }
  assert.deepEqual(links.parseDesktopLoginFragment(`#challenge=${CHALLENGE}&state=${STATE}`), valid)
  assert.deepEqual(links.parseDesktopLoginFragment(`challenge=${CHALLENGE}&state=${STATE}`), valid)
  assert.deepEqual(links.parseDesktopLoginFragment(`#state=${STATE}&challenge=${CHALLENGE}`), valid)

  for (const hash of [
    `#challenge=${CHALLENGE}&challenge=${CHALLENGE}&state=${STATE}`,
    `#challenge=${CHALLENGE}&state=${STATE}&extra=1`,
    `#challenge=${CHALLENGE}&state=${STATE}&`,
    `#challenge=${CHALLENGE.slice(1)}&state=${STATE}`,
    `#challenge=${CHALLENGE}!&state=${STATE}`,
    `#challenge=${CHALLENGE.slice(3)}%41%41%41&state=${STATE}`,
    `#challenge&state=${STATE}`,
    `#state=${STATE}`,
    `##challenge=${CHALLENGE}&state=${STATE}`,
  ]) {
    assert.deepEqual(links.parseDesktopLoginFragment(hash), { valid: false, state: STATE }, hash)
  }

  for (const hash of [
    `#challenge=${CHALLENGE}&state=${STATE}&state=${STATE}`,
    `#challenge=${CHALLENGE}&state=${STATE.slice(1)}`,
    `#challenge=${CHALLENGE}&state=${STATE}+`,
    `#challenge=${CHALLENGE}&state`,
    `#challenge=${CHALLENGE}`,
    '#',
    '',
  ]) {
    assert.deepEqual(links.parseDesktopLoginFragment(hash), { valid: false, state: null }, hash)
  }
  for (const hash of [undefined, null, 42, {}, [`challenge=${CHALLENGE}&state=${STATE}`]]) {
    assert.deepEqual(links.parseDesktopLoginFragment(hash), { valid: false, state: null })
  }
})

test('the error builder maps an unknown or missing refusal reason to failed', () => {
  const failed = desktopLoginLink(`state=${STATE}&error=failed`)

  assert.equal(
    links.buildDesktopLoginErrorLink({
      state: STATE,
      error: 'refused',
      reason: 'invitation_email_mismatch',
    }),
    failed
  )
  assert.equal(links.buildDesktopLoginErrorLink({ state: STATE, error: 'refused' }), failed)
  assert.equal(
    links.buildDesktopLoginErrorLink({ state: STATE, error: 'refused', reason: '' }),
    failed
  )
  assert.equal(
    links.buildDesktopLoginErrorLink({ state: STATE, error: 'refused', reason: 'no_account' }),
    desktopLoginLink(`state=${STATE}&error=refused&reason=no_account`)
  )
})

test('isDesktopLoginRefusalReason is the rule the error builder and the link parser follow', () => {
  for (const reason of links.DESKTOP_LOGIN_REFUSAL_REASONS) {
    assert.equal(links.isDesktopLoginRefusalReason(reason), true, reason)
  }
  const unlisted = [
    'invitation_email_mismatch',
    'NO_ACCOUNT',
    ' no_account',
    '',
    'toString',
    undefined,
    null,
    42,
    ['no_account'],
  ]
  for (const reason of unlisted) {
    assert.equal(links.isDesktopLoginRefusalReason(reason), false, String(reason))
  }
  for (const reason of [...links.DESKTOP_LOGIN_REFUSAL_REASONS, ...unlisted]) {
    const parsed = links.parseDesktopLoginLink(
      links.buildDesktopLoginErrorLink({ state: STATE, error: 'refused', reason })
    )
    assert.equal(
      parsed.error,
      links.isDesktopLoginRefusalReason(reason) ? 'refused' : 'failed',
      String(reason)
    )
  }
})

test('the link parser reads a refused link with an unknown or missing reason as failed', () => {
  const failed = { kind: 'error', state: STATE, error: 'failed' }

  assert.deepEqual(
    links.parseDesktopLoginLink(
      desktopLoginLink(`state=${STATE}&error=refused&reason=invitation_email_mismatch`)
    ),
    failed
  )
  assert.deepEqual(
    links.parseDesktopLoginLink(desktopLoginLink(`state=${STATE}&error=refused`)),
    failed
  )
  assert.deepEqual(
    links.parseDesktopLoginLink(desktopLoginLink(`state=${STATE}&error=refused&reason=`)),
    failed
  )
  assert.deepEqual(
    links.parseDesktopLoginLink(desktopLoginLink(`state=${STATE}&error=refused&reason=no_account`)),
    { kind: 'error', state: STATE, error: 'refused', reason: 'no_account' }
  )
  for (const error of ['cancelled', 'unavailable', 'failed']) {
    assert.deepEqual(
      links.parseDesktopLoginLink(desktopLoginLink(`state=${STATE}&error=${error}`)),
      { kind: 'error', state: STATE, error }
    )
  }
})

test('the link parser rejects unknown errors, extra or duplicate parameters, a reason on a non-refused error, and mixed code and error links', () => {
  const environment = encodeURIComponent(ENVIRONMENT)
  const codeQuery = `state=${STATE}&code=${CODE}&environment=${environment}`
  assert.deepEqual(links.parseDesktopLoginLink(desktopLoginLink(codeQuery)), {
    kind: 'code',
    state: STATE,
    code: CODE,
    environment: ENVIRONMENT,
  })

  for (const rawUrl of [
    desktopLoginLink(`state=${STATE}&error=denied`),
    desktopLoginLink(`state=${STATE}&error=failed&extra=1`),
    desktopLoginLink(`${codeQuery}&extra=1`),
    desktopLoginLink(`state=${STATE}&state=${STATE}&error=failed`),
    desktopLoginLink(`${codeQuery}&code=${CODE}`),
    desktopLoginLink(`state=${STATE}&error=refused&reason=no_account&reason=no_account`),
    desktopLoginLink(`state=${STATE}&error=cancelled&reason=no_account`),
    desktopLoginLink(`state=${STATE}&error=failed&reason=`),
    desktopLoginLink(`state=${STATE}&code=${CODE}&error=failed`),
    desktopLoginLink(`${codeQuery}&error=failed`),
    desktopLoginLink(`${codeQuery}&reason=no_account`),
    desktopLoginLink(`state=${STATE}&code=${CODE}`),
    desktopLoginLink(`state=${STATE}&environment=${environment}`),
    desktopLoginLink(`state=${STATE}`),
    desktopLoginLink(`error=failed`),
    desktopLoginLink(`state=${STATE.slice(1)}&error=failed`),
    desktopLoginLink(`state=${STATE}&code=${CODE.slice(1)}&environment=${environment}`),
    desktopLoginLink(`state=${STATE}&code=${CODE}&environment=ftp%3A%2F%2Fedge.example.test`),
    `evenfire://desktop-login?${codeQuery}#`,
    `evenfire://desktop-login?${codeQuery}#fragment`,
    `evenfire://desktop-login/?state=${STATE}&error=failed`,
    `evenfire://desktop-login/extra?state=${STATE}&error=failed`,
    `evenfire://desktop-login:444?state=${STATE}&error=failed`,
    `evenfire://fixture-user@desktop-login?state=${STATE}&error=failed`,
    `evenfire://DESKTOP-LOGIN?state=${STATE}&error=failed`,
    `evenfire://desktop-setup?state=${STATE}&error=failed`,
    `clerum://desktop-login?state=${STATE}&error=failed`,
    `https://desktop-login/?state=${STATE}&error=failed`,
    'not a link',
    undefined,
    42,
    {},
  ]) {
    assert.equal(links.parseDesktopLoginLink(rawUrl), null, String(rawUrl))
  }
})

test('the link builders refuse a bad state, code, environment or error', () => {
  for (const values of [
    { state: STATE.slice(1), code: CODE, environment: ENVIRONMENT },
    { state: STATE, code: `${CODE.slice(1)}/`, environment: ENVIRONMENT },
    { state: STATE, code: CODE, environment: 'ftp://edge-fixture.example.test' },
    { state: STATE, code: CODE, environment: 'https://fixture-user@edge-fixture.example.test' },
    { state: STATE, code: CODE, environment: 'https://:fixture@edge-fixture.example.test' },
    { state: STATE, code: CODE, environment: `${ENVIRONMENT}?` },
    { state: STATE, code: CODE, environment: `${ENVIRONMENT}#` },
    { state: STATE, code: CODE, environment: 'not a url' },
    { state: STATE, code: CODE },
  ]) {
    assert.throws(
      () => links.buildDesktopLoginCodeLink(values),
      /Cannot create a Desktop sign-in link/
    )
  }
  for (const values of [
    { state: STATE.slice(1), error: 'failed' },
    { state: undefined, error: 'cancelled' },
    { state: STATE, error: 'denied' },
    { state: STATE },
  ]) {
    assert.throws(
      () => links.buildDesktopLoginErrorLink(values),
      /Cannot create a Desktop sign-in link/
    )
  }
  // A reason belongs only to a refusal, so another error's link carries none.
  assert.equal(
    links.buildDesktopLoginErrorLink({ state: STATE, error: 'cancelled', reason: 'no_account' }),
    desktopLoginLink(`state=${STATE}&error=cancelled`)
  )
})

test('a link environment is http or https with no user info, query or fragment, and comes back unchanged', () => {
  const roundTrip = environment =>
    links.parseDesktopLoginLink(
      links.buildDesktopLoginCodeLink({ state: STATE, code: CODE, environment })
    )
  const pathPrefix = 'https://edge-fixture.example.test/'

  for (const environment of [
    ENVIRONMENT,
    'http://edge-fixture.example.test',
    'https://edge-fixture.example.test:8443/rest',
    // 2048 characters whose percent-encoding is the longest a link can carry.
    `${pathPrefix}${'中'.repeat(2048 - pathPrefix.length)}`,
    `${pathPrefix}${'/'.repeat(2048 - pathPrefix.length)}`,
  ]) {
    assert.deepEqual(roundTrip(environment), {
      kind: 'code',
      state: STATE,
      code: CODE,
      environment,
    })
  }

  const tooLong = `${pathPrefix}${'a'.repeat(2049 - pathPrefix.length)}`
  assert.equal(tooLong.length, 2049)
  assert.throws(
    () => links.buildDesktopLoginCodeLink({ state: STATE, code: CODE, environment: tooLong }),
    /Cannot create a Desktop sign-in link/
  )
  for (const environment of [
    tooLong,
    'ftp://edge-fixture.example.test',
    'https://fixture-user@edge-fixture.example.test',
    'https://:fixture@edge-fixture.example.test',
    `${ENVIRONMENT}?`,
    `${ENVIRONMENT}?a=1`,
    `${ENVIRONMENT}#`,
    `${ENVIRONMENT}#a`,
    'edge-fixture.example.test',
  ]) {
    assert.equal(
      links.parseDesktopLoginLink(
        desktopLoginLink(
          `state=${STATE}&code=${CODE}&environment=${encodeURIComponent(environment)}`
        )
      ),
      null,
      environment
    )
  }
})

test('signInUrl parsing refuses http, user info, a query, a fragment and another path', () => {
  assert.equal(links.parseDesktopLoginSignInUrl(SIGN_IN_URL), SIGN_IN_URL)
  assert.equal(
    links.parseDesktopLoginSignInUrl('https://profile.example.test:8443/desktop-login'),
    'https://profile.example.test:8443/desktop-login'
  )
  for (const rawUrl of [
    'http://profile.example.test/desktop-login',
    'ftp://profile.example.test/desktop-login',
    'https://fixture-user@profile.example.test/desktop-login',
    'https://fixture-user:pass@profile.example.test/desktop-login',
    'https://:fixture@profile.example.test/desktop-login',
    'https://profile.example.test/desktop-login?next=1',
    'https://profile.example.test/desktop-login#challenge=1',
    'https://profile.example.test/',
    'https://profile.example.test',
    'https://profile.example.test/login',
    'https://profile.example.test/desktop-login/extra',
    'https://profile.example.test/prefix/desktop-login',
    'https://profile.example.test/desktop-login-extra',
    'not a url',
  ]) {
    assert.equal(links.parseDesktopLoginSignInUrl(rawUrl), null, rawUrl)
  }
})

test('signInUrl parsing refuses the near misses Desktop relies on it for', () => {
  assert.equal(
    links.parseDesktopLoginSignInUrl('https://profile.example.test/desktop-login'),
    'https://profile.example.test/desktop-login'
  )

  // Dot segments normalise to /desktop-login, so these two differ only in length.
  const origin = 'https://profile.example.test'
  const pathValue = '/desktop-login'
  const atLimit = `${origin}${'/.'.repeat((2048 - origin.length - pathValue.length) / 2)}${pathValue}`
  const overLimit = `${origin}${'/..'.repeat((2049 - origin.length - pathValue.length) / 3)}${pathValue}`
  assert.equal(atLimit.length, 2048)
  assert.equal(overLimit.length, 2049)
  assert.equal(new URL(overLimit).pathname, pathValue)
  assert.equal(links.parseDesktopLoginSignInUrl(atLimit), SIGN_IN_URL)

  for (const rawUrl of [
    'https://profile.example.test/desktop-login?',
    'https://profile.example.test/desktop-login#',
    'https://profile.example.test/desktop-login/',
    'https://profile.example.test/Desktop-Login',
    'https://profile.example.test/DESKTOP-LOGIN',
    overLimit,
    undefined,
    42,
    {},
    // Stringifies to a valid signInUrl, so only the type guard refuses it.
    ['https://profile.example.test/desktop-login'],
  ]) {
    assert.equal(links.parseDesktopLoginSignInUrl(rawUrl), null, String(rawUrl))
  }
})

test('the signInUrl in the edge methods fixture parses with the page-URL parser', () => {
  const { body } = readEdgeFixture('GET /api/v1/auth/methods password-and-oidc')
  const signInUrl = links.parseDesktopLoginSignInUrl(body.oidc.signInUrl)

  assert.notEqual(signInUrl, null)
  assert.equal(signInUrl, body.oidc.signInUrl)
  const pageUrl = links.buildDesktopLoginPageUrl(body.oidc.signInUrl, {
    challenge: CHALLENGE,
    state: STATE,
  })
  assert.deepEqual(links.parseDesktopLoginPageUrl(pageUrl), {
    signInUrl: body.oidc.signInUrl,
    challenge: CHALLENGE,
    state: STATE,
  })
})

test('the desktop-code-issued answer in the edge fixture round-trips through a code link', () => {
  const { body } = readEdgeFixture('POST /api/v1/oidc/profile-flow/complete desktop-code-issued')
  assert.equal(body.outcome, 'desktop_code_issued')

  const link = links.buildDesktopLoginCodeLink({
    state: STATE,
    code: body.code,
    environment: body.environment,
  })

  assert.deepEqual(links.parseDesktopLoginLink(link), {
    kind: 'code',
    state: STATE,
    code: body.code,
    environment: body.environment,
  })
})
