import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { config } from '../src/config.js'
import type { K8sGateway } from '../src/k8s.js'
import * as slackAuthTestModule from '../src/services/slackAuthTest.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from './helpers/fakeSlackAuthTest.js'

// Boots the real main.ts with every collaborator it starts replaced by a
// stub, to see where the shared-workspace startup report is wired.

const order = vi.hoisted(() => [] as string[])
const gateways = vi.hoisted(() => [] as object[])
const stubFunctions = vi.hoisted(
  () => async (load: () => Promise<Record<string, unknown>>) =>
    Object.fromEntries(
      Object.entries(await load()).map(([name, value]) => [
        name,
        typeof value === 'function' ? vi.fn() : value,
      ])
    )
)

vi.mock('../src/server.js', () => ({
  ControlApiServer: class {
    start = vi.fn(async () => {
      order.push('server.start')
    })
    stop = vi.fn(async () => {})
  },
}))
vi.mock('../src/k8s.js', () => ({
  K8sGateway: class {
    constructor() {
      gateways.push(this)
    }
  },
}))
vi.mock('../src/services/slackSharedWorkspaceCheck.js', () => ({
  // Never settles: main must not wait for it.
  runSlackSharedWorkspaceStartupCheck: vi.fn(() => {
    order.push('slack-shared-workspace-check')
    return new Promise<void>(() => {})
  }),
}))
vi.mock('../src/services/memberRegistrationEnrollment.js', () => ({
  runBootEnrollment: vi.fn(() => {
    order.push('boot-enrollment')
  }),
}))
vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  assertDbReady: vi.fn(async () => {}),
}))
vi.mock('../src/startupGuards.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/llmAllowedModelsBootReconcile.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/registryBootGuard.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/access/pr2ReadinessEvidence.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/access/userAccessRuntimePolicy.js', () => ({
  resolveEffectiveUserAccessPolicy: vi.fn(async () => ({ policyRevision: 'fixture-revision' })),
}))
vi.mock('../src/services/adminAuthService.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/budgetReservationSweepCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/entityChangeService.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/llmCatalogPrune.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/llmCatalogSyncCron.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/oauthProactiveRefreshCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/oauthSharedGrantSweepCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/pluginWorkloadSdkMaintenanceCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/rateLimiterService.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/registryPullSecretReconcileCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/subscriptionCatalogSyncCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/tracing/workflowApprovalTraceProjector.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/usageRetentionCron.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/usageRollupCron.js', importOriginal => stubFunctions(importOriginal))
vi.mock('../src/services/userApprovalRequestArchiveCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/userApprovalRequestExpiryCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/workflowApprovalNotificationDeliveryWorker.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/workflowRunsArchiveCron.js', importOriginal =>
  stubFunctions(importOriginal)
)
vi.mock('../src/services/workflowScheduleWorkerCron.js', importOriginal =>
  stubFunctions(importOriginal)
)

const signalListenersBefore = {
  SIGTERM: process.listeners('SIGTERM'),
  SIGINT: process.listeners('SIGINT'),
}
const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
const check = await import('../src/services/slackSharedWorkspaceCheck.js')
const enrollment = await import('../src/services/memberRegistrationEnrollment.js')
await import('../src/main.js')

afterAll(() => {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    for (const l of process.listeners(signal)) {
      if (!signalListenersBefore[signal].includes(l)) process.off(signal, l)
    }
  }
  exit.mockRestore()
  vi.restoreAllMocks()
})

describe('control-api startup wiring of the shared-workspace report', () => {
  it('starts the report with the gateway after the server starts, without waiting for it', async () => {
    await vi.waitFor(() => expect(enrollment.runBootEnrollment).toHaveBeenCalledOnce())

    expect(gateways).toHaveLength(1)
    expect(check.runSlackSharedWorkspaceStartupCheck).toHaveBeenCalledOnce()
    expect(check.runSlackSharedWorkspaceStartupCheck).toHaveBeenCalledWith(gateways[0])
    // The report never settles, and boot still reached the enrollment after it.
    expect(order).toEqual(['server.start', 'slack-shared-workspace-check', 'boot-enrollment'])
    expect(exit).not.toHaveBeenCalled()
  })
})

describe('control-api startup report log lines', () => {
  it('a header-refused token and a failed read are logged without a token or a message', async () => {
    const realCheck = await vi.importActual<
      typeof import('../src/services/slackSharedWorkspaceCheck.js')
    >('../src/services/slackSharedWorkspaceCheck.js')
    const tokenMarker = 'fixture-startup-refused-marker'
    const refusedToken = `${['xoxb', 'fixture', tokenMarker].join('-')}\n${'more'}`
    const errorMarker = 'fixture-startup-error-marker'
    const gateway = {
      listResource: vi.fn(async () => [
        {
          metadata: { name: 'bad-token', namespace: 'channels' },
          spec: {
            credentialsSecretRef: { name: 'cc-bad-credentials' },
            slackSettings: { botHandle: 'Fixture Bot' },
          },
        },
        {
          metadata: { name: 'unreadable', namespace: 'channels' },
          spec: {
            credentialsSecretRef: { name: 'cc-unreadable-credentials' },
            slackSettings: { botHandle: 'Fixture Bot' },
          },
        },
      ]),
      getSecret: vi.fn(async (name: string) => {
        if (name === 'cc-bad-credentials') {
          return {
            data: {
              'slack-bot-token': Buffer.from(refusedToken, 'utf8').toString('base64'),
            },
          }
        }
        throw new Error(errorMarker)
      }),
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const errorSpy = vi.spyOn(realCheck.slackSharedWorkspaceLogger, 'error')
    const infoSpy = vi.spyOn(realCheck.slackSharedWorkspaceLogger, 'info')
    try {
      await realCheck.runSlackSharedWorkspaceStartupCheck(gateway as never)

      // Witness: both lines are present, with the new fields.
      expect(errorSpy.mock.calls.map(call => call[0])).toEqual([
        {
          event: 'slack_shared_workspace_startup_auth_test_failed',
          channel: 'channels/bad-token',
          providerError: 'invalid_token_format',
        },
        {
          event: 'slack_shared_workspace_startup_channel_unreadable',
          channel: 'channels/unreadable',
          errorName: 'Error',
        },
      ])
      expect(infoSpy).toHaveBeenCalledOnce()
      expect(fetchSpy).not.toHaveBeenCalled()
      // Negative: no captured line holds the token or the marker message.
      const logged = JSON.stringify([...errorSpy.mock.calls, ...infoSpy.mock.calls])
      expect(logged).not.toContain(refusedToken)
      expect(logged).not.toContain(tokenMarker)
      expect(logged).not.toContain(errorMarker)
    } finally {
      fetchSpy.mockRestore()
      errorSpy.mockRestore()
      infoSpy.mockRestore()
    }
  })
})

// The wiring test above replaces the report module; the report itself runs
// here from the real module, against a CommunicationChannel and Secret stub
// and a local Slack auth.test fake.
describe('startup report of a channel without credentialsSecretRef', () => {
  const WORKSPACE = 'T0FIXTURE1'
  const BOT_USER = 'U0FIXTUREBOT'
  let fake: FakeSlackAuthTest
  let previousSlackApiRoot: string

  beforeAll(async () => {
    fake = await startFakeSlackAuthTest()
    previousSlackApiRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = fake.baseUrl
  })

  afterAll(async () => {
    config.workflowApprovalSlackApiRoot = previousSlackApiRoot
    await fake.close()
  })

  function stubCluster(
    channels: Array<{ name: string; spec: Record<string, unknown> }>,
    secrets: Record<string, string | null>
  ) {
    const gateway = {
      listResource: vi.fn(async () =>
        channels.map(channel => ({
          metadata: { name: channel.name, namespace: 'channels' },
          spec: channel.spec,
        }))
      ),
      getSecret: vi.fn(async (name: string) => {
        const token = secrets[name]
        if (token === undefined) throw Object.assign(new Error('not found'), { statusCode: 404 })
        return {
          data: token === null ? {} : { 'slack-bot-token': Buffer.from(token).toString('base64') },
        }
      }),
    }
    return gateway
  }

  const slackChannelSpec = (secret?: string) => ({
    hostRef: 'agent-a',
    ...(secret ? { credentialsSecretRef: { name: secret } } : {}),
    slackSettings: { botHandle: 'Fixture Bot', replyInThreads: true },
  })

  it('channel without credentialsSecretRef: reads cc-<name>-credentials and reports the channel by its workspace and bot user', async () => {
    fake.reset()
    const actual = await vi.importActual<
      typeof import('../src/services/slackSharedWorkspaceCheck.js')
    >('../src/services/slackSharedWorkspaceCheck.js')
    const token = `xoxb-fixture-startup-${randomUUID()}`
    fake.identity(token, WORKSPACE, BOT_USER)
    // Two channels of one Slack app: the one without a Secret name is paired
    // with the named one only when its default Secret was read.
    const gateway = stubCluster(
      [
        { name: 'no-ref', spec: slackChannelSpec() },
        { name: 'named', spec: slackChannelSpec('named-credentials') },
      ],
      { 'cc-no-ref-credentials': token, 'named-credentials': token }
    )
    const error = vi.spyOn(actual.slackSharedWorkspaceLogger, 'error')
    const info = vi.spyOn(actual.slackSharedWorkspaceLogger, 'info')
    try {
      await actual.runSlackSharedWorkspaceStartupCheck(gateway as unknown as K8sGateway)

      // Witness: the default Secret was read.
      expect(gateway.getSecret).toHaveBeenCalledWith('cc-no-ref-credentials', 'channels')
      expect(error.mock.calls.map(call => call[0])).toEqual([
        {
          event: 'slack_shared_app',
          channels: ['channels/no-ref', 'channels/named'],
          workspaces: [WORKSPACE],
        },
      ])
      expect(info.mock.calls.map(call => call[0])).toEqual([
        {
          event: 'slack_shared_workspace_startup_check',
          slackChannels: 2,
          unreadableChannels: 0,
          sharedAppPairs: 1,
          workspaceMismatches: 0,
        },
      ])
      // The startup report and the classification read share one producer:
      // the same channel gives the same identity through the helper.
      const [noRef] = actual.slackChannelsOf(await gateway.listResource())
      await expect(
        actual.readSlackChannelBotIdentity(
          gateway as unknown as K8sGateway,
          noRef!,
          slackAuthTestModule.slackAuthTest
        )
      ).resolves.toEqual({ channelRef: 'channels/no-ref', teamId: WORKSPACE, userId: BOT_USER })
    } finally {
      error.mockRestore()
      info.mockRestore()
    }
  })

  it('channel without credentialsSecretRef and no default Secret token: slack_bot_token_missing, as at the base', async () => {
    fake.reset()
    const actual = await vi.importActual<
      typeof import('../src/services/slackSharedWorkspaceCheck.js')
    >('../src/services/slackSharedWorkspaceCheck.js')
    const gateway = stubCluster(
      [
        { name: 'no-ref', spec: slackChannelSpec() },
        { name: 'no-token', spec: slackChannelSpec() },
      ],
      { 'cc-no-token-credentials': null }
    )
    const error = vi.spyOn(actual.slackSharedWorkspaceLogger, 'error')
    try {
      await actual.runSlackSharedWorkspaceStartupCheck(gateway as unknown as K8sGateway)

      expect(gateway.getSecret).toHaveBeenCalledWith('cc-no-ref-credentials', 'channels')
      expect(gateway.getSecret).toHaveBeenCalledWith('cc-no-token-credentials', 'channels')
      expect(error.mock.calls.map(call => call[0])).toEqual([
        {
          event: 'slack_shared_workspace_startup_auth_test_failed',
          channel: 'channels/no-ref',
          providerError: 'slack_bot_token_missing',
        },
        {
          event: 'slack_shared_workspace_startup_auth_test_failed',
          channel: 'channels/no-token',
          providerError: 'slack_bot_token_missing',
        },
      ])
      expect(fake.requests).toEqual([])
    } finally {
      error.mockRestore()
    }
  })
})
