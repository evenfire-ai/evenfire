'use strict'
// Verdict of one Slack bot identity lane run, from the replay results printed
// by `server.cjs replay`, channel-reader's pod log and the fake provider's pod
// log, counting only the lines whose provider event id belongs to this run.
//
//   node evaluate.cjs count <results.json> <channel-reader.log>
//     prints the number of `Provider Event:` lines for this run's ids.
//   node evaluate.cjs pending <results.json> <channel-reader.log> <fake.log>
//     prints the number of context-read scenarios whose terminal signal has
//     not reached the logs yet (a `lane_runtime_message` witness line per
//     expected forward, or the failure reply in the scenario's channel), and
//     names them on stderr.
//   node evaluate.cjs verdict <results.json> <channel-reader.log> <fake.log>
//     checks, per scenario, the reader's answer to each delivery, the
//     `Provider Event:` count (expectProviderEvents), the count of
//     `Duplicate provider message ignored: accepted:` lines
//     (expectAcceptDuplicates) and that no other duplicate line (provider:)
//     names a run id. For a scenario with context-read expectations it also
//     checks the forwards channel-reader sent mcp-host (expectForwards: one per
//     hand-off delivery, each to the CommunicationChannel of the app that
//     received it, each answered 2xx with `success: true`; expectContext, from
//     the `[lane-witness]` lines of slack-api-redirect.mjs), that no Slack
//     mention token is left in the texts it forwarded, the names it forwarded,
//     what it says each mention is, where it says the message was sent
//     (`conversation`, null when it says nothing), the accounts (`lookups`) and
//     the channels whose name it asked for (expectNames), the Slack reads
//     and account checks the fake served (expectSlackCalls), the failure
//     reply as the only post in the scenario's channel (expectReadFailure) and
//     whether it asks for the message again (expectReplyAsk), and
//     that no context_read_failed reply was sent in the channel of a scenario
//     that must forward. Every
//     channel-reader users.info lookup (POST) must be an expected account check
//     or ask for a name some scenario lists in `lookups`. The fake cannot tell
//     the two apart, so asking for the name of an account that was also checked
//     is not seen here. A name is asked for once and kept, so a listed account
//     may have been asked for by an earlier scenario. Prints one line per check
//     and exits 0 (every scenario green), 1 (a scenario or a run-wide check is
//     red) or 2 (the harness itself failed).
//   node evaluate.cjs admission <message.json> <channel-reader.log>
//     prints what channel-reader did with one message of `server.cjs admission`:
//     admitted, refused, read-failed (the sender was let in, but the context
//     read failed and nothing was forwarded) or none (no line yet). Only the
//     lines between the message's `Provider Event:` line and the next one count,
//     because the admitted and refused lines carry no event id.
//   node evaluate.cjs notices <Slack user id> <fake-slack-provider.log>
//     prints the number of notices the fake provider accepted for that user.

const fs = require('node:fs')
const { APPS } = require('./lane-objects.cjs')
const APP_CHANNEL = new Map(APPS.map(({ key, channel }) => [key, channel]))

const PROVIDER_EVENT_RE = /Provider Event: (\S+)\s*$/
const DUPLICATE_RE = /Duplicate provider message ignored: (\S+)\s*$/
const WITNESS_RE = /\[lane-witness\] (\{.*\})\s*$/
const READ_FAILED_PREFIX = 'context_read_failed:'

function runEventIds(results) {
  return new Set(results.deliveries.map(delivery => delivery.providerEventId))
}

function parseLog(logText, ids) {
  const providerEvents = new Map()
  const duplicates = new Map()
  for (const line of logText.split('\n')) {
    const event = PROVIDER_EVENT_RE.exec(line)
    if (event && ids.has(event[1])) {
      providerEvents.set(event[1], (providerEvents.get(event[1]) || 0) + 1)
      continue
    }
    const duplicate = DUPLICATE_RE.exec(line)
    if (duplicate) {
      // The key is provider:<id> or provider:<namespace>/<name>:<id> (a message
      // channel-reader already handled), or accepted:<namespace>/<name>:<id>
      // (a hand-off of a message channel-reader already accepted). Counted per
      // key prefix (provider, accepted), then per run id.
      const key = duplicate[1]
      const id = [...ids].find(candidate => key.endsWith(`:${candidate}`))
      if (id) {
        const prefix = key.slice(0, key.indexOf(':'))
        if (!duplicates.has(prefix)) duplicates.set(prefix, new Map())
        const byId = duplicates.get(prefix)
        byId.set(id, (byId.get(id) || 0) + 1)
      }
    }
  }
  return { providerEvents, duplicates }
}

function countProviderEvents(results, logText) {
  const { providerEvents } = parseLog(logText, runEventIds(results))
  let total = 0
  for (const count of providerEvents.values()) total += count
  return total
}

// The `[lane-witness]` lines of channel-reader's log: lane_context_senders
// (every one; they carry no event id) and lane_runtime_message for this run's
// ids. A witness line that does not parse throws: a harness failure.
function parseWitness(logText, ids) {
  const contextSenders = []
  const forwards = new Map()
  for (const line of logText.split('\n')) {
    const match = WITNESS_RE.exec(line)
    if (!match) continue
    const record = JSON.parse(match[1])
    if (record.event === 'lane_context_senders') contextSenders.push(record)
    if (record.event === 'lane_runtime_message' && ids.has(record.providerEventId)) {
      if (!forwards.has(record.providerEventId)) forwards.set(record.providerEventId, [])
      forwards.get(record.providerEventId).push(record)
    }
  }
  return { contextSenders, forwards }
}

// The fake provider's JSON log lines (server.cjs serve). The pod serves one
// run only: the lane creates and deletes it.
function parseFakeLog(fakeLogText) {
  return fakeLogText
    .split('\n')
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line))
}

function hasContextExpectations(scenario) {
  return scenario.expectForwards !== undefined
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function scenarioForwards(results, scenario, forwards) {
  const ids = new Set(
    results.deliveries
      .filter(delivery => delivery.scenario === scenario.name)
      .map(delivery => delivery.providerEventId)
  )
  return [...ids].flatMap(id => forwards.get(id) || [])
}

function failureReplies(fakeRecords, channel) {
  return fakeRecords.filter(
    record =>
      record.event === 'chat.postMessage' &&
      record.channel === channel &&
      typeof record.replyClass === 'string' &&
      record.replyClass.startsWith(READ_FAILED_PREFIX)
  )
}

// The `<CommunicationChannel name>:<provider event id>` of each forward a
// scenario expects: one per hand-off delivery, deduplicated.
function expectedForwardKeys(results, scenario) {
  const keys = new Set()
  for (const delivery of results.deliveries) {
    if (delivery.scenario !== scenario.name || delivery.expect !== 'handoff') continue
    const channel = APP_CHANNEL.get(delivery.app)
    if (!channel) throw new Error(`delivery for unknown app ${delivery.app}`)
    keys.add(`${channel}:${delivery.providerEventId}`)
  }
  return [...keys].sort()
}

// The context-read scenarios whose terminal signal is not in the logs yet.
function pendingScenarios(results, logText, fakeLogText) {
  const { forwards } = parseWitness(logText, runEventIds(results))
  const fakeRecords = parseFakeLog(fakeLogText)
  return results.scenarios
    .filter(hasContextExpectations)
    .filter(scenario =>
      scenario.expectReadFailure
        ? failureReplies(fakeRecords, scenario.channel).length === 0
        : scenarioForwards(results, scenario, forwards).length < scenario.expectForwards
    )
    .map(scenario => scenario.name)
}

// The context-read checks of one scenario.
function contextFailures(results, scenario, witness, fakeRecords) {
  const failures = []
  const forwards = scenarioForwards(results, scenario, witness.forwards)
  if (forwards.length !== scenario.expectForwards) {
    failures.push(`expected ${scenario.expectForwards} forward(s) to mcp-host, saw ${forwards.length}`)
  }
  for (const forward of forwards) {
    if (!(forward.status >= 200 && forward.status < 300)) {
      failures.push(`mcp-host answered ${forward.status} to the forward of ${forward.target}`)
    } else if (forward.success !== true) {
      failures.push(
        `mcp-host answered ${forward.status} with success ${JSON.stringify(forward.success)} to the forward of ${forward.target}`
      )
    }
    if (scenario.expectContext && !sameJson(forward.context, scenario.expectContext)) {
      failures.push(
        `forward of ${forward.target}: expected context ${JSON.stringify(scenario.expectContext)}, saw ${JSON.stringify(forward.context)}`
      )
    }
    if (forward.mentionTokens !== 0) {
      failures.push(
        `forward of ${forward.target}: expected no mention token in the texts, saw ${JSON.stringify(forward.mentionTokens)}`
      )
    }
    if (scenario.expectNames) {
      const expected = [scenario.expectNames.sender, ...scenario.expectNames.authors]
      const saw = [forward.senderName, ...(forward.authorNames || [])]
      if (!sameJson(saw, expected)) {
        failures.push(
          `forward of ${forward.target}: expected names ${JSON.stringify(expected)}, saw ${JSON.stringify(saw)}`
        )
      }
      const { mentions } = scenario.expectNames
      if (mentions && !sameJson(forward.mentions, mentions)) {
        failures.push(
          `forward of ${forward.target}: expected mentions ${JSON.stringify(mentions)}, saw ${JSON.stringify(forward.mentions)}`
        )
      }
      const { conversation } = scenario.expectNames
      if (!sameJson(forward.channelConversation, conversation)) {
        failures.push(
          `forward of ${forward.target}: expected conversation ${JSON.stringify(conversation)}, saw ${JSON.stringify(forward.channelConversation)}`
        )
      }
    }
  }
  if (!scenario.expectReadFailure && forwards.length === scenario.expectForwards) {
    const expected = expectedForwardKeys(results, scenario)
    const saw = forwards.map(forward => `${forward.target}:${forward.providerEventId}`).sort()
    if (!sameJson(saw, expected)) {
      failures.push(`forward targets: expected ${JSON.stringify(expected)}, saw ${JSON.stringify(saw)}`)
    }
  }
  if (scenario.expectReadFailure) {
    const named = `${READ_FAILED_PREFIX}${scenario.expectReadFailure}`
    const posts = fakeRecords.filter(
      record => record.event === 'chat.postMessage' && record.channel === scenario.channel
    )
    if (posts.length !== 1 || posts[0].replyClass !== named) {
      failures.push(
        `expected one ${named} reply in ${scenario.channel}, saw ${JSON.stringify(posts.map(record => record.replyClass ?? null))}`
      )
    } else if (posts[0].replyAsk !== scenario.expectReplyAsk) {
      failures.push(
        `expected the reply in ${scenario.channel} to ask for the ${scenario.expectReplyAsk ?? 'mention'} again, saw ${posts[0].replyAsk ?? 'mention'}`
      )
    }
  } else {
    const failed = failureReplies(fakeRecords, scenario.channel)
    if (failed.length) {
      // Paired with the forward count above: the read ran and the message went on.
      failures.push(
        `expected no context read failure reply in ${scenario.channel}, saw ${JSON.stringify(failed.map(record => record.replyClass))}`
      )
    }
  }
  // Paired with the mention token count above: the name of each channel a text
  // mentions was asked for, so the count is zero because it was replaced.
  for (const channel of (scenario.expectNames || {}).channels || []) {
    if (!fakeRecords.some(record => record.event === 'conversations.info' && record.channel === channel && record.ok)) {
      failures.push(`expected a conversations.info answer for ${channel}, saw none`)
    }
  }
  for (const user of (scenario.expectNames || {}).lookups || []) {
    if (!fakeRecords.some(record => record.event === 'users.info' && record.method === 'POST' && record.user === user && record.ok)) {
      failures.push(`expected a users.info (POST) answer for the name of ${user}, saw none`)
    }
  }
  const calls = scenario.expectSlackCalls
  if (calls) {
    const reads = method =>
      fakeRecords.filter(record => record.event === method && record.channel === scenario.channel)
    const history = reads('conversations.history')
    const replies = reads('conversations.replies')
    if (history.length !== calls.history) {
      failures.push(
        `expected ${calls.history} conversations.history read(s) of ${scenario.channel}, saw ${history.length}`
      )
    }
    if (replies.length !== calls.replies) {
      failures.push(
        `expected ${calls.replies} conversations.replies read(s) of ${scenario.channel}, saw ${replies.length}`
      )
    }
    const answer = scenario.expectReadFailure
      ? { ok: false, error: scenario.expectReadFailure }
      : { ok: true }
    for (const read of [...history, ...replies]) {
      if (read.ok !== answer.ok || (answer.error && read.error !== answer.error)) {
        failures.push(
          `${read.event} of ${scenario.channel}: expected ${JSON.stringify(answer)}, saw ${JSON.stringify({ ok: read.ok, error: read.error })}`
        )
      }
    }
    const expectedUsers = [...new Set(calls.usersInfo)].sort()
    const looked = fakeRecords
      .filter(
        record =>
          record.event === 'users.info' && record.method === 'POST' && expectedUsers.includes(record.user)
      )
      .map(record => record.user)
      .sort()
    if (!sameJson(looked, expectedUsers)) {
      failures.push(
        `expected users.info (POST) once each for ${JSON.stringify(expectedUsers)}, saw ${JSON.stringify(looked)}`
      )
    }
  }
  return { failures, forwards: forwards.length }
}

function evaluate(results, logText, fakeLogText) {
  if (typeof fakeLogText !== 'string') throw new Error('the fake provider log is required')
  const lines = []
  if (!results.deliveries.length || !results.scenarios.length) {
    return { exitCode: 2, lines: ['HARNESS FAIL: the replay produced no deliveries'] }
  }
  const harness = results.deliveries.filter(delivery => delivery.verdict === 'unexpected')
  for (const delivery of harness) {
    lines.push(
      `HARNESS FAIL: ${delivery.scenario} #${delivery.index} app ${delivery.app}: status ${delivery.status} ${JSON.stringify(delivery.body ?? delivery.error)}`
    )
  }
  const totalProviderEvents = countProviderEvents(results, logText)
  lines.push(`Provider Event lines for this run: ${totalProviderEvents}`)
  if (totalProviderEvents === 0) {
    lines.push('HARNESS FAIL: no Provider Event line for this run reached channel-reader')
  }
  // Liveness of the context-read evidence: the fake served a read of each
  // context scenario's channel, and a scenario whose context names a sender
  // has the classification call (lane_context_senders) that had to precede it.
  const witness = parseWitness(logText, runEventIds(results))
  const fakeRecords = parseFakeLog(fakeLogText)
  let contextHarness = 0
  for (const scenario of results.scenarios.filter(hasContextExpectations)) {
    const read = fakeRecords.some(
      record =>
        (record.event === 'conversations.history' || record.event === 'conversations.replies') &&
        record.channel === scenario.channel
    )
    if (!read) {
      contextHarness += 1
      lines.push(`HARNESS FAIL: ${scenario.name}: the fake provider served no context read of ${scenario.channel}`)
    }
    // channel-reader asks about every sender of the read window in one call,
    // so one line names all of the scenario's authors.
    const senders = ((scenario.expectContext || {}).authors || []).map(author => author[1])
    if (
      senders.length &&
      !witness.contextSenders.some(record => senders.every(id => (record.senderIds || []).includes(id)))
    ) {
      contextHarness += 1
      lines.push(`HARNESS FAIL: ${scenario.name}: no lane_context_senders witness line names its senders`)
    }
  }
  if (harness.length || totalProviderEvents === 0 || contextHarness) return { exitCode: 2, lines }

  const { providerEvents, duplicates } = parseLog(logText, runEventIds(results))
  let red = 0
  for (const scenario of results.scenarios) {
    const deliveries = results.deliveries.filter(delivery => delivery.scenario === scenario.name)
    const failures = []
    if (!deliveries.length) failures.push('no delivery was replayed')
    for (const delivery of deliveries) {
      if (delivery.verdict !== delivery.expect) {
        failures.push(
          `#${delivery.index} app ${delivery.app}: expected ${delivery.expect}, reader answered ${delivery.verdict} (${delivery.status})`
        )
      }
    }
    const ids = new Set(deliveries.map(delivery => delivery.providerEventId))
    const duplicated = new Map()
    let seen = 0
    for (const id of ids) {
      seen += providerEvents.get(id) || 0
      for (const [prefix, byId] of duplicates) {
        duplicated.set(prefix, (duplicated.get(prefix) || 0) + (byId.get(id) || 0))
      }
    }
    if (seen !== scenario.expectProviderEvents) {
      failures.push(`expected ${scenario.expectProviderEvents} Provider Event line(s), saw ${seen}`)
    }
    // A twin hand-off of a message channel-reader already accepted logs one
    // accepted: line; the fixture names how many each scenario has.
    const accepted = duplicated.get('accepted') || 0
    if (accepted !== scenario.expectAcceptDuplicates) {
      failures.push(
        `expected ${scenario.expectAcceptDuplicates} accepted: Duplicate provider message line(s), saw ${accepted}`
      )
    }
    // Any other prefix (provider:) means a message reached channel-reader
    // twice. Paired with totalProviderEvents > 0 above: channel-reader was logging.
    for (const [prefix, count] of duplicated) {
      if (prefix !== 'accepted' && count !== 0) {
        failures.push(`expected no ${prefix}: Duplicate provider message line, saw ${count}`)
      }
    }
    let forwarded = ''
    if (hasContextExpectations(scenario)) {
      const context = contextFailures(results, scenario, witness, fakeRecords)
      failures.push(...context.failures)
      forwarded = `, ${context.forwards} forward(s)`
    }
    if (failures.length) {
      red += 1
      lines.push(`SCENARIO FAIL: ${scenario.name}: ${failures.join('; ')}`)
    } else {
      lines.push(
        `SCENARIO PASS: ${scenario.name} (${seen} Provider Event line(s), ${accepted} accepted: Duplicate line(s)${forwarded})`
      )
    }
  }
  lines.push(`scenarios: ${results.scenarios.length - red} passed, ${red} failed`)
  // Every users.info lookup channel-reader made (POST; control-api's are GET)
  // is an account check a scenario expects, or asks for a name a scenario lists.
  // A sender past the lookup cap is neither. Paired with the per-scenario checks
  // above, which require both kinds to exist.
  const expectedLookups = new Set(
    results.scenarios.flatMap(scenario => (scenario.expectSlackCalls ? scenario.expectSlackCalls.usersInfo : []))
  )
  const namedAccounts = new Set(
    results.scenarios.flatMap(scenario => (scenario.expectNames || {}).lookups || [])
  )
  const stray = fakeRecords
    .filter(
      record =>
        record.event === 'users.info' &&
        record.method === 'POST' &&
        !expectedLookups.has(record.user) &&
        !namedAccounts.has(record.user)
    )
    .map(record => record.user)
  if (stray.length) {
    lines.push(`CHECK FAIL: users.info (POST) for ids no scenario expects: ${JSON.stringify(stray)}`)
  } else {
    lines.push(`CHECK PASS: every users.info (POST) lookup is an expected account check (${expectedLookups.size} ids) or a listed name lookup (${namedAccounts.size} ids)`)
  }
  return { exitCode: red || stray.length ? 1 : 0, lines }
}

const ADMITTED_LINE = '[Main] Forwarding message to mcp-host...'
const REFUSED_PREFIX = '[Main] Ignoring unauthorized slack message '
// channel-reader reads the context after it authorized the sender and before it
// logs ADMITTED_LINE; a failed read logs this instead.
const READ_FAILED_MSG = '"msg":"slack_context_read_failed"'

function admissionOutcome(record, logText) {
  if (!record.providerEventId) throw new Error('the message record has no providerEventId')
  let own = false
  for (const line of logText.split('\n')) {
    const event = PROVIDER_EVENT_RE.exec(line)
    if (event) {
      if (own) return 'none'
      own = event[1] === record.providerEventId
    } else if (own && line === ADMITTED_LINE) {
      return 'admitted'
    } else if (own && line.startsWith(REFUSED_PREFIX)) {
      return 'refused'
    } else if (own && line.includes(READ_FAILED_MSG)) {
      return 'read-failed'
    }
  }
  return 'none'
}

function countNotices(userId, logText) {
  return parseFakeLog(logText).filter(
    entry => entry.event === 'chat.postEphemeral' && entry.ok === true && entry.user === userId
  ).length
}

function main(argv) {
  const [command, resultsPath, logPath, fakeLogPath] = argv
  const needsFakeLog = command === 'pending' || command === 'verdict'
  if (
    !['count', 'pending', 'verdict', 'admission', 'notices'].includes(command) ||
    !resultsPath ||
    !logPath ||
    (needsFakeLog && !fakeLogPath)
  ) {
    throw new Error(
      'usage: evaluate.cjs count <results.json> <channel-reader.log> | pending|verdict <results.json> <channel-reader.log> <fake-slack-provider.log> | admission <message.json> <channel-reader.log> | notices <Slack user id> <fake-slack-provider.log>'
    )
  }
  if (command === 'notices') {
    process.stdout.write(`${countNotices(resultsPath, fs.readFileSync(logPath, 'utf8'))}\n`)
    return 0
  }
  const results = JSON.parse(fs.readFileSync(resultsPath, 'utf8'))
  const logText = fs.readFileSync(logPath, 'utf8')
  if (command === 'count') {
    process.stdout.write(`${countProviderEvents(results, logText)}\n`)
    return 0
  }
  if (command === 'admission') {
    process.stdout.write(`${admissionOutcome(results, logText)}\n`)
    return 0
  }
  const fakeLogText = fs.readFileSync(fakeLogPath, 'utf8')
  if (command === 'pending') {
    const pending = pendingScenarios(results, logText, fakeLogText)
    for (const name of pending) process.stderr.write(`pending: ${name}\n`)
    process.stdout.write(`${pending.length}\n`)
    return 0
  }
  const verdict = evaluate(results, logText, fakeLogText)
  process.stdout.write(`${verdict.lines.join('\n')}\n`)
  return verdict.exitCode
}

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)))
  } catch (err) {
    console.error(`evaluate: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }
}

module.exports = {
  admissionOutcome,
  countNotices,
  countProviderEvents,
  evaluate,
  parseFakeLog,
  parseLog,
  parseWitness,
  pendingScenarios,
}
