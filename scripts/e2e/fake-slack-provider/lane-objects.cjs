'use strict'
// Prints, as one Kubernetes v1 List on stdout, the per-run objects of the Slack
// bot identity lane for one phase:
//   secrets   the fake provider's apps.json Secret and each fake app's
//             credentials Secret;
//   channels  each fake app's Slack CommunicationChannel on the given Host, with
//             replyOnlyWhenMentioned true and an access that names one Evenfire
//             user. control-api links a Slack sender by email only when the
//             matched user may use the receiving channel. It holds no token.
// The lane creates the Secrets first and the channels last, once the fake pod
// answers. Bot tokens and signing secrets are generated here for each run and
// only ever written to the stdout of `secrets`, which the lane pipes into
// `kubectl create -f -`.
//
//   node lane-objects.cjs <envelopes.json> <namespace> <hostRef> <readerOrigin> <accessUserId> \
//     <secrets|channels>

const crypto = require('node:crypto')
const fs = require('node:fs')

const LANE_LABELS = { app: 'fake-slack-provider', 'clerum.io/minikube-only': 'true' }
const APPS = [
  { key: 'A', channel: 'lane-slack-a' },
  { key: 'B', channel: 'lane-slack-b' },
]

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex')
}

function credentialsSecretName(channel) {
  return `cc-${channel}-credentials`
}

function buildLaneObjects(
  fixture,
  { namespace, hostRef, readerOrigin, accessUserId },
  random = randomHex
) {
  for (const [name, value] of Object.entries({ namespace, hostRef, readerOrigin, accessUserId })) {
    if (!value) throw new Error(`${name} is required`)
  }
  const apps = {}
  for (const { key, channel } of APPS) {
    apps[key] = {
      token: `xoxb-fake-${key.toLowerCase()}-${random(16)}`,
      signingSecret: random(32),
      namespace,
      name: channel,
    }
  }
  const { teamId, channelId, humanUserId } = fixture.workspace
  const items = [
    {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'fake-slack-provider-apps', namespace, labels: LANE_LABELS },
      type: 'Opaque',
      stringData: { 'apps.json': JSON.stringify({ readerOrigin, apps }) },
    },
  ]
  const context = fixture.context
  if (!context || !context.channels || !Array.isArray(context.readableExternalBots)) {
    throw new Error('fixture has no context channels or readableExternalBots')
  }
  const contextChannelIds = Object.keys(context.channels).filter(id => id !== channelId)
  const contextExternalBots = context.readableExternalBots
  for (const { key, channel } of APPS) {
    items.push({
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: credentialsSecretName(channel), namespace, labels: LANE_LABELS },
      type: 'Opaque',
      stringData: {
        'slack-bot-token': apps[key].token,
        'slack-signing-secret': apps[key].signingSecret,
      },
    })
    items.push({
      apiVersion: 'clerum.io/v1alpha1',
      kind: 'CommunicationChannel',
      metadata: { name: channel, namespace, labels: LANE_LABELS },
      spec: {
        hostRef,
        access: { users: [accessUserId] },
        credentialsSecretRef: { name: credentialsSecretName(channel) },
        slackSettings: {
          botHandle: fixture.apps[key].userName,
          workspaceId: teamId,
          replyOnlyWhenMentioned: true,
          replyInThreads: false,
          // The context read of scenario M1 keeps the allowlisted bot's posts
          // only through app A's channel.
          ...(key === 'A' ? { readableExternalBots: contextExternalBots } : {}),
        },
        // The identity scenarios' channel, then one channel per context-read
        // scenario (M1-M6), each for the same person.
        slack: [channelId, ...contextChannelIds].map(id => ({
          channelId: id,
          workspaceId: teamId,
          userIds: [humanUserId],
        })),
      },
    })
  }
  return { apiVersion: 'v1', kind: 'List', items }
}

const PHASE_KINDS = new Map([
  ['secrets', 'Secret'],
  ['channels', 'CommunicationChannel'],
])

function main(argv) {
  const [fixturePath, namespace, hostRef, readerOrigin, accessUserId, phase] = argv
  const kind = PHASE_KINDS.get(phase)
  if (!fixturePath || !kind) {
    throw new Error(
      'usage: lane-objects.cjs <envelopes.json> <namespace> <hostRef> <readerOrigin> <accessUserId> <secrets|channels>'
    )
  }
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'))
  const list = buildLaneObjects(fixture, { namespace, hostRef, readerOrigin, accessUserId })
  const items = list.items.filter(item => item.kind === kind)
  process.stdout.write(`${JSON.stringify({ ...list, items })}\n`)
}

if (require.main === module) {
  try {
    main(process.argv.slice(2))
  } catch (err) {
    console.error(`lane-objects: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}

module.exports = { APPS, buildLaneObjects, credentialsSecretName }
