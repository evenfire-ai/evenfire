/**
 * Core style-rules checker. Reads a list of files, applies rules from
 * `rules.mjs`, and returns / prints violations.
 *
 * Used by:
 *   - run-on-staged.mjs  (pre-commit, only staged files)
 *   - run-all.mjs        (manual / CI, full project tree)
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMerging, onlyNewFindings, repoRoot } from './comparison.mjs'
import { EXCEPTION_MARKER, EXCEPTION_RULE_ID, parseExceptions } from './exceptions.mjs'
import { loadTypescript, noTextDecision } from './no-text-decision.mjs'
import { rules, rulesForFile } from './rules.mjs'

const RULE_IDS = new Set(rules.map(rule => rule.id))
const SEVERITY_ORDER = ['error', 'warn', 'note']
const GITHUB_COMMANDS = { error: 'error', warn: 'warning', note: 'notice' }

/** Applies the given rules to one file and marks as `excepted` what its exceptions cover. */
function inspect(file, content, applicable) {
  const lines = content.split(/\r?\n/)
  const exceptions = parseExceptions(file, lines, RULE_IDS)
  // A reason may name what a rule looks for, so the rules do not get to read it.
  const linesToCheck = [...lines]
  for (const { line, problem } of exceptions) if (!problem) linesToCheck[line - 1] = ''
  const findings = []
  for (const rule of applicable) {
    for (const v of rule.check({ file, content, lines: linesToCheck })) {
      const exception = exceptions.find(
        ({ target, ruleId, problem }) => !problem && ruleId === rule.id && target === v.line
      )
      if (exception) exception.used = true
      findings.push({
        file,
        line: v.line,
        severity: v.severityOverride || rule.severity,
        ruleId: rule.id,
        message: v.message,
        key: v.key,
        excepted: exception !== undefined,
      })
    }
  }
  return { findings, exceptions }
}

function exceptionViolations(file, exceptions, skippedRuleIds) {
  return exceptions.flatMap(({ line, ruleId, problem, used }) => {
    const violation = { file, line, ruleId: EXCEPTION_RULE_ID }
    if (problem) return [{ ...violation, severity: 'error', message: problem }]
    if (used || skippedRuleIds.has(ruleId)) return []
    return [
      {
        ...violation,
        severity: 'warn',
        message: `exception that prevents nothing — ${ruleId} finds no problem on the next line, remove it`,
      },
    ]
  })
}

/**
 * The rules this run has to leave out. In CI, where `required` is set, there are none.
 */
export function rulesToSkip({ required }) {
  const { id } = noTextDecision
  if (!required && isMerging()) {
    // What the incoming branch brings also differs from HEAD, and would look like new.
    process.stderr.write(`style-rules: skipping ${id} during a merge, CI checks it\n`)
    return new Set([id])
  }
  if (loadTypescript()) return new Set()
  const missing = `${id} needs the root dependencies — run \`npm ci\` in the repository root`
  if (required) throw new Error(`style-rules: ${missing}`)
  process.stderr.write(`style-rules: skipping a rule: ${missing}\n`)
  return new Set([id])
}

/**
 * @param {string[]} files - paths relative to repo root
 * @param {object} comparison - see comparison.mjs; rules marked `onlyNew` report against it
 * @param {Set<string>} [skippedRuleIds]
 * @returns {{ errors: number, warnings: number, notes: number, violations: Array }}
 */
export function checkFiles(files, comparison, skippedRuleIds = new Set()) {
  const violations = []
  const candidates = []

  for (const file of files) {
    const applicable = rulesForFile(file)
    if (applicable.length === 0) continue
    const absolute = join(repoRoot, file)
    if (!existsSync(absolute)) continue

    let content
    try {
      content = readFileSync(absolute, 'utf8')
    } catch {
      continue
    }

    const changed = comparison.changed.has(file)
    const { findings, exceptions } = inspect(
      file,
      content,
      applicable.filter(
        rule =>
          !skippedRuleIds.has(rule.id) &&
          // An unchanged file adds nothing; its exceptions still have to be of use.
          (!rule.onlyNew || changed || content.includes(EXCEPTION_MARKER))
      )
    )
    for (const finding of findings) {
      if (finding.key !== undefined) {
        if (changed) candidates.push(finding)
      } else if (!finding.excepted) violations.push(finding)
    }
    violations.push(...exceptionViolations(file, exceptions, skippedRuleIds))
  }

  for (const rule of rules.filter(({ onlyNew }) => onlyNew)) {
    violations.push(
      ...onlyNewFindings(
        candidates.filter(({ ruleId }) => ruleId === rule.id),
        [...comparison.changed].filter(file => rule.applies(file)),
        comparison,
        (file, content) => inspect(file, content, [rule]).findings
      )
    )
  }

  const count = severity => violations.filter(v => v.severity === severity).length
  return { errors: count('error'), warnings: count('warn'), notes: count('note'), violations }
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

/**
 * File names and expressions come from the change under review. The runner takes a line
 * that starts with `::`, or `##[` anywhere, as a command.
 */
function printable(text) {
  return String(text)
    .replace(
      /[\u0000-\u001f\u007f-\u009f]/g,
      character => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`
    )
    .replaceAll('##[', '## [')
}

export function reportFailure(error) {
  process.stderr.write(`${printable(error.message)}\n`)
}

function escapeGithubData(value) {
  return String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

function escapeGithubProperty(value) {
  return escapeGithubData(value).replace(/:/g, '%3A').replace(/,/g, '%2C')
}

/**
 * Pretty-print a result and return the appropriate exit code.
 *
 * @param {ReturnType<typeof checkFiles>} result
 * @param {object} opts
 * @param {boolean} [opts.failOnWarn=false]  Make warnings fail the run. Notes never do.
 * @param {boolean} [opts.github=false]  Also annotate the pull request. GitHub shows only a
 *   few annotations per step, so the plain report is printed as well.
 */
export function reportAndExitCode(result, opts = {}) {
  const { errors, warnings, notes, violations } = result

  if (violations.length === 0) {
    return 0
  }

  // Sort: errors first, then by file/line.
  const sorted = [...violations].sort((a, b) => {
    if (a.severity !== b.severity) {
      return SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity)
    }
    if (a.file !== b.file) return a.file < b.file ? -1 : 1
    return a.line - b.line
  })

  for (const v of sorted) {
    process.stderr.write(
      `  [${v.severity.padEnd(5)}] ${printable(v.file)}:${v.line}  ${v.ruleId}\n`
    )
    process.stderr.write(`          ${printable(v.message)}\n`)
    if (opts.github) {
      process.stdout.write(
        `::${GITHUB_COMMANDS[v.severity]} file=${escapeGithubProperty(v.file)},line=${v.line},` +
          `title=${escapeGithubProperty(v.ruleId)}::${escapeGithubData(v.message)}\n`
      )
    }
  }

  process.stderr.write(
    `\nstyle-rules: ${plural(errors, 'error')}, ${plural(warnings, 'warning')}` +
      `${notes > 0 ? `, ${plural(notes, 'note')}` : ''}\n`
  )

  if (errors > 0) return 1
  if (opts.failOnWarn && warnings > 0) return 1
  return 0
}
