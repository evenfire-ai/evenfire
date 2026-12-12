'use strict'
// Prints, as one Kubernetes v1 List on stdout, the per-run objects of the Slack
// bot identity lane: the fake provider's apps.json Secret, and for each fake
// app a credentials Secret plus a Slack CommunicationChannel on the given Host
// with replyOnlyWhenMentioned true, whose access names one Evenfire user.
// control-api links a Slack sender by email only when the matched user may use
// the receiving channel. Bot tokens and signing secrets are generated here for
// each run and only ever written to this stdout, which the lane pipes into
// `kubectl create -f -`.
//
//   node lane-objects.cjs <envelopes.json> <namespace> <hostRef> <readerOrigin> <accessUserId>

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
        },
        slack: [{ channelId, workspaceId: teamId, userIds: [humanUserId] }],
      },
    })
  }
  return { apiVersion: 'v1', kind: 'List', items }
}

function main(argv) {
  const [fixturePath, namespace, hostRef, readerOrigin, accessUserId] = argv
  if (!fixturePath) {
    throw new Error(
      'usage: lane-objects.cjs <envelopes.json> <namespace> <hostRef> <readerOrigin> <accessUserId>'
    )
  }
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'))
  const list = buildLaneObjects(fixture, { namespace, hostRef, readerOrigin, accessUserId })
  process.stdout.write(`${JSON.stringify(list)}\n`)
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
