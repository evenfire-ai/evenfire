import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { discoverTestProducers } from './discover-test-producers.mjs'

test('discovers producer packages through real transitive imports and ignores helper-name text', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'evenfire-producer-discovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (relativePath, source) => {
    const target = path.join(root, relativePath)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, source)
  }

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
  write('consumer/test/no-import.test.ts', "const name = 'createEditorMainProducerFixture'\n")
  write('no-producer/package.json', '{}')
  write(
    'no-producer/test/name-only.test.ts',
    "// createEditorMainProducerFixture used to select GFS dependencies\n"
  )

  assert.deepEqual(discoverTestProducers(root, 'consumer'), [
    'control-api',
    'external-rest-api',
    'gfs-controller',
  ])
  assert.deepEqual(discoverTestProducers(root, 'no-producer'), [])
})
