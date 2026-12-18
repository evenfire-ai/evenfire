#!/usr/bin/env node
// Decides whether a Build & Publish run on dev may publish, or is superseded.
//
// A run is superseded when a push run of build-publish.yml on the same branch
// already succeeded on a newer commit that contains this run's commit. That
// newer run already built every image changed up to its commit, so publishing
// this run's commit would move :latest and the dev pins back to older builds.
// It happens when an older or replaced run is re-run, or when two waiting runs
// start out of order.
//
// build-publish.yml runs this in detect, merge and notify-infra. "Re-run failed
// jobs" and a single-job re-run do not run detect again unless detect itself
// failed or is the job re-run (they reuse its first outputs), but merge and notify-infra run in every re-run. Those jobs have no
// git history, so the check reads ancestry from the compare API, not git.
//
// Only refs/heads/dev is checked. main never builds on push, and its hotfix and
// build_all runs must not stop because main's tip is an ancestor of dev's
// newest green run after a main-to-dev back-merge.
//
// Usage: check-superseded-publish.mjs --repo <owner/name> --ref <ref> --sha <sha>
//
// Prints one word on stdout, `superseded` or `publish`, and its reason on
// stderr as a GitHub workflow command. It fails open: if it cannot decide (an
// API error or an unexpected answer), it prints a ::warning:: and `publish`,
// which is what the run did before this check existed. It exits 0 in every
// case.
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

export const CHECKED_REF = 'refs/heads/dev'
export const WORKFLOW_FILE = 'build-publish.yml'
// dev cannot be force-pushed, so its history is one line and the newest green
// push runs are first in the list (the API orders runs by creation, and a
// re-run keeps its place). 20 is far more than a re-run can fall behind.
export const RUNS_TO_CHECK = 20
const SHA_RE = /^[0-9a-f]{40}$/
// The `status` of GET repos/{repo}/compare/{base}...{head}.
const COMPARE_STATUSES = new Set(['ahead', 'behind', 'identical', 'diverged'])

function firstLine(text) {
  return (
    String(text ?? '')
      .trim()
      .split('\n')[0] || '(no output)'
  )
}

// Successful push runs of build-publish.yml on `branch`, newest first, as the
// REST API returns them (`workflow_runs`).
export function listSuccessfulPushRuns({ repo, branch, run = spawnSync }) {
  const result = run(
    'gh',
    [
      'api',
      '-X',
      'GET',
      `repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs`,
      '-f',
      `branch=${branch}`,
      '-f',
      'event=push',
      '-f',
      'status=success',
      '-f',
      `per_page=${RUNS_TO_CHECK}`,
    ],
    { encoding: 'utf8' }
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`gh api exited ${result.status}: ${firstLine(result.stderr)}`)
  }
  const body = JSON.parse(result.stdout)
  if (!Array.isArray(body?.workflow_runs)) {
    throw new Error('the workflow runs response has no workflow_runs array')
  }
  return body.workflow_runs
}

// How `head` relates to `base`, from the compare API: `ahead` (base is an
// ancestor of head), `behind` (head is an ancestor of base), `identical` or
// `diverged`. A failed call or any other answer (an unknown commit is a 404)
// is an error, never a "not newer". per_page=1 keeps the commit list short;
// only the status is read.
export function compareCommits({ repo, base, head, run = spawnSync }) {
  const result = run(
    'gh',
    [
      'api',
      '-X',
      'GET',
      `repos/${repo}/compare/${base}...${head}`,
      '-f',
      'per_page=1',
      '--jq',
      '.status',
    ],
    { encoding: 'utf8' }
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`gh api compare exited ${result.status}: ${firstLine(result.stderr)}`)
  }
  const status = String(result.stdout ?? '').trim()
  if (!COMPARE_STATUSES.has(status)) {
    throw new Error(`the compare API answered ${JSON.stringify(status)} for ${base}...${head}`)
  }
  return status
}

// Returns { verdict: 'superseded' | 'publish', level: 'notice' | 'warning' | 'info', message, by? }.
// `compare(base, head)` answers with a compare API status.
export function decide({ ref, sha, listRuns, compare }) {
  if (ref !== CHECKED_REF) {
    return {
      verdict: 'publish',
      level: 'info',
      message: `The superseded-run check covers ${CHECKED_REF} only; ${ref} publishes as before.`,
    }
  }
  const branch = CHECKED_REF.slice('refs/heads/'.length)
  try {
    if (!SHA_RE.test(String(sha))) {
      throw new Error(`this run's commit is not a full SHA: ${JSON.stringify(sha)}`)
    }
    const runs = listRuns(branch)
    if (!Array.isArray(runs)) throw new Error('the run list is not an array')
    for (const candidate of runs) {
      if (
        candidate?.event !== 'push' ||
        candidate.head_branch !== branch ||
        candidate.status !== 'completed' ||
        candidate.conclusion !== 'success'
      ) {
        continue
      }
      // The same commit is not newer: a re-run of the newest green run
      // rebuilds against the publish before it, as before this check.
      if (candidate.head_sha === sha) continue
      if (!SHA_RE.test(String(candidate.head_sha))) {
        throw new Error(`run ${candidate.id} has no full head SHA`)
      }
      const status = compare(sha, candidate.head_sha)
      if (status === 'ahead') {
        return {
          verdict: 'superseded',
          level: 'notice',
          by: candidate,
          message:
            `Push run ${candidate.id} already published ${candidate.head_sha.slice(0, 7)}, ` +
            `which contains ${sha.slice(0, 7)}. This run does not move :latest or the dev ` +
            'pins and does not dispatch the infra deploy. To publish again, push to dev ' +
            'or run Build & Publish on dev with build_all.',
        }
      }
      // This commit already contains this green run's commit, and every older
      // green run is older still on dev's one-line history, so none of them
      // can contain this commit. Stopping here keeps a normal run to one
      // compare call per check; merge runs the check once per built image.
      if (status === 'behind') break
      // `diverged` (or `identical`): not newer, so look at the next run.
    }
    return {
      verdict: 'publish',
      level: 'info',
      message: `No newer successful push run on ${branch} contains ${sha.slice(0, 7)}; publishing.`,
    }
  } catch (error) {
    return {
      verdict: 'publish',
      level: 'warning',
      message:
        `The superseded-run check failed (${firstLine(error?.message ?? error)}); ` +
        'going on as if this run were not superseded.',
    }
  }
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]
    if (!['--repo', '--ref', '--sha'].includes(flag) || i + 1 >= argv.length) {
      throw new Error(
        `usage: check-superseded-publish.mjs --repo <owner/name> --ref <ref> --sha <sha>`
      )
    }
    args[flag.slice(2)] = argv[i + 1]
  }
  for (const key of ['repo', 'ref', 'sha']) {
    if (!args[key]) throw new Error(`--${key} is required`)
  }
  return args
}

// A workflow command's message must escape these, or a % or a line break in an
// error text would be read as an escape or end the command.
function commandData(message) {
  return message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

// Workflow commands go to stderr: stdout carries only the verdict, which the
// workflow step reads with $(...).
const ANNOTATION = {
  notice: message => `::notice title=Superseded Build & Publish run::${commandData(message)}`,
  warning: message => `::warning title=Superseded-run check failed::${commandData(message)}`,
  info: message => message,
}

export function run({
  argv,
  listRuns = (repo, branch) => listSuccessfulPushRuns({ repo, branch }),
  compare = (repo, base, head) => compareCommits({ repo, base, head }),
  stdout = process.stdout,
  stderr = process.stderr,
}) {
  let decision
  try {
    const { repo, ref, sha } = parseArgs(argv)
    decision = decide({
      ref,
      sha,
      listRuns: branch => listRuns(repo, branch),
      compare: (base, head) => compare(repo, base, head),
    })
  } catch (error) {
    decision = {
      verdict: 'publish',
      level: 'warning',
      message: `The superseded-run check failed (${firstLine(error?.message ?? error)}); going on as if this run were not superseded.`,
    }
  }
  stderr.write(`${ANNOTATION[decision.level](decision.message)}\n`)
  stdout.write(`${decision.verdict}\n`)
  return decision
}

// Node resolves symlinks in import.meta.url but not in argv[1]. Comparing with
// the real path of argv[1] keeps a symlinked invocation from doing nothing.
function invokedAsMain() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

if (invokedAsMain()) {
  run({ argv: process.argv.slice(2) })
}
