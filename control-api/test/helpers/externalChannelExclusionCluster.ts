import { vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  type TeamsGatewayFake,
  createTeamsBotConnectorFake,
  createTeamsGatewayFake,
} from './teamsIdentityFakes.js'
import {
  TEAMS_FIXTURE,
  slackFixtureChannel,
  slackFixtureSecretData,
  teamsFixtureChannel,
  teamsFixtureSecretData,
} from './teamsIdentityFixtures.js'

/**
 * Kubernetes and the two providers of the tests that follow an excluded person
 * through the real services: five channels of one Host, each open to everyone
 * who has its agent.
 */

export const HOST = TEAMS_FIXTURE.hostRef
export const NAMESPACE = TEAMS_FIXTURE.namespace
export const WORKSPACE = TEAMS_FIXTURE.slackWorkspaceId
export const OTHER_WORKSPACE = 'T0FIXTURE2'
export const TENANT = TEAMS_FIXTURE.tenantId

export const SLACK = TEAMS_FIXTURE.slackChannelName
export const SLACK_ELSEWHERE = 'slack-elsewhere-fixture'
export const SLACK_NO_WORKSPACE = 'slack-no-workspace-fixture'
export const TEAMS = TEAMS_FIXTURE.teamsChannelName
export const TELEGRAM = 'telegram-fixture'
/** A group the Telegram channel lists, because somebody else confirmed it. */
export const TELEGRAM_GROUP = '-100700000300'

export const SLACK_ROOT = 'https://slack.fixture.invalid/api'

export function startExclusionCluster(): TeamsGatewayFake {
  const cluster = createTeamsGatewayFake()
  const slackChannels = [
    { name: SLACK, workspaceId: WORKSPACE },
    { name: SLACK_ELSEWHERE, workspaceId: OTHER_WORKSPACE },
    { name: SLACK_NO_WORKSPACE, workspaceId: '', botHandle: 'evenfire-fixture' },
  ]
  const channels = [
    ...slackChannels.map(item =>
      slackFixtureChannel({ ...item, secretName: `${item.name}-secret` })
    ),
    teamsFixtureChannel(),
    {
      metadata: { name: TELEGRAM, namespace: NAMESPACE },
      spec: {
        hostRef: HOST,
        credentialsSecretRef: { name: 'telegram-secret-fixture' },
        telegramSettings: { botHandle: '@clerum_fixture_bot' },
        telegram: [
          {
            channelId: TELEGRAM_GROUP,
            chatType: 'group',
            confirmedByUserId: 'another-member-fixture',
          },
        ],
      },
    } as ReturnType<typeof teamsFixtureChannel>,
  ]
  for (const channel of channels) {
    cluster.setChannel({ ...channel, spec: { ...channel.spec, access: { mode: 'workspace' } } })
  }
  for (const { name, workspaceId } of slackChannels) {
    // The service keeps an `auth.test` answer per token for a minute.
    const token = `xoxb-fixture-${workspaceId || WORKSPACE}-${randomUUID()}`
    cluster.setSecret(NAMESPACE, `${name}-secret`, {
      ...slackFixtureSecretData(token),
      'slack-signing-secret': Buffer.from('fixture-signing-secret').toString('base64'),
    })
  }
  cluster.setSecret(NAMESPACE, TEAMS_FIXTURE.teamsSecretName, teamsFixtureSecretData())
  return cluster
}

/**
 * Stubs `fetch` with Slack and the Teams Bot Connector. `emailOf` is asked once
 * per lookup of an account and gives the email the provider reports for it.
 */
export function stubExclusionProviders(emailOf: (account: string) => string): void {
  const teams = createTeamsBotConnectorFake({
    memberAnswer: ({ askedObjectId, tenantId }) => {
      const email = emailOf(askedObjectId)
      return {
        kind: 'json',
        status: 200,
        body: {
          aadObjectId: askedObjectId,
          tenantId: tenantId === 'amer' ? TENANT : tenantId,
          userPrincipalName: email,
          email,
          userRole: 'user',
        },
      }
    },
  })
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).startsWith(SLACK_ROOT)) return teams.fetchMock(input, init)
    const url = new URL(String(input))
    const teamId = /xoxb-fixture-(\w+)-/.exec(
      String(new Headers(init?.headers).get('authorization'))
    )![1]
    const answer = (body: Record<string, unknown>) =>
      Response.json(
        { ok: true, ...body },
        { headers: { 'x-oauth-scopes': 'users:read,users:read.email' } }
      )
    if (url.pathname.endsWith('/auth.test')) return answer({ user_id: 'U0BOT', team_id: teamId })
    const id = url.searchParams.get('user')!
    return answer({ user: { id, team_id: teamId, profile: { email: emailOf(id) } } })
  })
}
