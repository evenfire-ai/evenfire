import assert from 'node:assert/strict'
import { test } from 'node:test'
import { packageRoots } from '../prettier/paths.mjs'
import {
  bumpPatchVersion,
  codeChangedFor,
  compareVersions,
  counterRoots,
  sharedRuntimePackagesOf,
} from './service-counter-roots.mjs'

test('counterRoots equals packageRoots', () => {
  assert.deepEqual(counterRoots(), [...packageRoots].sort())
})

test('codeChangedFor ignores tests, Markdown, test dirs, dev dirs, dev-only root files and the release manifest', () => {
  const ignored = [
    ['control-api', 'control-api/src/config.test.ts'],
    ['control-api', 'control-api/src/__tests__/helper.ts'],
    ['control-api', 'control-api/src/fixtures.testFixtures.ts'],
    ['control-api', 'control-api/README.md'],
    ['control-api', 'control-api/test/support.ts'],
    ['control-api', 'control-api/tests/support.ts'],
    ['control-api', 'control-api/e2e/flow.ts'],
    ['control-api', 'control-api/scripts/dev.mjs'],
    ['control-api', 'control-api/Makefile'],
    ['control-api', 'control-api/vitest.config.ts'],
    ['control-api', 'control-api/.env.example'],
    ['external-rest-api', 'external-rest-api/src/releaseManifest.ts'],
  ]
  for (const [root, file] of ignored) {
    assert.equal(codeChangedFor(root, [file], []), false, file)
  }
  // scripts/ is dev-only for control-api only; the same name counts elsewhere.
  assert.equal(codeChangedFor('external-rest-api', ['external-rest-api/scripts/run.mjs'], []), true)
  // Dev-only root file names count lower down.
  assert.equal(codeChangedFor('control-api', ['control-api/src/Makefile'], []), true)
})

test('codeChangedFor counts a src change', () => {
  assert.equal(codeChangedFor('control-api', ['control-api/src/config.ts'], []), true)
  assert.equal(
    codeChangedFor('external-rest-api', ['docs/x.txt', 'external-rest-api/src/app.ts'], []),
    true
  )
  assert.equal(codeChangedFor('control-api', ['external-rest-api/src/app.ts'], []), false)
})

test('codeChangedFor counts a file only for its innermost counter root', () => {
  // The real nesting in packageRoots: mcp-servers holds mcp-servers/web-search, and tests/e2e
  // holds tests/e2e/fixtures, which holds tests/e2e/fixtures/mock-mcp-server.
  for (const root of [
    'mcp-servers',
    'mcp-servers/web-search',
    'tests/e2e',
    'tests/e2e/fixtures',
    'tests/e2e/fixtures/mock-mcp-server',
  ]) {
    assert.ok(packageRoots.includes(root), `${root} is no longer in packageRoots`)
  }
  const innermost = {
    'mcp-servers/web-search/src/index.ts': 'mcp-servers/web-search',
    'mcp-servers/utils/client.ts': 'mcp-servers',
    'tests/e2e/fixtures/mock-mcp-server/src/server.ts': 'tests/e2e/fixtures/mock-mcp-server',
    'tests/e2e/fixtures/secret-manager.ts': 'tests/e2e/fixtures',
    'tests/e2e/helpers.ts': 'tests/e2e',
  }
  for (const [file, root] of Object.entries(innermost)) {
    const counted = counterRoots().filter(candidate => codeChangedFor(candidate, [file], []))
    assert.deepEqual(counted, [root], file)
  }
  // The shared-package rule is unchanged for a root that holds another.
  assert.equal(
    codeChangedFor(
      'mcp-servers',
      ['packages/jwt-key-policy/index.cjs'],
      ['packages/jwt-key-policy/']
    ),
    true
  )
})

test('codeChangedFor counts a shared runtime package only for the roots that declare it', () => {
  for (const shared of ['packages/jwt-key-policy/', 'packages/desktop-app-links/']) {
    const files = [`${shared}src/index.ts`]
    assert.equal(codeChangedFor('external-rest-api', files, [shared]), true, shared)
    assert.equal(codeChangedFor('external-rest-api', files, []), false, shared)
  }
  assert.equal(
    codeChangedFor(
      'profile-ui',
      ['packages/desktop-app-links/index.cjs'],
      ['packages/jwt-key-policy/']
    ),
    false
  )
})

test('sharedRuntimePackagesOf reads file: dependencies', () => {
  const both = {
    dependencies: {
      '@clerum/desktop-app-links': 'file:../packages/desktop-app-links',
      '@clerum/jwt-key-policy': 'file:../packages/jwt-key-policy',
    },
  }
  assert.deepEqual(sharedRuntimePackagesOf(both, 'external-rest-api'), [
    'packages/desktop-app-links/',
    'packages/jwt-key-policy/',
  ])
  assert.deepEqual(
    sharedRuntimePackagesOf(
      { dependencies: { '@clerum/desktop-app-links': 'file:../../packages/desktop-app-links' } },
      'mcp-servers/web-search'
    ),
    ['packages/desktop-app-links/']
  )
  assert.deepEqual(sharedRuntimePackagesOf({ dependencies: { zod: '^3.0.0' } }, 'control-api'), [])
  assert.deepEqual(sharedRuntimePackagesOf({}, 'control-api'), [])
  assert.deepEqual(
    sharedRuntimePackagesOf(
      { dependencies: { other: 'file:../packages/workflow-sdk' } },
      'control-api'
    ),
    []
  )
})

test('bumpPatchVersion keeps a prerelease', () => {
  assert.equal(bumpPatchVersion('1.0.37-beta.0'), '1.0.38-beta.0')
  assert.equal(bumpPatchVersion('0.1.9'), '0.1.10')
  assert.throws(() => bumpPatchVersion('nope'), /Unsupported version format: nope/)
})

test('compareVersions orders numerically', () => {
  assert.equal(compareVersions('0.1.10', '0.1.9'), 1)
  assert.equal(compareVersions('0.1.9', '0.1.10'), -1)
  assert.equal(compareVersions('0.1.9', '0.1.9'), 0)
  assert.equal(compareVersions('1.0.37', '1.0.37-beta.0'), 1)
  assert.equal(compareVersions('1.0.37-beta.0', '1.0.37'), -1)
  assert.equal(compareVersions('1.0.37-beta.0', '1.0.37-beta.0'), 0)
  assert.equal(compareVersions('1.0.37-beta.0', '1.0.37-beta.1'), null)
  assert.equal(compareVersions('x', '1.0.0'), null)
})
