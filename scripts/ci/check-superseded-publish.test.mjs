import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CHECKED_REF,
  compareCommits,
  decide,
  listSuccessfulPushRuns,
  run,
} from './check-superseded-publish.mjs'
import './is-main-module.test.mjs'

const SCRIPT = fileURLToPath(new URL('./check-superseded-publish.mjs', import.meta.url))
// Copied from the REST API, trimmed to these fields: GET
// repos/evenfire-ai/evenfire/actions/workflows/build-publish.yml/runs with
// branch=dev, event=push, created=2026-11-30T12:00:00Z..2026-12-01T06:00:00Z,
// read 2026-12-05. It has no status filter, so it holds the failed run 493;
// the script asks for status=success and also skips anything else itself.
const FIXTURE_TEXT = readFileSync(
  fileURLToPath(new URL('./fixtures/build-publish-dev-push-runs.json', import.meta.url)),
  'utf8'
)
const RUNS = JSON.parse(FIXTURE_TEXT).workflow_runs

// dev's history for those commits, oldest first: each is an ancestor of every
// later one.
const [SHA_660D, SHA_3CC3, SHA_B995, SHA_500D] = [
  '660d9fca6b60650888f30106979a80324c65baae', // run 46460070769, success
  '3cc3d26aa34ece9b3f1fe1f72eb560cdd7fc8471', // run 46468868582, success
  'b9951db516a0da28855518013fd2c18a598c713e', // run 46479660529, success
  '500d88b0ff732b0200a498b41345c8efdad6b5cf', // run 46536038721, failure
]
// The head of the unmerged branch build/playwright-mcp-security-candidate,
// which forked from dev before these commits: diverged from each of them.
const SHA_9A46 = '9a461918d4ac0538a9891d872d6f27630c0e25e3'
// Copied from the API, read 2026-12-05: `gh api -X GET
// repos/evenfire-ai/evenfire/compare/<base>...<head> -f per_page=1 --jq .status`.
const COMPARE = {
  [`${SHA_3CC3}...${SHA_B995}`]: 'ahead',
  [`${SHA_B995}...${SHA_3CC3}`]: 'behind',
  [`${SHA_500D}...${SHA_B995}`]: 'behind',
  [`${SHA_9A46}...${SHA_B995}`]: 'diverged',
  [`${SHA_9A46}...${SHA_3CC3}`]: 'diverged',
  [`${SHA_9A46}...${SHA_660D}`]: 'diverged',
}

function recorder({ runs = RUNS, listError, compareError, compareAnswer } = {}) {
  const calls = { listRuns: [], compare: [] }
  return {
    calls,
    listRuns(branch) {
      calls.listRuns.push(branch)
      if (listError) throw listError
      return runs
    },
    compare(base, head) {
      calls.compare.push([base, head])
      if (compareError) throw compareError
      if (compareAnswer) return compareAnswer
      const status = COMPARE[`${base}...${head}`]
      assert.ok(status, `no recorded compare status for ${base}...${head}`)
      return status
    },
  }
}

function sink() {
  let text = ''
  return {
    write(chunk) {
      text += chunk
    },
    get text() {
      return text
    },
  }
}

test('a newer successful push run that contains this commit supersedes it', () => {
  // A re-run of run 46468868582 (3cc3d26) after run 46479660529 published b9951db.
  const deps = recorder()
  const decision = decide({ ref: CHECKED_REF, sha: SHA_3CC3, ...deps })
  assert.equal(decision.verdict, 'superseded')
  assert.equal(decision.level, 'notice')
  assert.equal(decision.by.id, 46479660529)
  assert.match(
    decision.message,
    /^Push run 46479660529 already published b9951db, which contains 3cc3d26\./
  )
  assert.deepEqual(deps.calls.listRuns, ['dev'])
  // The failed run 46536038721 (500d88b) is skipped before any compare call.
  assert.deepEqual(deps.calls.compare, [[SHA_3CC3, SHA_B995]])
})

test('a newer run that failed does not supersede', () => {
  // A re-run of run 46479660529 (b9951db). The only newer run, 46536038721 on
  // 500d88b, failed: it published nothing, so b9951db still publishes.
  const deps = recorder()
  const decision = decide({ ref: CHECKED_REF, sha: SHA_B995, ...deps })
  assert.equal(decision.verdict, 'publish')
  assert.equal(decision.level, 'info')
  assert.deepEqual(deps.calls.listRuns, ['dev'])
  // Its own commit and the failed run are skipped. The next green run,
  // 3cc3d26, is behind b9951db, so the older 660d9fc is never compared.
  assert.deepEqual(deps.calls.compare, [[SHA_B995, SHA_3CC3]])
})

test('no newer successful run: publish', () => {
  // A re-run of the failed tip run 46536038721 (500d88b): every green run is older.
  const deps = recorder()
  const decision = decide({ ref: CHECKED_REF, sha: SHA_500D, ...deps })
  assert.equal(decision.verdict, 'publish')
  assert.equal(decision.level, 'info')
  assert.equal(
    decision.message,
    'No newer successful push run on dev contains 500d88b; publishing.'
  )
  // The newest green run, b9951db, is behind 500d88b: one compare call.
  assert.deepEqual(deps.calls.compare, [[SHA_500D, SHA_B995]])

  // The first push run on a branch: nothing has succeeded yet.
  const empty = recorder({ runs: [] })
  assert.equal(decide({ ref: CHECKED_REF, sha: SHA_500D, ...empty }).verdict, 'publish')
  assert.deepEqual(empty.calls.listRuns, ['dev'])
  assert.deepEqual(empty.calls.compare, [])
})

// The run list asks the API for completed successful push runs on dev, and
// decide() skips any other row itself. Each row below is run 46479660529
// (b9951db, a green push run on dev that contains 3cc3d26) with one field
// changed, so only one of decide()'s checks can skip it. Unchanged, the row
// supersedes 3cc3d26 (the control in each test).
const NEWER_GREEN_RUN = RUNS.find(r => r.id === 46479660529)

function expectSkipped(change) {
  const control = recorder({ runs: [NEWER_GREEN_RUN] })
  assert.equal(decide({ ref: CHECKED_REF, sha: SHA_3CC3, ...control }).verdict, 'superseded')
  assert.deepEqual(control.calls.compare, [[SHA_3CC3, SHA_B995]])

  const deps = recorder({ runs: [{ ...NEWER_GREEN_RUN, ...change }] })
  const decision = decide({ ref: CHECKED_REF, sha: SHA_3CC3, ...deps })
  assert.equal(decision.verdict, 'publish')
  assert.equal(decision.level, 'info')
  assert.equal(
    decision.message,
    'No newer successful push run on dev contains 3cc3d26; publishing.'
  )
  assert.deepEqual(deps.calls.listRuns, ['dev'])
  // Skipped before any compare call.
  assert.deepEqual(deps.calls.compare, [])
}

test('a newer run that has not completed does not supersede', () => {
  // A run in progress has not finished publishing its commit and may still
  // fail. Only status changes, so the status check alone must skip it.
  expectSkipped({ status: 'in_progress' })
})

test('a newer manual run does not supersede', () => {
  expectSkipped({ event: 'workflow_dispatch' })
})

test('a newer run on another branch does not supersede', () => {
  expectSkipped({ head_branch: 'main' })
})

test('a diverged run is not newer: the next run is compared', () => {
  // Only after a force push could a dev run's commit diverge from a green run.
  const deps = recorder()
  const decision = decide({ ref: CHECKED_REF, sha: SHA_9A46, ...deps })
  assert.equal(decision.verdict, 'publish')
  assert.equal(decision.level, 'info')
  assert.deepEqual(deps.calls.compare, [
    [SHA_9A46, SHA_B995],
    [SHA_9A46, SHA_3CC3],
    [SHA_9A46, SHA_660D],
  ])
})

test('an API error publishes with a warning', () => {
  const deps = recorder({ listError: new Error('gh api exited 1: HTTP 502: Server Error') })
  const decision = decide({ ref: CHECKED_REF, sha: SHA_3CC3, ...deps })
  assert.equal(decision.verdict, 'publish')
  assert.equal(decision.level, 'warning')
  assert.equal(
    decision.message,
    'The superseded-run check failed (gh api exited 1: HTTP 502: Server Error); ' +
      'going on as if this run were not superseded.'
  )
  assert.deepEqual(deps.calls.listRuns, ['dev'])
  assert.deepEqual(deps.calls.compare, [])
})

test('a compare error publishes with a warning, never reads as "not newer"', () => {
  const deps = recorder({
    compareError: new Error('gh api compare exited 1: gh: Not Found (HTTP 404)'),
  })
  const decision = decide({ ref: CHECKED_REF, sha: SHA_3CC3, ...deps })
  assert.equal(decision.verdict, 'publish')
  assert.equal(decision.level, 'warning')
  assert.match(decision.message, /gh api compare exited 1: gh: Not Found \(HTTP 404\)/)
  assert.deepEqual(deps.calls.compare, [[SHA_3CC3, SHA_B995]])
})

test('a short or missing commit publishes with a warning', () => {
  for (const sha of ['3cc3d26', '', undefined]) {
    const deps = recorder()
    const decision = decide({ ref: CHECKED_REF, sha, ...deps })
    assert.equal(decision.verdict, 'publish')
    assert.equal(decision.level, 'warning')
    assert.match(decision.message, /not a full SHA/)
  }
})

test('only dev is checked: main hotfix and build_all runs publish as before', () => {
  // After a main-to-dev back-merge, main's tip is an ancestor of dev's newest
  // green run. Checked against dev, every hotfix on main would stop.
  for (const ref of ['refs/heads/main', 'refs/heads/feat/x', 'refs/tags/v1.0.0']) {
    const deps = recorder()
    const decision = decide({ ref, sha: SHA_3CC3, ...deps })
    assert.equal(decision.verdict, 'publish')
    assert.equal(decision.level, 'info')
    assert.equal(
      decision.message,
      `The superseded-run check covers refs/heads/dev only; ${ref} publishes as before.`
    )
    assert.deepEqual(deps.calls.listRuns, [])
  }
})

test('listSuccessfulPushRuns asks the API for successful push runs on the branch', () => {
  const seen = []
  const runs = listSuccessfulPushRuns({
    repo: 'evenfire-ai/evenfire',
    branch: 'dev',
    run(command, args) {
      seen.push([command, ...args])
      return { status: 0, stdout: FIXTURE_TEXT, stderr: '' }
    },
  })
  assert.deepEqual(seen, [
    [
      'gh',
      'api',
      '-X',
      'GET',
      'repos/evenfire-ai/evenfire/actions/workflows/build-publish.yml/runs',
      '-f',
      'branch=dev',
      '-f',
      'event=push',
      '-f',
      'status=success',
      '-f',
      'per_page=20',
    ],
  ])
  assert.deepEqual(
    runs.map(r => r.id),
    [46536038721, 46479660529, 46468868582, 46460070769]
  )
})

test('listSuccessfulPushRuns throws on a failed call or an unexpected body', () => {
  const failing = () => ({ status: 1, stdout: '', stderr: 'gh: Server Error (HTTP 502)\nmore' })
  assert.throws(
    () => listSuccessfulPushRuns({ repo: 'o/r', branch: 'dev', run: failing }),
    /^Error: gh api exited 1: gh: Server Error \(HTTP 502\)$/
  )
  const odd = () => ({ status: 0, stdout: '{"message":"Not Found"}', stderr: '' })
  assert.throws(
    () => listSuccessfulPushRuns({ repo: 'o/r', branch: 'dev', run: odd }),
    /no workflow_runs array/
  )
  const missing = () => ({ error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) })
  assert.throws(
    () => listSuccessfulPushRuns({ repo: 'o/r', branch: 'dev', run: missing }),
    /ENOENT/
  )
})

test('compareCommits asks the compare API for the status only', () => {
  const seen = []
  const status = compareCommits({
    repo: 'evenfire-ai/evenfire',
    base: SHA_3CC3,
    head: SHA_B995,
    run(command, args) {
      seen.push([command, ...args])
      return { status: 0, stdout: 'ahead\n', stderr: '' }
    },
  })
  assert.equal(status, 'ahead')
  assert.deepEqual(seen, [
    [
      'gh',
      'api',
      '-X',
      'GET',
      `repos/evenfire-ai/evenfire/compare/${SHA_3CC3}...${SHA_B995}`,
      '-f',
      'per_page=1',
      '--jq',
      '.status',
    ],
  ])
  for (const answer of ['behind', 'identical', 'diverged']) {
    const got = compareCommits({
      repo: 'o/r',
      base: SHA_3CC3,
      head: SHA_B995,
      run: () => ({ status: 0, stdout: `${answer}\n`, stderr: '' }),
    })
    assert.equal(got, answer)
  }
})

test('compareCommits throws on a failed call or an unknown status', () => {
  const args = { repo: 'o/r', base: '0'.repeat(40), head: SHA_B995 }
  // A commit the repository does not have is a 404, not "not newer".
  const notFound = () => ({ status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)\nmore' })
  assert.throws(
    () => compareCommits({ ...args, run: notFound }),
    /^Error: gh api compare exited 1: gh: Not Found \(HTTP 404\)$/
  )
  for (const stdout of ['', 'null\n', 'Ahead\n']) {
    assert.throws(
      () => compareCommits({ ...args, run: () => ({ status: 0, stdout, stderr: '' }) }),
      /the compare API answered/
    )
  }
  const missing = () => ({ error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) })
  assert.throws(() => compareCommits({ ...args, run: missing }), /ENOENT/)
})

test('run prints the verdict on stdout and the reason on stderr', () => {
  const argv = ['--repo', 'evenfire-ai/evenfire', '--ref', CHECKED_REF, '--sha', SHA_3CC3]
  const deps = recorder()
  let out = sink()
  let err = sink()
  run({
    argv,
    listRuns: (repo, branch) => {
      assert.equal(repo, 'evenfire-ai/evenfire')
      return deps.listRuns(branch)
    },
    compare: (repo, base, head) => {
      assert.equal(repo, 'evenfire-ai/evenfire')
      return deps.compare(base, head)
    },
    stdout: out,
    stderr: err,
  })
  assert.equal(out.text, 'superseded\n')
  assert.match(
    err.text,
    /^::notice title=Superseded Build & Publish run::Push run 46479660529 already published b9951db, which contains 3cc3d26\. This run does not move :latest or the dev pins and does not dispatch the infra deploy\./
  )

  // An API error: publish, with a warning whose % and line break are escaped.
  out = sink()
  err = sink()
  run({
    argv,
    listRuns: () => {
      throw new Error('rate limit 100% used')
    },
    compare: deps.compare,
    stdout: out,
    stderr: err,
  })
  assert.equal(out.text, 'publish\n')
  assert.equal(
    err.text,
    '::warning title=Superseded-run check failed::The superseded-run check failed (rate limit 100%25 used); going on as if this run were not superseded.\n'
  )

  // A broken invocation also fails open.
  out = sink()
  err = sink()
  run({ argv: ['--repo', 'evenfire-ai/evenfire', '--ref', CHECKED_REF], stdout: out, stderr: err })
  assert.equal(out.text, 'publish\n')
  assert.match(err.text, /^::warning title=Superseded-run check failed::.*--sha is required/)
})

test('the script run directly prints one verdict and exits 0', () => {
  // main is not checked, so this makes no API call.
  const result = spawnSync(
    process.execPath,
    [SCRIPT, '--repo', 'evenfire-ai/evenfire', '--ref', 'refs/heads/main', '--sha', SHA_3CC3],
    { encoding: 'utf8' }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'publish\n')
  assert.equal(
    result.stderr,
    'The superseded-run check covers refs/heads/dev only; refs/heads/main publishes as before.\n'
  )
})
