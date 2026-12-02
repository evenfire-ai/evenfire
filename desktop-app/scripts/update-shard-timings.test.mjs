import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { timingsFromReports } from './update-shard-timings.mjs'

const SCRIPT = fileURLToPath(new URL('./update-shard-timings.mjs', import.meta.url))
const ROOT = '/work/desktop-app'

function file(name, startTime, endTime) {
  return { name: `${ROOT}/${name}`, startTime, endTime, status: 'passed' }
}

test('durations come from endTime minus startTime', () => {
  const { files } = timingsFromReports(
    [{ testResults: [file('a.test.ts', 1000, 3500)] }],
    ROOT,
    's'
  )
  assert.deepEqual(files, { 'a.test.ts': 2.5 })
})

test('durations are rounded to 2 decimals', () => {
  const { files } = timingsFromReports([{ testResults: [file('a.test.ts', 0, 1234)] }], ROOT, 's')
  assert.equal(files['a.test.ts'], 1.23)
})

test('paths are relative to root and keys are sorted', () => {
  const result = timingsFromReports(
    [
      { testResults: [file('src/z.test.ts', 0, 1000)] },
      { testResults: [file('src/a.test.ts', 0, 2000), file('b.test.ts', 0, 3000)] },
    ],
    ROOT,
    'the source'
  )
  assert.equal(result.source, 'the source')
  assert.deepEqual(Object.keys(result.files), ['b.test.ts', 'src/a.test.ts', 'src/z.test.ts'])
})

test('the same file in two reports throws', () => {
  assert.throws(
    () =>
      timingsFromReports(
        [
          { testResults: [file('a.test.ts', 0, 1000)] },
          { testResults: [file('a.test.ts', 0, 1000)] },
        ],
        ROOT,
        's'
      ),
    /a\.test\.ts/
  )
})

test('a report with no testResults array throws', () => {
  assert.throws(() => timingsFromReports([{}], ROOT, 's'), /testResults/)
})

test('a file outside root throws', () => {
  assert.throws(
    () =>
      timingsFromReports(
        [{ testResults: [{ ...file('a.test.ts', 0, 1), name: '/other/a.test.ts' }] }],
        ROOT,
        's'
      ),
    /outside/
  )
})

test('a file without numeric start and end times throws', () => {
  assert.throws(
    () => timingsFromReports([{ testResults: [{ name: `${ROOT}/a.test.ts` }] }], ROOT, 's'),
    /startTime/
  )
})

test('the CLI writes testSupport/shard-timings.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shard-timings-'))
  try {
    const root = join(dir, 'desktop-app')
    mkdirSync(join(root, 'testSupport'), { recursive: true })
    const reportPath = join(dir, 'report.json')
    writeFileSync(
      reportPath,
      JSON.stringify({
        testResults: [{ name: join(root, 'a.test.ts'), startTime: 0, endTime: 1500 }],
      })
    )
    const run = spawnSync(
      process.execPath,
      [SCRIPT, '--root', root, '--source', 'from test', reportPath],
      { encoding: 'utf8' }
    )
    assert.equal(run.status, 0, run.stderr)
    const text = readFileSync(join(root, 'testSupport', 'shard-timings.json'), 'utf8')
    assert.equal(
      text,
      `${JSON.stringify({ source: 'from test', files: { 'a.test.ts': 1.5 } }, null, 2)}\n`
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
