#!/usr/bin/env node
// Gate verifier for Vitest suites that run as several shard jobs.
//
//   needs:   proves every job the gate depends on finished with result "success"
//            (the gate passes `toJSON(needs)`).
//   reports: proves the shard artifacts form a complete 1..N set, that every
//            file `vitest list --filesOnly --json` found ran in exactly one
//            shard report, and writes the combined Vitest JSON report for the
//            pinned-suite checker (assert-pinned-vitest-suites.mjs) and the
//            public PostgreSQL census (password-recovery-suite-contract.mjs).
//
// Usage:
//   node scripts/ci/verify-vitest-shards.mjs needs '<json>'
//   node scripts/ci/verify-vitest-shards.mjs reports --service <s> --root <dir> \
//     --dir <artifacts dir> --combined <out.json>
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** One message per needed job whose result is not "success". */
export function needsViolations(needs) {
  const jobs = Object.entries(needs ?? {})
  if (jobs.length === 0) return ['no needed jobs were given']
  return jobs
    .filter(([, job]) => job?.result !== 'success')
    .map(([name, job]) => `${name}: result is ${job?.result}, expected success`)
}

/** One message per defect in the set of shards: it must be exactly 1..count. */
export function shardSetViolations(shards) {
  if (shards.length === 0) return ['no shard reports were found']
  const counts = [...new Set(shards.map(shard => shard.count))]
  if (counts.length > 1) {
    return [`shards were run with different shard counts: ${counts.sort().join(', ')}`]
  }
  const [count] = counts
  const violations = []
  for (let index = 1; index <= count; index += 1) {
    const seen = shards.filter(shard => shard.index === index).length
    if (seen === 0) violations.push(`shard ${index} of ${count} is missing`)
    else if (seen > 1) violations.push(`shard ${index} of ${count} appears ${seen} times`)
  }
  for (const shard of shards) {
    if (!Number.isInteger(shard.index) || shard.index < 1 || shard.index > count) {
      violations.push(`shard ${shard.index} of ${count} is outside 1..${count}`)
    }
  }
  return violations
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Reads the shard report paths and the file list path for one service. */
export function readShardArtifacts(dir, service) {
  const shardName = new RegExp(`^vitest-${escapeRegExp(service)}-shard-(\\d+)-of-(\\d+)$`)
  const filesName = `vitest-${service}-files`
  const shards = []
  let filesPath = null
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (!statSync(path).isDirectory()) continue
    const match = shardName.exec(entry)
    if (match) {
      const reportPath = join(path, 'report.json')
      shards.push({
        index: Number(match[1]),
        count: Number(match[2]),
        reportPath: existsSync(reportPath) ? reportPath : null,
      })
    } else if (entry === filesName) {
      const candidate = join(path, 'files.json')
      if (existsSync(candidate)) filesPath = candidate
    }
  }
  shards.sort((a, b) => a.index - b.index || a.count - b.count)
  return { shards, filesPath }
}

/**
 * One message per file that did not run exactly once across the shard reports,
 * and one per report without a testResults array. Such a report is left out of
 * the coverage count, so its files also show as having run in no shard.
 */
export function coverageViolations(reports, listed, root) {
  const prefix = `${root}/`
  const relative = path => path.slice(prefix.length)
  const violations = []
  const ranIn = new Map()
  for (const { index, report } of reports) {
    if (!Array.isArray(report?.testResults)) {
      violations.push(`shard ${index}: report has no testResults array`)
      continue
    }
    for (const file of report.testResults) {
      if (typeof file.name !== 'string' || !file.name.startsWith(prefix)) {
        violations.push(`shard ${index}: ${file.name} is outside ${root}`)
        continue
      }
      ranIn.set(file.name, [...(ranIn.get(file.name) ?? []), index])
    }
  }
  const listedSet = new Set(listed)
  for (const path of listedSet) {
    if (!path.startsWith(prefix)) {
      violations.push(`${path}: listed file is outside ${root}`)
      continue
    }
    const shards = ranIn.get(path) ?? []
    if (shards.length === 0) violations.push(`${relative(path)}: ran in no shard`)
    else if (shards.length > 1) {
      violations.push(`${relative(path)}: ran in shards ${shards.join(', ')}, expected exactly 1`)
    }
  }
  for (const [path, shards] of ranIn) {
    if (!listedSet.has(path)) {
      violations.push(
        `${relative(path)}: reported by shard ${shards.join(', ')} but not in the file list`
      )
    }
  }
  return violations
}

/** The Vitest JSON report's top-level counts, summed across shards. */
const REPORT_TOTALS = [
  'numTotalTestSuites',
  'numPassedTestSuites',
  'numFailedTestSuites',
  'numPendingTestSuites',
  'numTotalTests',
  'numPassedTests',
  'numFailedTests',
  'numPendingTests',
  'numTodoTests',
]

/**
 * The shard reports' testResults concatenated, in the order given, with the
 * Vitest totals summed and `success` true only when every shard's is true. A
 * total is left out when any shard report lacks an integer for it, so a reader
 * of the totals (password-recovery-suite-contract.mjs report) fails instead of
 * reading a default. A report without a testResults array throws; the CLI has
 * already failed on it through coverageViolations by then.
 */
export function combineReports(reports) {
  const combined = {
    testResults: reports.flatMap((report, position) => {
      if (!Array.isArray(report?.testResults)) {
        throw new Error(`report ${position + 1} has no testResults array`)
      }
      return report.testResults
    }),
  }
  for (const key of REPORT_TOTALS) {
    if (reports.every(report => Number.isInteger(report[key]))) {
      combined[key] = reports.reduce((sum, report) => sum + report[key], 0)
    }
  }
  combined.success = reports.length > 0 && reports.every(report => report.success === true)
  return combined
}

function readJson(path, what) {
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')) }
  } catch (error) {
    return { violation: `${what} ${path} is unreadable: ${error.message}` }
  }
}

function option(args, name) {
  const at = args.indexOf(name)
  return at === -1 ? undefined : args[at + 1]
}

function fail(violations) {
  for (const violation of violations) console.error(`vitest shards: ${violation}`)
  process.exit(1)
}

function runReports(args) {
  const [service, root, dir, combined] = ['--service', '--root', '--dir', '--combined'].map(name =>
    option(args, name)
  )
  if (!service || !root || !dir || !combined) {
    console.error(
      'usage: verify-vitest-shards.mjs reports --service <s> --root <dir> --dir <dir> --combined <out.json>'
    )
    process.exit(2)
  }
  const { shards, filesPath } = readShardArtifacts(dir, service)
  const violations = shardSetViolations(shards)
  for (const shard of shards) {
    if (shard.reportPath === null) {
      violations.push(`shard ${shard.index} of ${shard.count} has no report.json`)
    }
  }
  if (filesPath === null) violations.push(`vitest-${service}-files/files.json is missing`)
  if (violations.length > 0) fail(violations)

  const reports = []
  for (const shard of shards) {
    const { value, violation } = readJson(shard.reportPath, 'report')
    if (violation) violations.push(violation)
    else reports.push({ index: shard.index, report: value })
  }
  const { value: files, violation: filesViolation } = readJson(filesPath, 'file list')
  if (filesViolation) violations.push(filesViolation)
  else if (!Array.isArray(files)) violations.push(`file list ${filesPath} is not an array`)
  if (violations.length > 0) fail(violations)

  const coverage = coverageViolations(
    reports,
    files.map(entry => entry.file),
    root
  )
  if (coverage.length > 0) fail(coverage)

  writeFileSync(combined, JSON.stringify(combineReports(reports.map(entry => entry.report))))
  console.log(
    `vitest shards: ${service}: ${shards.length} shards ran ${files.length} files exactly once`
  )
}

// Node resolves symlinks in import.meta.url but not in argv[1]. Comparing with
// the real path of argv[1] keeps a symlinked invocation from silently doing
// nothing and exiting 0.
function invokedAsMain() {
  if (!process.argv[1]) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch (error) {
    // argv[1] is not a file (node -e, stdin): this module was imported, not run.
    if (error.code === 'ENOENT') return false
    throw error
  }
}

if (invokedAsMain()) {
  const [mode, ...args] = process.argv.slice(2)
  if (mode === 'needs') {
    let needs
    try {
      needs = JSON.parse(args[0] ?? '')
    } catch (error) {
      fail([`the needs argument is not valid JSON: ${error.message}`])
    }
    const violations = needsViolations(needs)
    if (violations.length > 0) fail(violations)
    console.log(`vitest shards: needed jobs succeeded: ${Object.keys(needs).join(', ')}`)
  } else if (mode === 'reports') {
    runReports(args)
  } else {
    console.error('usage: verify-vitest-shards.mjs needs <json> | reports --service ...')
    process.exit(2)
  }
}
