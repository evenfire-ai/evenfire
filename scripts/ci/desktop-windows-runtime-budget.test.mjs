import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { authorizeAttempt } from './desktop-windows-runtime-budget.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const sha = 'a'.repeat(40)
const currentSuite = 900

function harness({ checks = [], headSha = sha, state = 'open' } = {}) {
  const calls = []
  const fetchJson = async path => {
    calls.push(path)
    if (path === '/pulls/1964') {
      return {
        state,
        head: { ref: 'feat/desktop-gfs-markdown-mermaid', sha: headSha },
        base: { ref: 'dev' },
      }
    }
    if (path.startsWith('/pulls/1964/commits?')) return [{ sha }]
    if (path.startsWith(`/commits/${sha}/check-runs?`)) return { check_runs: checks }
    if (path === '/actions/runs/123') return { check_suite_id: currentSuite }
    throw new Error(`unexpected API call ${path}`)
  }
  return { calls, fetchJson }
}

const pullRequestEvent = {
  action: 'synchronize',
  pull_request: { number: 1964, head: { sha } },
}

function request(overrides = {}) {
  const h = harness(overrides)
  return {
    h,
    run: () =>
      authorizeAttempt({
        eventName: 'pull_request',
        event: pullRequestEvent,
        actor: 'contributor',
        runAttempt: 1,
        runId: 123,
        fetchJson: h.fetchJson,
      }),
  }
}

test('authorizes one automatic attempt on the existing branch and current PR head', async () => {
  const { h, run } = request()
  assert.deepEqual(await run(), { attempt: 1, candidateSha: sha, prNumber: 1964 })
  assert.ok(h.calls.includes('/actions/runs/123'))
})

test('rejects an automatic attempt after any prior attempt-one check run', async () => {
  const { run } = request({
    checks: [
      {
        name: 'Desktop Windows runtime attempt 1',
        head_sha: sha,
        status: 'completed',
        check_suite: { id: 22 },
      },
    ],
  })
  await assert.rejects(run(), /attempt one was already consumed/)
})

test('rejects a rerun before querying GitHub', async () => {
  const { h } = request()
  await assert.rejects(
    authorizeAttempt({
      eventName: 'pull_request',
      event: pullRequestEvent,
      actor: 'contributor',
      runAttempt: 2,
      runId: 123,
      fetchJson: h.fetchJson,
    }),
    /workflow reruns are not permitted/
  )
  assert.deepEqual(h.calls, [])
})

test('attempt two requires the authorized actor, exact current SHA, and failed attempt one', async () => {
  const failedAttempt = {
    name: 'Desktop Windows runtime attempt 1',
    head_sha: sha,
    status: 'completed',
    conclusion: 'failure',
    check_suite: { id: 22 },
  }
  const h = harness({ checks: [failedAttempt] })
  const base = {
    eventName: 'workflow_dispatch',
    event: {},
    actor: 'josue-tech-94',
    runAttempt: 1,
    runId: 123,
    fetchJson: h.fetchJson,
    inputs: {
      attempt: '2',
      pr_number: '1964',
      candidate_sha: sha,
      reason: 'Owner authorized the one recovery attempt.',
    },
  }
  assert.deepEqual(await authorizeAttempt(base), {
    attempt: 2,
    candidateSha: sha,
    prNumber: 1964,
    reason: 'Owner authorized the one recovery attempt.',
  })
  await assert.rejects(authorizeAttempt({ ...base, actor: 'other' }), /requires authorization/)
  await assert.rejects(
    authorizeAttempt({ ...base, inputs: { ...base.inputs, candidate_sha: 'b'.repeat(40) } }),
    /not part of the authorized PR/
  )
  await assert.rejects(
    authorizeAttempt({
      ...base,
      inputs: { ...base.inputs, reason: 'retry' },
    }),
    /specific authorization reason/
  )
})

test('attempt two refuses a green or duplicate attempt-one result and any consumed second attempt', async () => {
  const dispatch = overrides => ({
    eventName: 'workflow_dispatch',
    event: {},
    actor: 'josue-tech-94',
    runAttempt: 1,
    runId: 123,
    fetchJson: harness(overrides).fetchJson,
    inputs: {
      attempt: '2',
      pr_number: '1964',
      candidate_sha: sha,
      reason: 'Owner authorized the one recovery attempt.',
    },
  })
  const check = {
    name: 'Desktop Windows runtime attempt 1',
    head_sha: sha,
    status: 'completed',
    conclusion: 'success',
    check_suite: { id: 22 },
  }
  await assert.rejects(authorizeAttempt(dispatch({ checks: [check] })), /did not fail/)
  await assert.rejects(
    authorizeAttempt(dispatch({ checks: [{ ...check }, { ...check }] })),
    /exactly one attempt-one result/
  )
  await assert.rejects(
    authorizeAttempt(
      dispatch({
        checks: [
          { ...check, conclusion: 'failure' },
          {
            name: 'Desktop Windows runtime attempt 2',
            head_sha: sha,
            status: 'completed',
            conclusion: 'failure',
            check_suite: { id: 33 },
          },
        ],
      })
    ),
    /attempt two was already consumed/
  )
})

test('rejects a non-current PR head and a different PR', async () => {
  const stale = harness({ headSha: 'b'.repeat(40) })
  await assert.rejects(
    authorizeAttempt({
      eventName: 'pull_request',
      event: pullRequestEvent,
      actor: 'contributor',
      runAttempt: 1,
      runId: 123,
      fetchJson: stale.fetchJson,
    }),
    /not the current PR head/
  )
  await assert.rejects(
    authorizeAttempt({
      eventName: 'workflow_dispatch',
      event: {},
      actor: 'josue-tech-94',
      runAttempt: 1,
      runId: 123,
      fetchJson: stale.fetchJson,
      inputs: { pr_number: '1965' },
    }),
    /only PR #1964/
  )
})

test('the workflow has one serialized Windows job and no automatic retry or matrix', () => {
  const workflow = readFileSync(
    path.join(root, '.github/workflows/desktop-windows-runtime.yml'),
    'utf8'
  )
  assert.match(workflow, /pull_request:\s*\n\s+types: \[synchronize\]/)
  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /cancel-in-progress: false/)
  assert.match(workflow, /needs: authorize-attempt/)
  assert.match(workflow, /github\.actor == 'josue-tech-94'/)
  assert.equal((workflow.match(/runs-on: windows-latest/g) ?? []).length, 1)
  assert.doesNotMatch(workflow, /^\s+matrix:/m)
  assert.doesNotMatch(workflow, /retry|rerun/i)
})
