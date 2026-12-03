import assert from 'node:assert/strict'
import { test } from 'node:test'
import { packageRoots } from '../prettier/paths.mjs'
import {
  bumpPatchVersion,
  codeChangedFor,
  compareVersions,
  counterRoots,
  dependsOnJwtPolicy,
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
    assert.equal(codeChangedFor(root, [file], false), false, file)
  }
  // scripts/ is dev-only for control-api only; the same name counts elsewhere.
  assert.equal(codeChangedFor('external-rest-api', ['external-rest-api/scripts/run.mjs'], false), true)
  // Dev-only root file names count lower down.
  assert.equal(codeChangedFor('control-api', ['control-api/src/Makefile'], false), true)
})

test('codeChangedFor counts a src change', () => {
  assert.equal(codeChangedFor('control-api', ['control-api/src/config.ts'], false), true)
  assert.equal(
    codeChangedFor('external-rest-api', ['docs/x.txt', 'external-rest-api/src/app.ts'], false),
    true
  )
  assert.equal(codeChangedFor('control-api', ['external-rest-api/src/app.ts'], false), false)
})

test('codeChangedFor counts packages/jwt-key-policy only for consumers', () => {
  const files = ['packages/jwt-key-policy/src/index.ts']
  assert.equal(codeChangedFor('control-api', files, true), true)
  assert.equal(codeChangedFor('control-api', files, false), false)
})

test('dependsOnJwtPolicy reads a file: dependency', () => {
  const withDependency = {
    dependencies: { '@clerum/jwt-key-policy': 'file:../packages/jwt-key-policy' },
  }
  assert.equal(dependsOnJwtPolicy(withDependency, 'control-api'), true)
  assert.equal(dependsOnJwtPolicy({ dependencies: { zod: '^3.0.0' } }, 'control-api'), false)
  assert.equal(dependsOnJwtPolicy({}, 'control-api'), false)
  assert.equal(
    dependsOnJwtPolicy(
      { dependencies: { other: 'file:../packages/workflow-sdk' } },
      'control-api'
    ),
    false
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
