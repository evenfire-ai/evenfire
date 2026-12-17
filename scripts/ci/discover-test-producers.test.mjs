import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { discoverTestProducers } from './discover-test-producers.mjs'

function temporaryRepository(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'evenfire-producer-discovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (relativePath, source) => {
    const target = path.join(root, relativePath)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, source)
  }
  return { root, write }
}

test('discovers producer packages through real transitive imports', t => {
  const { root, write } = temporaryRepository(t)

  write('consumer/package.json', '{}')
  write(
    'consumer/test/consumer.test.ts',
    "import { fixture } from '../testSupport/fixture.js'\nimport { relay } from '../../external-rest-api/src/relay.js'\n"
  )
  write(
    'consumer/testSupport/fixture.ts',
    "import { read } from '../../gfs-controller/src/read.js'\nexport { read as fixture }\n"
  )
  write('gfs-controller/src/read.ts', 'export const read = () => undefined\n')
  write('external-rest-api/package.json', '{}')
  write(
    'external-rest-api/src/relay.ts',
    "import { write } from '../../control-api/src/write.js'\nexport { write as relay }\n"
  )
  write('control-api/src/write.ts', 'export const write = () => undefined\n')

  assert.deepEqual(discoverTestProducers(root, 'consumer'), [
    'control-api',
    'external-rest-api',
    'gfs-controller',
  ])
})

test('ignores a helper name in test code that does not import the helper', t => {
  const { root, write } = temporaryRepository(t)

  write('no-producer/package.json', '{}')
  write(
    'no-producer/test/name-only.test.ts',
    "const name = 'createEditorMainProducerFixture'\nexport const label = `${name} is not imported here`\n"
  )

  assert.deepEqual(discoverTestProducers(root, 'no-producer'), [])
})

// Each real helper is copied unchanged, so a specifier the discovery cannot
// read fails here rather than only in the CI producer install.
for (const helper of [
  {
    label: 'the editor producer fixture',
    file: 'editorMainProducerFixture.ts',
    consumer: [
      "import { createEditorMainProducerFixture } from '../../../testSupport/editorMainProducerFixture.js'",
      "export const open = () => createEditorMainProducerFixture('resource-1', 'notes.txt')",
    ],
    modules: ['read', 'serve', 'errors', 'envelope'],
  },
  {
    label: 'the editor producer composition',
    file: 'editorProducerComposition.ts',
    consumer: [
      "import { createEditorProducerComposition } from '../../../testSupport/editorProducerComposition.js'",
      "export const open = () => createEditorProducerComposition({ resourceId: 'r', name: 'n.md', text: '' })",
    ],
    modules: ['read', 'serve', 'errors', 'envelope', 'write'],
  },
]) {
  test(`selects gfs-controller when ${helper.label} is the only path to it`, t => {
    const { root, write } = temporaryRepository(t)
    const source = readFileSync(
      new URL(`../../desktop-app/testSupport/${helper.file}`, import.meta.url),
      'utf8'
    )
    const consumerTest = [...helper.consumer, ''].join('\n')
    // The consumer names no producer package, so only the helper can select one.
    assert.doesNotMatch(consumerTest, /gfs-controller/)

    write('desktop-app/package.json', '{}')
    write(`desktop-app/testSupport/${helper.file}`, source)
    for (const module of helper.modules) {
      write(`gfs-controller/src/api/${module}.ts`, 'export {}\n')
    }
    assert.deepEqual(discoverTestProducers(root, 'desktop-app'), [])

    write('desktop-app/ui/src/__tests__/editor.test.tsx', consumerTest)
    assert.deepEqual(discoverTestProducers(root, 'desktop-app'), ['gfs-controller'])
  })
}

test('selects a URL-loaded producer only from a dynamic import', t => {
  const { root, write } = temporaryRepository(t)

  write('consumer/package.json', '{}')
  write('consumer/test/consumer.test.ts', "import { load } from '../testSupport/loader.js'\n")
  write(
    'consumer/testSupport/loader.ts',
    [
      "import { readFileSync } from 'node:fs'",
      "export const text = readFileSync(new URL('../../gfs-controller/src/read.ts', import.meta.url))",
      "// await import(/* @vite-ignore */ new URL('../../gfs-controller/src/read.ts', import.meta.url).pathname)",
      'export const load = () => text',
      '',
    ].join('\n')
  )
  write('gfs-controller/src/read.ts', 'export const read = () => undefined\n')

  assert.deepEqual(discoverTestProducers(root, 'consumer'), [])

  write(
    'consumer/testSupport/loader.ts',
    [
      'export const load = async () =>',
      '  await import(',
      "    /* @vite-ignore */ new URL('../../gfs-controller/src/read.ts', import.meta.url).pathname",
      '  )',
      '',
    ].join('\n')
  )
  assert.deepEqual(discoverTestProducers(root, 'consumer'), ['gfs-controller'])
})
