#!/usr/bin/env node
// Regenerates testSupport/shard-timings.json from per-shard Vitest JSON reports.
// The timings file is what splits desktop-app's Vitest suite across CI shards.
//
// Usage:
//   node desktop-app/scripts/update-shard-timings.mjs --root <desktop-app dir> \
//     --source '<text>' <report.json>...
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Per-file seconds ((endTime - startTime) / 1000, 2 decimals) keyed by path
 * relative to root, keys sorted. Throws on malformed reports, files outside
 * root and files that appear twice.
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
  const reportPaths = []
  for (let at = 0; at < args.length; at += 1) {
    if (args[at] === '--root' || args[at] === '--source') at += 1
    else reportPaths.push(args[at])
  }
  if (!root || !source || reportPaths.length === 0) {
    console.error(
      "usage: update-shard-timings.mjs --root <desktop-app dir> --source '<text>' <report.json>..."
    )
    process.exit(2)
  }
  try {
    const reports = reportPaths.map(path => JSON.parse(readFileSync(path, 'utf8')))
    const timings = timingsFromReports(reports, root, source)
    writeFileSync(
      join(root, 'testSupport', 'shard-timings.json'),
      `${JSON.stringify(timings, null, 2)}\n`
    )
    console.log(`shard timings: wrote ${Object.keys(timings.files).length} files`)
  } catch (error) {
    console.error(`shard timings: ${error.message}`)
    process.exit(1)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
}
