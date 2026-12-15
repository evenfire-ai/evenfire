const CHECK_NAME = 'Desktop Windows runtime attempt'
const AUTHORIZED_ACTOR = 'josue-tech-94'
const AUTHORIZED_PR = 1964
const AUTHORIZED_BRANCH = 'feat/desktop-gfs-markdown-mermaid'

function fail(message) {
  throw new Error(`WINDOWS_RUNTIME_BUDGET_REJECTED: ${message}`)
}

function checkRunsNamed(checks, suffix) {
  return checks.filter(check => check.name === `${CHECK_NAME} ${suffix}`)
}

async function listAll(fetchJson, path, select) {
  const rows = []
  for (let page = 1; ; page += 1) {
    const response = await fetchJson(
      `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`
    )
    const batch = select(response)
    if (!Array.isArray(batch)) fail(`the GitHub API returned malformed data for ${path}`)
    rows.push(...batch)
    if (batch.length < 100) return rows
  }
}

export async function authorizeAttempt({
  eventName,
  event,
  actor,
  runAttempt,
  runId,
  fetchJson,
  inputs = {},
}) {
  if (runAttempt !== 1) fail('workflow reruns are not permitted')

  const automatic = eventName === 'pull_request'
  if (!automatic && eventName !== 'workflow_dispatch') fail(`unsupported event ${eventName}`)

  const prNumber = automatic ? event.pull_request?.number : Number(inputs.pr_number)
  if (prNumber !== AUTHORIZED_PR) fail(`only PR #${AUTHORIZED_PR} is authorized`)
  if (!Number.isSafeInteger(runId) || runId < 1) fail('a valid workflow run id is required')
  const pullRequest = await fetchJson(`/pulls/${prNumber}`)
  if (pullRequest.state !== 'open') fail('the authorized PR is no longer open')
  if (pullRequest.head?.ref !== AUTHORIZED_BRANCH || pullRequest.base?.ref !== 'dev')
    fail('the authorized branch must target dev')

  const commits = await listAll(fetchJson, `/pulls/${prNumber}/commits`, response => response)
  const commitShas = commits.map(commit => commit.sha)
  const candidateSha = automatic ? event.pull_request?.head?.sha : inputs.candidate_sha
  if (typeof candidateSha !== 'string' || !/^[0-9a-f]{40}$/i.test(candidateSha))
    fail('a full candidate commit SHA is required')
  if (!commitShas.includes(candidateSha)) fail('candidate SHA is not part of the authorized PR')
  if (pullRequest.head.sha !== candidateSha) fail('candidate SHA is not the current PR head')
  const currentRun = await fetchJson(`/actions/runs/${runId}`)
  if (!Number.isSafeInteger(currentRun.check_suite_id))
    fail('the current workflow run has no check-suite identity')

  const checksByCommit = await Promise.all(
    commitShas.map(async sha => [
      sha,
      await listAll(fetchJson, `/commits/${sha}/check-runs`, response => response.check_runs),
    ])
  )
  const allChecks = checksByCommit.flatMap(([sha, checks]) =>
    checks.map(check => ({ ...check, head_sha: sha }))
  )

  if (automatic) {
    if (event.action !== 'synchronize')
      fail('automatic attempt one requires a PR synchronize event')
    const prior = checkRunsNamed(allChecks, '1').filter(
      check => check.check_suite?.id !== currentRun.check_suite_id
    )
    if (prior.length > 0) fail(`attempt one was already consumed by ${prior[0].head_sha}`)
    if (
      checkRunsNamed(allChecks, '2').some(
        check => check.check_suite?.id !== currentRun.check_suite_id
      )
    )
      fail('the authorized Windows attempt budget was already consumed')
    return { attempt: 1, candidateSha, prNumber }
  }

  if (actor !== AUTHORIZED_ACTOR) fail('attempt two requires authorization from josue-tech-94')
  if (String(inputs.attempt) !== '2') fail('manual runs may request attempt 2 only')
  if (typeof inputs.reason !== 'string' || inputs.reason.trim().length < 12)
    fail('attempt two requires a specific authorization reason')
  const attemptOne = checkRunsNamed(allChecks, '1').filter(
    check => check.head_sha === candidateSha && check.check_suite?.id !== currentRun.check_suite_id
  )
  if (attemptOne.length !== 1) fail('exactly one attempt-one result must exist for this SHA')
  const first = attemptOne[0]
  if (
    first.status !== 'completed' ||
    !['failure', 'cancelled', 'timed_out'].includes(first.conclusion)
  )
    fail('attempt one did not fail or end inconclusively')
  if (
    checkRunsNamed(allChecks, '2').some(
      check => check.check_suite?.id !== currentRun.check_suite_id
    )
  )
    fail('attempt two was already consumed')
  return { attempt: 2, candidateSha, prNumber, reason: inputs.reason.trim() }
}

async function githubJson(path) {
  const token = process.env.GITHUB_TOKEN
  const repository = process.env.GITHUB_REPOSITORY
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com'
  if (!token || !repository) fail('GitHub API credentials are unavailable')
  const response = await fetch(`${apiUrl}/repos/${repository}${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })
  if (!response.ok) fail(`GitHub API returned ${response.status} for ${path}`)
  return response.json()
}

if (process.env.GITHUB_EVENT_PATH) {
  const event = JSON.parse(
    await (await import('node:fs/promises')).readFile(process.env.GITHUB_EVENT_PATH, 'utf8')
  )
  const result = await authorizeAttempt({
    eventName: process.env.GITHUB_EVENT_NAME,
    event,
    actor: process.env.GITHUB_ACTOR,
    runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    runId: Number(process.env.GITHUB_RUN_ID),
    fetchJson: githubJson,
    inputs: event.inputs ?? {},
  })
  console.log(`WINDOWS_RUNTIME_ATTEMPT_AUTHORIZED ${JSON.stringify(result)}`)
}
