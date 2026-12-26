#!/usr/bin/env node
// Regenerates a shard timings file from per-shard Vitest JSON reports. Those files split
// the desktop-app, mcp-host and control-api Real-Postgres suites across CI shards:
//   desktop-app/testSupport/shard-timings.json (the default --out)
//   mcp-host/test/shard-timings.json
//   control-api/test/real-postgres-shard-timings.json
//
// Usage:
//   node desktop-app/scripts/update-shard-timings.mjs --root <package dir in the reports> \
//     [--out <timings.json>] --source '<text>' <report.json>...
//
// --root is the package directory the reports name files under, such as the
// CI runner's /home/runner/work/evenfire/evenfire/desktop-app. It is only
// stripped from the report paths. --out defaults to this script's
// ../testSupport/shard-timings.json.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DEFAULT_OUT = fileURLToPath(new URL('../testSupport/shard-timings.json', import.meta.url))

/**
 * Per-file seconds ((endTime - startTime) / 1000, 2 decimals) keyed by path
 * relative to root, keys sorted. Throws on malformed reports, files outside
 * root, files that appear twice and reports that hold no test file at all.
 */
export function timingsFromReports(reports, root, source) {
  const prefix = `${root}/`
  const seconds = new Map()
  reports.forEach((report, position) => {
    if (!Array.isArray(report?.testResults)) {
      throw new Error(`report ${position + 1} has no testResults array`)
    }
    for (const file of report.testResults) {
      if (typeof file.name !== 'string' || !file.name.startsWith(prefix)) {
        throw new Error(`report ${position + 1}: ${file.name} is outside ${root}`)
      }
      if (!Number.isFinite(file.startTime) || !Number.isFinite(file.endTime)) {
        throw new Error(`report ${position + 1}: ${file.name} has no numeric startTime and endTime`)
      }
      const relative = file.name.slice(prefix.length)
      if (seconds.has(relative)) throw new Error(`${relative} appears in more than one report`)
      seconds.set(relative, Math.round((file.endTime - file.startTime) / 10) / 100)
    }
  })
  if (seconds.size === 0) throw new Error('no test files in the reports')
  const files = {}
  for (const key of [...seconds.keys()].sort()) files[key] = seconds.get(key)
  return { source, files }
}

function option(args, name) {
  const at = args.indexOf(name)
  return at === -1 ? undefined : args[at + 1]
}

function main(args) {
  const root = option(args, '--root')
  const source = option(args, '--source')
  // A bare trailing --out is a usage error, not a silent switch to the default.
  const out = args.includes('--out') ? option(args, '--out') : DEFAULT_OUT
  const reportPaths = []
  for (let at = 0; at < args.length; at += 1) {
    if (args[at] === '--root' || args[at] === '--source' || args[at] === '--out') at += 1
    else reportPaths.push(args[at])
  }
  if (!root || !source || !out || reportPaths.length === 0) {
    console.error(
      "usage: update-shard-timings.mjs --root <package dir in the reports> [--out <timings.json>] --source '<text>' <report.json>..."
    )
    process.exit(2)
  }
  try {
    const reports = reportPaths.map(path => JSON.parse(readFileSync(path, 'utf8')))
    const timings = timingsFromReports(reports, root, source)
    writeFileSync(out, `${JSON.stringify(timings, null, 2)}\n`)
    console.log(`shard timings: wrote ${Object.keys(timings.files).length} files to ${out}`)
  } catch (error) {
    console.error(`shard timings: ${error.message}`)
    process.exit(1)
  }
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
  main(process.argv.slice(2))
}
