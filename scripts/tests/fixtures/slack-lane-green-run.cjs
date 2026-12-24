'use strict'
// The context-read evidence a green Slack bot identity lane run leaves, built
// from the expectations in envelopes.json, for the evaluator tests
// (scripts/tests/slack-bot-identity-lane.test.mjs) and the lane's mode C stub
// runs (scripts/tests/test-slack-bot-identity-lane.sh):
//   witness: the `[lane-witness]` lines slack-api-redirect.mjs logs in
//            channel-reader (one lane_context_senders per scenario whose context
//            names a sender, one lane_runtime_message per expected forward);
//   fake:    the fake provider's log lines (server.cjs serve): the context
//            reads, channel-reader's users.info lookups (POST, account checks
//            and names) and conversations.info lookups, control-api's email
//            lookup (GET), and one chat.postMessage per forward (status
//            message) or per expected failure reply.
// Tests that expect red remove or change one of these lines.

const READ_FAILED_PREFIX = 'context_read_failed:'

function forwardKeys(results, scenario, apps) {
  const keys = new Map()
  for (const delivery of results.deliveries) {
    if (delivery.scenario !== scenario.name || delivery.expect !== 'handoff') continue
    const target = apps.apps[delivery.app].name
    keys.set(`${target}:${delivery.providerEventId}`, { target, providerEventId: delivery.providerEventId, app: delivery.app })
  }
  return [...keys.values()]
}

function greenRunEvidence(fixture, results, apps) {
  const witness = []
  const fake = []
  const log = record => fake.push(JSON.stringify(record))
  log({ event: 'users.info', app: 'A', ok: true, method: 'GET', user: fixture.workspace.humanUserId })
  for (const scenario of results.scenarios) {
    if (scenario.expectForwards === undefined) continue
    const keys = forwardKeys(results, scenario, apps)
    const reads = scenario.expectReadFailure ? 1 : scenario.expectForwards
    if (!scenario.expectReadFailure && keys.length !== scenario.expectForwards) {
      throw new Error(`${scenario.name}: ${keys.length} hand-off key(s) for ${scenario.expectForwards} forward(s)`)
    }
    const calls = scenario.expectSlackCalls || { history: reads, replies: 0, usersInfo: [] }
    const method = calls.replies ? 'conversations.replies' : 'conversations.history'
    for (let n = 0; n < (calls.replies || calls.history); n += 1) {
      const read = { event: method, app: 'A', channel: scenario.channel }
      if (method === 'conversations.replies') read.thread_ts = 'root'
      if (scenario.expectReadFailure) Object.assign(read, { ok: false, error: scenario.expectReadFailure })
      else Object.assign(read, { ok: true, messages: (scenario.expectContext.authors.length || 0) + 1 })
      log(read)
    }
    for (const user of calls.usersInfo) log({ event: 'users.info', app: 'A', ok: true, method: 'POST', user })
    if (scenario.expectReadFailure) {
      log({
        event: 'chat.postMessage',
        app: 'A',
        ok: true,
        channel: scenario.channel,
        replyClass: `${READ_FAILED_PREFIX}${scenario.expectReadFailure}`,
        replyAsk: scenario.expectReplyAsk,
      })
      continue
    }
    const authors = scenario.expectContext.authors
    const names = scenario.expectNames
    if (names) {
      const named = [...new Set(authors.map(author => author[1]))].filter(id => !calls.usersInfo.includes(id))
      for (const user of named) log({ event: 'users.info', app: 'A', ok: true, method: 'POST', user })
      for (const channel of names.channels) log({ event: 'conversations.info', app: 'A', channel, ok: true })
    }
    if (authors.length) {
      const ids = authors.map(author => author[1])
      witness.push({
        event: 'lane_context_senders',
        status: 200,
        senderIds: [...new Set([...ids, ...calls.usersInfo])],
        members: authors.filter(a => a[0] === 'member').map(a => a[1]),
        thisBot: (authors.find(a => a[0] === 'this_bot') || [null, null])[1],
        evenfireBots: authors.filter(a => a[0] === 'evenfire_bot').map(a => a[1]),
        readableExternalBots: authors.filter(a => a[0] === 'external_bot').map(a => a[1]),
      })
    }
    for (const key of keys) {
      log({ event: 'chat.postMessage', app: key.app, ok: true, channel: scenario.channel, replyClass: 'other' })
      witness.push({
        event: 'lane_runtime_message',
        status: 202,
        providerEventId: key.providerEventId,
        target: key.target,
        channelId: scenario.channel,
        success: true,
        senderName: names ? names.sender : null,
        authorNames: names ? names.authors : authors.map(() => null),
        mentions: names ? names.mentions : { own: [], read: [] },
        mentionTokens: 0,
        context: scenario.expectContext,
      })
    }
  }
  return {
    witness: witness.map(record => `[lane-witness] ${JSON.stringify(record)}`),
    fake: `${fake.join('\n')}\n`,
  }
}

module.exports = { greenRunEvidence }
