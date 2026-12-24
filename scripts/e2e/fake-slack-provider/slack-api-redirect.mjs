// MINIKUBE ONLY: sends channel-reader's Slack Web API calls to the fake Slack
// provider of the Slack bot identity lane (scripts/e2e/e2e-slack-bot-identity.sh).
//
// channel-reader has no setting for the Slack API root, so the lane loads this
// module into it for the run. reader-preload.cjs replaces the placeholder with
// the fake provider's origin and encodes the module into NODE_OPTIONS; this file
// is never mounted in a pod.
//
// Only requests whose host is exactly `slack.com`, in the options form the Slack
// SDK uses, are redirected. Every other request goes to the real https.request
// with its arguments untouched. The module also logs a witness line for two
// mcp-host calls (see LANE_WITNESS_PATHS below); it changes neither of them.
import http from 'node:http'
import https from 'node:https'

const fake = new URL('__FAKE_SLACK_ORIGIN__')
const realRequest = https.request
https.request = function (options, ...rest) {
  const plain = options !== null && typeof options === 'object' && !(options instanceof URL)
  const host = plain ? (options.hostname ?? options.host) : undefined
  if (host !== 'slack.com') return realRequest.call(this, options, ...rest)
  // The agents, the port and the TLS server name belong to the https call.
  const { agent, agents, port, servername, ...kept } = options
  return http.request(
    { ...kept, protocol: 'http:', hostname: fake.hostname, host: fake.hostname, port: fake.port },
    ...rest
  )
}

// Lane witness of the context read (PR11). No production log carries the
// provider event id with the context channel-reader forwards, so the lane
// wraps globalThis.fetch for two mcp-host paths and logs one
// `[lane-witness] {json}` line per call, after mcp-host's answer:
//   /v1/runtime/provider-messages/context-senders -> lane_context_senders: the
//     sender ids asked and the classification answered;
//   /v1/runtime/messages -> lane_runtime_message: the provider event id, the
//     channel, mcp-host's HTTP status and success flag, and the channelContext
//     shape (scope, [author, authorId, root] per message, the omitted counts,
//     and `unmentioned` when channel-reader sent it).
// Ids and counts only, never message text. The request goes out unchanged and
// the caller gets mcp-host's own response: the wrapper reads a clone of it.
const LANE_WITNESS_PATHS = new Map([
  ['/v1/runtime/provider-messages/context-senders', 'lane_context_senders'],
  ['/v1/runtime/messages', 'lane_runtime_message'],
])
const realFetch = globalThis.fetch

function witnessUrl(input) {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  if (input && typeof input === 'object' && typeof input.url === 'string') return input.url
  return null
}

function parsedJson(text) {
  try {
    return { value: JSON.parse(text) }
  } catch (err) {
    return { error: err instanceof Error ? err.name : 'parse_failed' }
  }
}

function contextSendersWitness(request, answer) {
  return {
    senderIds: Array.isArray(request.senderIds) ? request.senderIds : null,
    members: answer.members ?? null,
    thisBot: answer.thisBot ?? null,
    evenfireBots: answer.evenfireBots ?? null,
    readableExternalBots: answer.readableExternalBots ?? null,
  }
}

// A Slack code that stands for a person, an app, a channel, a user group or
// everyone in a channel.
const MENTION_TOKEN_RE =
  /<(?:(?:@[UW]|#[CDG]|!subteam\^S)[A-Z0-9]*|!(?:here|channel|everyone))(?:\|[^<>]*)?>/g

function mentionTokens(texts) {
  return texts.reduce((count, text) => count + (String(text ?? '').match(MENTION_TOKEN_RE) ?? []).length, 0)
}

// The names come from the fixture, those in `mentions` too: what channel-reader
// says each mention of the member's own text and of the read is (a list it did
// not send is logged as an empty one), and `channelConversation`, where it says
// the message was sent (null when it says nothing). Of the texts only the number
// of mention tokens left in what the model reads is logged.
function runtimeMessageWitness(request, answer) {
  const identity = request.providerIdentity ?? {}
  const target = identity.providerTarget ?? {}
  const context = request.channelContext
  const messages = Array.isArray(context?.messages) ? context.messages : []
  return {
    providerEventId: identity.providerEventId ?? null,
    target: target.communicationChannelName ?? null,
    channelId: request.channelId ?? null,
    success: answer.success ?? null,
    senderName: request.senderName ?? null,
    authorNames: messages.map(message => message.authorName ?? null),
    mentions: { own: request.mentions ?? [], read: context?.mentions ?? [] },
    channelConversation: request.channelConversation ?? null,
    mentionTokens: mentionTokens([
      request.readableContent ?? request.content,
      ...messages.map(message => message.text),
    ]),
    context:
      context && typeof context === 'object'
        ? {
            scope: context.scope,
            authors: Array.isArray(context.messages)
              ? context.messages.map(message =>
                  message.root === true
                    ? [message.author, message.authorId, true]
                    : [message.author, message.authorId]
                )
              : null,
            omittedOutside: context.omittedOutside,
            omittedEarlier: context.omittedEarlier,
            unmentioned: context.unmentioned,
          }
        : null,
  }
}

globalThis.fetch = async function (input, init) {
  const url = witnessUrl(input)
  const event = url ? LANE_WITNESS_PATHS.get(new URL(url, 'http://lane.invalid').pathname) : undefined
  const response = await realFetch.call(this, input, init)
  if (!event) return response
  const line = { event, status: response.status }
  const body = init && typeof init.body === 'string' ? parsedJson(init.body) : { error: 'body_not_string' }
  const answer = parsedJson(await response.clone().text())
  if (body.error) {
    line.witnessError = body.error
  } else {
    const answered = answer.error || !answer.value || typeof answer.value !== 'object' ? {} : answer.value
    Object.assign(
      line,
      event === 'lane_context_senders'
        ? contextSendersWitness(body.value, answered)
        : runtimeMessageWitness(body.value, answered)
    )
  }
  if (answer.error) line.answerError = answer.error
  console.log(`[lane-witness] ${JSON.stringify(line)}`)
  return response
}
