import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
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
import {
  combineReports,
  coverageViolations,
  needsViolations,
  readShardArtifacts,
  shardSetViolations,
} from './verify-vitest-shards.mjs'
import { reportViolations } from './password-recovery-suite-contract.mjs'

const SCRIPT = fileURLToPath(new URL('./verify-vitest-shards.mjs', import.meta.url))
const ROOT = '/work/control-api'

function abs(name) {
  return `${ROOT}/${name}`
}

function report(...names) {
  return { testResults: names.map(name => ({ name: abs(name), status: 'passed' })) }
}

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'vitest-shards-'))
  try {
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeJson(dir, relativePath, value) {
  const path = join(dir, relativePath)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
  return path
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
}

test('needs: all success passes', () => {
  assert.deepEqual(needsViolations({ 'desktop-app-shards': { result: 'success' } }), [])
})

test('needs: failure, cancelled and skipped each fail', () => {
  for (const result of ['failure', 'cancelled', 'skipped']) {
    const violations = needsViolations({ 'desktop-app-shards': { result } })
    assert.equal(violations.length, 1)
    assert.ok(violations[0].includes(result), violations[0])
    assert.ok(violations[0].includes('desktop-app-shards'), violations[0])
  }
})

test('needs: empty fails', () => {
  assert.deepEqual(needsViolations({}), ['no needed jobs were given'])
})

test('shard set: 1..3 of 3 passes', () => {
  const shards = [1, 2, 3].map(index => ({ index, count: 3, reportPath: `/r/${index}.json` }))
  assert.deepEqual(shardSetViolations(shards), [])
})

test('shard set: a missing index fails', () => {
  const shards = [1, 3].map(index => ({ index, count: 3, reportPath: `/r/${index}.json` }))
  const violations = shardSetViolations(shards)
  assert.equal(violations.length, 1)
  assert.match(violations[0], /shard 2 of 3/)
})

test('shard set: mixed counts fail', () => {
  const violations = shardSetViolations([
    { index: 1, count: 3, reportPath: '/r/1.json' },
    { index: 2, count: 4, reportPath: '/r/2.json' },
  ])
  assert.ok(violations.length >= 1)
  assert.match(violations[0], /different shard counts/)
})

test('shard set: a duplicate index fails', () => {
  const violations = shardSetViolations([
    { index: 1, count: 2, reportPath: '/r/a.json' },
    { index: 1, count: 2, reportPath: '/r/b.json' },
    { index: 2, count: 2, reportPath: '/r/c.json' },
  ])
  assert.deepEqual(violations, ['shard 1 of 2 appears 2 times'])
})

test('shard set: empty fails', () => {
  assert.deepEqual(shardSetViolations([]), ['no shard reports were found'])
})

test('artifacts: a shard directory without report.json is reported', () => {
  withDir(dir => {
    writeJson(dir, 'vitest-control-api-shard-1-of-2/report.json', report('a.test.ts'))
    mkdirSync(join(dir, 'vitest-control-api-shard-2-of-2'))
    writeJson(dir, 'vitest-control-api-files/files.json', [{ file: abs('a.test.ts') }])

    const { shards, filesPath } = readShardArtifacts(dir, 'control-api')
    assert.equal(shards.length, 2)
    assert.equal(shards[0].reportPath, join(dir, 'vitest-control-api-shard-1-of-2/report.json'))
    assert.deepEqual(
      { index: shards[1].index, count: shards[1].count, reportPath: shards[1].reportPath },
      { index: 2, count: 2, reportPath: null }
    )
    assert.equal(filesPath, join(dir, 'vitest-control-api-files/files.json'))

    const combined = join(dir, 'combined.json')
    const result = runCli([
      'reports',
      '--service',
      'control-api',
      '--root',
      ROOT,
      '--dir',
      dir,
      '--combined',
      combined,
    ])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /vitest shards: .*shard 2 of 2.*report\.json/)
  })
})

test("artifacts: another service's directories are ignored", () => {
  withDir(dir => {
    writeJson(dir, 'vitest-control-api-shard-1-of-1/report.json', report('a.test.ts'))
    writeJson(dir, 'vitest-mcp-host-shard-1-of-3/report.json', report('b.test.ts'))
    writeJson(dir, 'vitest-mcp-host-files/files.json', [])

    const { shards, filesPath } = readShardArtifacts(dir, 'control-api')
    assert.deepEqual(
      shards.map(shard => [shard.index, shard.count]),
      [[1, 1]]
    )
    assert.equal(filesPath, null)
  })
})

test('coverage: every listed file exactly once passes', () => {
  const reports = [
    { index: 1, report: report('a.test.ts') },
    { index: 2, report: report('b.test.ts', 'c.test.ts') },
  ]
  const listed = ['a.test.ts', 'b.test.ts', 'c.test.ts'].map(abs)
  assert.deepEqual(coverageViolations(reports, listed, ROOT), [])
})

test('coverage: a listed file in no shard fails', () => {
  const violations = coverageViolations(
    [{ index: 1, report: report('a.test.ts') }],
    [abs('a.test.ts'), abs('test/missing.test.ts')],
    ROOT
  )
  assert.equal(violations.length, 1)
  assert.ok(violations[0].includes('test/missing.test.ts'), violations[0])
  assert.ok(!violations[0].includes(ROOT), violations[0])
})

test('coverage: a file in two shards fails', () => {
  const violations = coverageViolations(
    [
      { index: 1, report: report('a.test.ts') },
      { index: 3, report: report('a.test.ts') },
    ],
    [abs('a.test.ts')],
    ROOT
  )
  assert.equal(violations.length, 1)
  assert.ok(violations[0].includes('a.test.ts'), violations[0])
  assert.match(violations[0], /shards 1, 3/)
})

test('coverage: a reported file not listed fails', () => {
  const violations = coverageViolations(
    [{ index: 2, report: report('a.test.ts', 'extra.test.ts') }],
    [abs('a.test.ts')],
    ROOT
  )
  assert.equal(violations.length, 1)
  assert.ok(violations[0].includes('extra.test.ts'), violations[0])
  assert.match(violations[0], /shard 2/)
})

test('coverage: a path outside root fails', () => {
  const outside = '/elsewhere/a.test.ts'
  const violations = coverageViolations(
    [{ index: 1, report: { testResults: [{ name: outside }] } }],
    [outside],
    ROOT
  )
  assert.ok(violations.length >= 1)
  assert.ok(
    violations.every(violation => violation.includes(outside)),
    violations.join('\n')
  )
  assert.match(violations[0], /outside/)
})

test('coverage: a report without a testResults array is reported by shard', () => {
  for (const bad of [{}, { testResults: null }, null]) {
    const violations = coverageViolations(
      [
        { index: 1, report: report('a.test.ts') },
        { index: 2, report: bad },
      ],
      [abs('a.test.ts')],
      ROOT
    )
    assert.deepEqual(
      violations,
      ['shard 2: report has no testResults array'],
      `report ${JSON.stringify(bad)}`
    )
  }
})

test('combine: a report without a testResults array throws', () => {
  assert.throws(
    () => combineReports([report('a.test.ts'), {}]),
    /report 2 has no testResults array/
  )
})

test('combine: concatenates testResults in shard order', () => {
  const combined = combineReports([report('a.test.ts'), report('b.test.ts', 'c.test.ts')])
  assert.deepEqual(
    combined.testResults.map(file => file.name),
    ['a.test.ts', 'b.test.ts', 'c.test.ts'].map(abs)
  )
})

// A shard report as Vitest's JSON reporter writes it: the per-file results and the run's totals.
function passingShard(...names) {
  const testResults = names.map(name => ({
    name: abs(name),
    status: 'passed',
    assertionResults: [{ fullName: `${name} works`, status: 'passed' }],
  }))
  return {
    numTotalTestSuites: names.length,
    numPassedTestSuites: names.length,
    numFailedTestSuites: 0,
    numPendingTestSuites: 0,
    numTotalTests: names.length,
    numPassedTests: names.length,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    success: true,
    testResults,
  }
}

test('combine: sums the Vitest totals and keeps success when every shard passed', () => {
  const combined = combineReports([passingShard('a.test.ts'), passingShard('b.test.ts', 'c.test.ts')])
  const { testResults, ...totals } = combined
  assert.equal(testResults.length, 3)
  assert.deepEqual(totals, {
    numTotalTestSuites: 3,
    numPassedTestSuites: 3,
    numFailedTestSuites: 0,
    numPendingTestSuites: 0,
    numTotalTests: 3,
    numPassedTests: 3,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    success: true,
  })
})

test('combine: one failed shard makes success false and its failures count', () => {
  const failed = { ...passingShard('b.test.ts'), numFailedTests: 1, success: false }
  const combined = combineReports([passingShard('a.test.ts'), failed])
  assert.equal(combined.success, false)
  assert.equal(combined.numFailedTests, 1)
})

test('combine: a total one shard lacks is left out, and success is false', () => {
  const { numPendingTests, success, ...partial } = passingShard('b.test.ts')
  assert.equal(numPendingTests, 0)
  assert.equal(success, true)
  const combined = combineReports([passingShard('a.test.ts'), partial])
  assert.equal(Object.hasOwn(combined, 'numPendingTests'), false)
  assert.equal(combined.numTotalTests, 2)
  assert.equal(combined.success, false)
})

test('combine: no reports is not a success', () => {
  assert.deepEqual(combineReports([]).success, false)
})

test('combine: the public PostgreSQL census accepts the combined report of passing shards', () => {
  const manifest = {
    publicPostgres: ['control-api/a.realPostgres.test.ts', 'control-api/b.realPostgres.test.ts'],
  }
  const shards = [passingShard('a.realPostgres.test.ts'), passingShard('b.realPostgres.test.ts')]
  assert.deepEqual(
    reportViolations('/work', manifest, 'publicPostgres', combineReports(shards)),
    []
  )
  const { numPendingTests, ...partial } = shards[1]
  assert.equal(numPendingTests, 0)
  assert.deepEqual(
    reportViolations('/work', manifest, 'publicPostgres', combineReports([shards[0], partial])),
    ['Required PostgreSQL report contains skipped/todo tests']
  )
})

test('cli: reports writes the combined report and exits 0', () => {
  withDir(dir => {
    writeJson(dir, 'vitest-control-api-shard-2-of-2/report.json', report('b.test.ts'))
    writeJson(dir, 'vitest-control-api-shard-1-of-2/report.json', report('a.test.ts'))
    writeJson(dir, 'vitest-control-api-files/files.json', [
      { file: abs('a.test.ts') },
      { file: abs('b.test.ts'), projectName: 'unit' },
    ])
    const combined = join(dir, 'out', 'combined.json')
    mkdirSync(join(dir, 'out'))

    const result = runCli([
      'reports',
      '--service',
      'control-api',
      '--root',
      ROOT,
      '--dir',
      dir,
      '--combined',
      combined,
    ])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /vitest shards: /)
    const written = JSON.parse(readFileSync(combined, 'utf8'))
    assert.deepEqual(
      written.testResults.map(file => file.name),
      [abs('a.test.ts'), abs('b.test.ts')]
    )
  })
})

test('cli: a shard report without testResults fails by shard and writes nothing', () => {
  withDir(dir => {
    writeJson(dir, 'vitest-control-api-shard-1-of-2/report.json', report('a.test.ts'))
    writeJson(dir, 'vitest-control-api-shard-2-of-2/report.json', {})
    writeJson(dir, 'vitest-control-api-files/files.json', [{ file: abs('a.test.ts') }])
    const combined = join(dir, 'combined.json')

    const result = runCli([
      'reports',
      '--service',
      'control-api',
      '--root',
      ROOT,
      '--dir',
      dir,
      '--combined',
      combined,
    ])
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /vitest shards: shard 2: report has no testResults array/)
    assert.equal(existsSync(combined), false)
  })
})

test('cli: needs exits 1 on a failed job and 0 on success', () => {
  const bad = runCli([
    'needs',
    JSON.stringify({ 'desktop-app-shards': { result: 'failure', outputs: {} } }),
  ])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /vitest shards: .*failure/)
  const ok = runCli([
    'needs',
    JSON.stringify({ 'desktop-app-shards': { result: 'success', outputs: {} } }),
  ])
  assert.equal(ok.status, 0, ok.stderr)
})

test('cli: called through a symlink, the checks still run', () => {
  withDir(dir => {
    const link = join(dir, 'linked-verify-vitest-shards.mjs')
    symlinkSync(SCRIPT, link)
    const result = spawnSync(process.execPath, [link, 'needs', '{}'], { encoding: 'utf8' })
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /vitest shards: no needed jobs were given/)
  })
})
