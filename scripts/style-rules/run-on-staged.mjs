#!/usr/bin/env node
/**
 * Pre-commit entry: run style-rules against staged files only.
 * Mirrors scripts/prettier/run-on-staged.mjs in shape and behavior.
 */
import process from 'node:process'
import { checkFiles, reportAndExitCode, reportFailure, rulesWithoutTypescript } from './check.mjs'
import { compareWithHead, gitPaths } from './comparison.mjs'
import { noTextDecision } from './no-text-decision.mjs'

function run() {
  const stagedFiles = gitPaths(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'])
  if (stagedFiles.length === 0) return 0

  // Loading typescript takes longer than every other rule together.
  const skippedRuleIds = stagedFiles.some(noTextDecision.applies)
    ? rulesWithoutTypescript({ required: false })
    : new Set()
  return reportAndExitCode(
    checkFiles(stagedFiles, compareWithHead({ staged: true }), skippedRuleIds)
  )
}

try {
  process.exitCode = run()
} catch (error) {
  reportFailure(error)
  process.exitCode = 1
}
