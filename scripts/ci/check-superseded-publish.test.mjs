import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CHECKED_REF,
  decide,
  isAncestor,
  listSuccessfulPushRuns,
  run,
} from './check-superseded-publish.mjs'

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

// dev's history for those commits, oldest first (git merge-base --is-ancestor
// in a full clone): each is an ancestor of every later one.
const HISTORY = [
  '660d9fca6b60650888f30106979a80324c65baae', // run 46460070769, success
  '3cc3d26aa34ece9b3f1fe1f72eb560cdd7fc8471', // run 46468868582, success
  'b9951db516a0da28855518013fd2c18a598c713e', // run 46479660529, success
  '500d88b0ff732b0200a498b41345c8efdad6b5cf', // run 46536038721, failure
]
const [SHA_660D, SHA_3CC3, SHA_B995, SHA_500D] = HISTORY

function recorder({ runs = RUNS, listError, ancestorError } = {}) {
  const calls = { listRuns: [], isAncestor: [] }
  return {
    calls,
    listRuns(branch) {
      calls.listRuns.push(branch)
      if (listError) throw listError
      return runs
    },
    isAncestor(ancestor, descendant) {
      calls.isAncestor.push([ancestor, descendant])
      if (ancestorError) throw ancestorError
      const a = HISTORY.indexOf(ancestor)
      const d = HISTORY.indexOf(descendant)
      assert.ok(a >= 0 && d >= 0, `unknown commit in ${ancestor} ${descendant}`)
      return a <= d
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
  // The failed run 46536038721 (500d88b) is skipped before any ancestry check.
  assert.deepEqual(deps.calls.isAncestor, [[SHA_3CC3, SHA_B995]])
})

test('a newer run that failed does not supersede', () => {
  // A re-run of run 46479660529 (b9951db). The only newer run, 46536038721 on
  // 500d88b, failed: it published nothing, so b9951db still publishes.
  const deps = recorder()
  const decision = decide({ ref: CHECKED_REF, sha: SHA_B995, ...deps })
  assert.equal(decision.verdict, 'publish')
  assert.equal(decision.level, 'info')
  assert.deepEqual(deps.calls.listRuns, ['dev'])
  // Its own commit and the failed run are skipped; the older green runs are checked.
  assert.deepEqual(deps.calls.isAncestor, [
    [SHA_B995, SHA_3CC3],
    [SHA_B995, SHA_660D],
  ])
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
  assert.deepEqual(deps.calls.isAncestor, [
    [SHA_500D, SHA_B995],
    [SHA_500D, SHA_3CC3],
    [SHA_500D, SHA_660D],
  ])

  // The first push run on a branch: nothing has succeeded yet.
  const empty = recorder({ runs: [] })
  assert.equal(decide({ ref: CHECKED_REF, sha: SHA_500D, ...empty }).verdict, 'publish')
  assert.deepEqual(empty.calls.listRuns, ['dev'])
})

test('an API error publishes with a warning', () => {
  const deps = recorder({ listError: new Error('gh api exited 1: HTTP 502: Server Error') })
  const decision = decide({ ref: CHECKED_REF, sha: SHA_3CC3, ...deps })
  assert.equal(decision.verdict, 'publish')
  assert.equal(decision.level, 'warning')
  assert.equal(
    decision.message,
    'The superseded-run check failed (gh api exited 1: HTTP 502: Server Error); ' +
      'publishing as before this check existed.'
  )
  assert.deepEqual(deps.calls.listRuns, ['dev'])
  assert.deepEqual(deps.calls.isAncestor, [])
})

test('a git error publishes with a warning, never reads as "not an ancestor"', () => {
  const deps = recorder({
    ancestorError: new Error('git merge-base exited 128: Not a valid commit'),
  })
  const decision = decide({ ref: CHECKED_REF, sha: SHA_3CC3, ...deps })
  assert.equal(decision.verdict, 'publish')
  assert.equal(decision.level, 'warning')
  assert.match(decision.message, /git merge-base exited 128: Not a valid commit/)
  assert.deepEqual(deps.calls.isAncestor, [[SHA_3CC3, SHA_B995]])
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

test('isAncestor maps git exit 0 and 1, and throws on any other exit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'superseded-publish-'))
  try {
    const git = (args, input) => {
      const result = spawnSync(
        'git',
        ['-C', dir, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
        {
          encoding: 'utf8',
          input,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'fixture',
            GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
            GIT_COMMITTER_NAME: 'fixture',
            GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
          },
        }
      )
      assert.equal(result.status, 0, result.stderr)
      return result.stdout.trim()
    }
    git(['init', '-q'])
    const tree = git(['mktree'], '')
    const first = git(['commit-tree', tree, '-m', 'first'])
    const second = git(['commit-tree', tree, '-p', first, '-m', 'second'])
    const inRepo = (command, args, options) => spawnSync(command, ['-C', dir, ...args], options)
    assert.equal(isAncestor(first, second, { run: inRepo }), true)
    assert.equal(isAncestor(second, first, { run: inRepo }), false)
    assert.throws(() => isAncestor('0'.repeat(40), second, { run: inRepo }), /exited 128/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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
    isAncestor: deps.isAncestor,
    stdout: out,
    stderr: err,
  })
  assert.equal(out.text, 'superseded\n')
  assert.match(
    err.text,
    /^::notice title=Superseded Build & Publish run::Push run 46479660529 already published b9951db, which contains 3cc3d26\. This run builds and publishes nothing: no :latest, no dev pins, no infra dispatch\./
  )

  // An API error: publish, with a warning whose % and line break are escaped.
  out = sink()
  err = sink()
  run({
    argv,
    listRuns: () => {
      throw new Error('rate limit 100% used')
    },
    isAncestor: deps.isAncestor,
    stdout: out,
    stderr: err,
  })
  assert.equal(out.text, 'publish\n')
  assert.equal(
    err.text,
    '::warning title=Superseded-run check failed::The superseded-run check failed (rate limit 100%25 used); publishing as before this check existed.\n'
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
