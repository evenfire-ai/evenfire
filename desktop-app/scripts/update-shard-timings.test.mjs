import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { timingsFromReports } from './update-shard-timings.mjs'

const SCRIPT = fileURLToPath(new URL('./update-shard-timings.mjs', import.meta.url))
const IS_MAIN_HELPER = fileURLToPath(new URL('../../scripts/ci/is-main-module.mjs', import.meta.url))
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

test('reports without any test file throw', () => {
  assert.throws(
    () => timingsFromReports([{ testResults: [] }, { testResults: [] }], ROOT, 's'),
    /no test files in the reports/
  )
})

const EXPECTED_TEXT = `${JSON.stringify({ source: 'from test', files: { 'a.test.ts': 1.5 } }, null, 2)}\n`

// The reports name files under the CI runner's checkout, which does not exist
// where the refresh runs: --root only strips that prefix and is never written.
function withRunnerReport(run) {
  const dir = mkdtempSync(join(tmpdir(), 'shard-timings-'))
  try {
    const runnerRoot = join(dir, 'runner', 'desktop-app')
    const reportPath = join(dir, 'report.json')
    writeFileSync(
      reportPath,
      JSON.stringify({
        testResults: [{ name: join(runnerRoot, 'a.test.ts'), startTime: 0, endTime: 1500 }],
      })
    )
    run({ dir, runnerRoot, reportPath })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('the CLI writes --out, and --root only strips the report paths', () => {
  withRunnerReport(({ dir, runnerRoot, reportPath }) => {
    mkdirSync(join(dir, 'out'))
    const out = join(dir, 'out', 'shard-timings.json')
    const run = spawnSync(
      process.execPath,
      [SCRIPT, '--root', runnerRoot, '--out', out, '--source', 'from test', reportPath],
      { encoding: 'utf8' }
    )
    assert.equal(run.status, 0, run.stderr)
    assert.equal(readFileSync(out, 'utf8'), EXPECTED_TEXT)
    assert.equal(existsSync(runnerRoot), false)
  })
})

test('without --out the CLI writes testSupport/shard-timings.json beside its scripts dir', () => {
  withRunnerReport(({ dir, runnerRoot, reportPath }) => {
    // A copy of the script, so the default output lands in the temp tree and
    // not in the committed desktop-app/testSupport/shard-timings.json.
    const copy = join(dir, 'checkout', 'desktop-app')
    mkdirSync(join(copy, 'scripts'), { recursive: true })
    mkdirSync(join(dir, 'checkout', 'scripts', 'ci'), { recursive: true })
    mkdirSync(join(copy, 'testSupport'))
    const script = join(copy, 'scripts', 'update-shard-timings.mjs')
    copyFileSync(SCRIPT, script)
    copyFileSync(IS_MAIN_HELPER, join(dir, 'checkout', 'scripts', 'ci', 'is-main-module.mjs'))
    const run = spawnSync(
      process.execPath,
      [script, '--root', runnerRoot, '--source', 'from test', reportPath],
      { encoding: 'utf8' }
    )
    assert.equal(run.status, 0, run.stderr)
    assert.equal(
      readFileSync(join(copy, 'testSupport', 'shard-timings.json'), 'utf8'),
      EXPECTED_TEXT
    )
    assert.equal(existsSync(runnerRoot), false)
  })
})

test('the CLI runs when called through a symlink', () => {
  withRunnerReport(({ dir, runnerRoot }) => {
    const empty = join(dir, 'empty.json')
    writeFileSync(empty, JSON.stringify({ testResults: [] }))
    const link = join(dir, 'linked-update-shard-timings.mjs')
    symlinkSync(SCRIPT, link)
    const out = join(dir, 'out.json')
    const run = spawnSync(
      process.execPath,
      [link, '--root', runnerRoot, '--out', out, '--source', 'from test', empty],
      { encoding: 'utf8' }
    )
    assert.equal(run.status, 1, run.stdout)
    assert.match(run.stderr, /shard timings: no test files in the reports/)
    assert.equal(existsSync(out), false)
  })
})
