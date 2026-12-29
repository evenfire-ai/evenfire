#!/usr/bin/env node
/**
 * Manual / CI entry: run style-rules across the full repo tree (all files
 * the rules in rules.mjs claim to cover via `applies()`).
 *
 *   --base <ref>      What the rules that only report new problems compare with. Without
 *                     it they compare with HEAD, so they only see uncommitted changes.
 *                     With it, a missing base or `typescript` fails the run.
 *   --format github   Annotate the pull request.
 *   --strict          Make warnings fail the run.
 */
import process from 'node:process'
import { parseArgs } from 'node:util'
import { checkFiles, reportAndExitCode, reportFailure, rulesWithoutTypescript } from './check.mjs'
import { compareWithHead, compareWithRef, gitPaths } from './comparison.mjs'

function run() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      format: { type: 'string', default: 'text' },
      strict: { type: 'boolean', default: false },
    },
  })
  if (!['text', 'github'].includes(values.format)) {
    throw new Error(`style-rules: unknown format "${values.format}"`)
  }

  const explicitBase = values.base !== undefined
  const comparison = explicitBase ? compareWithRef(values.base) : compareWithHead()
  if (!comparison) {
    throw new Error(
      `style-rules: base "${values.base}" not found — a shallow clone has to include it`
    )
  }

  const result = checkFiles(
    gitPaths(['ls-files', '-z']),
    comparison,
    rulesWithoutTypescript({ required: explicitBase })
  )
  return reportAndExitCode(result, {
    failOnWarn: values.strict,
    github: values.format === 'github',
  })
}

try {
  process.exitCode = run()
} catch (error) {
  reportFailure(error)
  process.exitCode = 1
}
