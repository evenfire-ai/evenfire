import assert from 'node:assert/strict'
import test from 'node:test'
import { EXTERNAL_REST_API_BASE_URL } from '../app/constants/api'
import type {
  ApprovalChannelTarget,
  WorkflowApprovalMediumAccount,
  WorkflowApprovalMediumIdentity,
} from '../app/types/approvalChannels'
import {
  activeApprovalAccounts,
  approvalAccountAssociationLabel,
  approvalAccountBotLabel,
  approvalAccountChannelName,
  approvalAccountConversationTypeLabel,
  approvalAccountDetailLabels,
  approvalAccountDisplayName,
  approvalAccountStatusLabel,
  autoSelectedTargetId,
  challengeCountdownLabel,
  challengeExpirationLabel,
  challengeRemainingSeconds,
  channelTableRows,
  listApprovalChannelTargets,
  listWorkflowApprovalMediums,
  listWorkflowApprovalMediumsAndIdentities,
  preferredAccountOptionLabel,
  removeWorkflowApprovalMediumIdentity,
  slackVerificationCommand,
  targetDisplayName,
  telegramVerificationCommand,
} from '../lib/approvalChannels'
import producerOutput from './fixtures/telegram-channel-accounts.json'

const target: ApprovalChannelTarget = {
  id: 'telegram:target',
  medium: 'telegram',
  agentName: 'chatllm',
  channelName: 'chatllm-telegram',
  channelNamespace: 'channels',
  botLabel: '@clerum_bot',
  botUsername: 'clerum_bot',
  botDeepLink: 'https://t.me/clerum_bot',
  status: 'ready',
}

test('targetDisplayName uses the communication channel name', () => {
  assert.equal(targetDisplayName(target), 'chatllm-telegram')
})

test('autoSelectedTargetId selects only when a single target exists', () => {
  assert.equal(autoSelectedTargetId([]), '')
  assert.equal(autoSelectedTargetId([target]), 'telegram:target')
  assert.equal(autoSelectedTargetId([target, { ...target, id: 'telegram:other' }]), '')
})

test('approvalAccountDisplayName prefers the communication channel name', () => {
  const account: WorkflowApprovalMediumAccount = {
    id: 'account-1',
    userId: 'user-1',
    medium: 'telegram',
    providerUserId: '123456789',
    providerWorkspaceId: null,
    providerChannelId: '987654321',
    targets: [target],
  }

  assert.equal(approvalAccountDisplayName(account), 'chatllm-telegram')
  assert.equal(approvalAccountChannelName(account), 'chatllm-telegram')
  assert.equal(approvalAccountConversationTypeLabel(account), 'Telegram chat')
  assert.equal(approvalAccountBotLabel(account), '@clerum_bot')
  assert.deepEqual(approvalAccountDetailLabels(account), [
    'Telegram',
    'Telegram chat',
    '@clerum_bot',
  ])
})

test('approvalAccountDisplayName prefers a custom account display name', () => {
  const account: WorkflowApprovalMediumAccount = {
    id: 'account-1',
    userId: 'user-1',
    medium: 'teams',
    providerUserId: 'teams-user',
    providerWorkspaceId: 'tenant-1',
    providerChannelId: 'conversation-1',
    displayName: 'Leadership approvals',
    targets: [{ ...target, id: 'teams:target', medium: 'teams', channelName: 'teams-channel' }],
  }

  assert.equal(approvalAccountDisplayName(account), 'Leadership approvals')
  assert.equal(approvalAccountChannelName(account), 'Leadership approvals')
})

test('approval account helpers expose disconnected state without targets', () => {
  const account: WorkflowApprovalMediumAccount = {
    id: 'account-1',
    userId: 'user-1',
    medium: 'telegram',
    providerUserId: '123456789',
    providerWorkspaceId: null,
    providerChannelId: '987654321',
    disabledAt: '2026-06-05T18:00:00.000Z',
    targets: [],
  }

  assert.equal(approvalAccountStatusLabel(account), 'Disconnected')
  assert.equal(approvalAccountAssociationLabel(account), 'Disconnected verification record')
})

test('approval account helpers expose active target associations', () => {
  const account: WorkflowApprovalMediumAccount = {
    id: 'account-1',
    userId: 'user-1',
    medium: 'telegram',
    providerUserId: '123456789',
    providerWorkspaceId: null,
    providerChannelId: '987654321',
    targets: [target],
  }

  assert.equal(approvalAccountStatusLabel(account), 'Verified')
  assert.equal(approvalAccountAssociationLabel(account), 'Telegram · Agent chatllm · @clerum_bot')
})

test('telegramVerificationCommand renders only when the challenge includes a code', () => {
  assert.equal(telegramVerificationCommand({ code: '123456' }), '/verify 123456')
  assert.equal(telegramVerificationCommand({}), null)
})

test('slackVerificationCommand avoids Slack slash command interception', () => {
  assert.equal(slackVerificationCommand({ nonce: '123456' }), 'verify 123456')
  assert.equal(slackVerificationCommand({ nonce: '' }), null)
})

test('activeApprovalAccounts excludes disabled accounts', () => {
  const active: WorkflowApprovalMediumAccount = {
    id: 'active-1',
    userId: 'user-1',
    medium: 'telegram',
    providerUserId: '123456789',
    providerWorkspaceId: null,
    providerChannelId: '987654321',
  }
  const disabled: WorkflowApprovalMediumAccount = {
    ...active,
    id: 'disabled-1',
    disabledAt: '2026-06-05T18:00:00.000Z',
  }

  assert.deepEqual(activeApprovalAccounts([active, disabled]), [active])
})

test('channelTableRows marks targets without an account as Not connected', () => {
  const rows = channelTableRows([target], [])

  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.key, `target:${target.id}`)
  assert.equal(rows[0]!.target, target)
  assert.equal(rows[0]!.account, null)
  assert.equal(rows[0]!.status, 'Not connected')
})

test('channelTableRows reports Verified from the active account referencing the target', () => {
  const account: WorkflowApprovalMediumAccount = {
    id: 'account-1',
    userId: 'user-1',
    medium: 'telegram',
    providerUserId: '123456789',
    providerWorkspaceId: null,
    providerChannelId: '987654321',
    targets: [target],
  }

  const rows = channelTableRows([target], [account])

  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.status, 'Verified')
  assert.equal(rows[0]!.account, account)
})

test('channelTableRows shows producer-disabled records separately from unconnected targets', () => {
  // Captured from the actual attachTelegramTargetsToAccounts producer, which
  // deliberately clears target references when a record is disabled.
  const targets = producerOutput.targets as ApprovalChannelTarget[]
  const accounts = producerOutput.disabled as WorkflowApprovalMediumAccount[]
  assert.deepEqual(accounts[0]!.targets, [])
  assert.ok(accounts[0]!.disabledAt)

  const rows = channelTableRows(targets, accounts)

  assert.equal(rows.length, targets.length + 1)
  assert.ok(rows.filter(row => row.target).every(row => row.status === 'Not connected'))
  assert.equal(rows.at(-1)!.status, 'Disconnected')
  assert.equal(rows.at(-1)!.account, accounts[0])
})

test('channelTableRows prefers the active record over a stale disabled one', () => {
  const disabled: WorkflowApprovalMediumAccount = {
    id: 'account-old',
    userId: 'user-1',
    medium: 'telegram',
    providerUserId: '123456789',
    providerWorkspaceId: null,
    providerChannelId: '987654321',
    disabledAt: '2026-06-05T18:00:00.000Z',
    targets: [],
  }
  const active: WorkflowApprovalMediumAccount = {
    ...disabled,
    id: 'account-new',
    disabledAt: undefined,
    targets: [target],
  }

  const rows = channelTableRows([target], [disabled, active])

  assert.equal(rows.length, 2)
  assert.equal(rows[0]!.status, 'Verified')
  assert.equal(rows[0]!.account, active)
  assert.equal(rows[1]!.account, disabled)
})

test('channelTableRows keeps accounts that no longer map to a known target', () => {
  const orphan: WorkflowApprovalMediumAccount = {
    id: 'orphan-1',
    userId: 'user-1',
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'C456',
    targets: [],
  }
  const orphanDisabled: WorkflowApprovalMediumAccount = {
    ...orphan,
    id: 'orphan-2',
    disabledAt: '2026-06-05T18:00:00.000Z',
  }

  const rows = channelTableRows([target], [orphan, orphanDisabled])

  assert.deepEqual(
    rows.map(row => [row.key, row.status]),
    [
      [`target:${target.id}`, 'Not connected'],
      ['account:orphan-1', 'Verified'],
      ['account:orphan-2', 'Disconnected'],
    ]
  )
})

test('preferredAccountOptionLabel renders medium with a channel hint', () => {
  const telegram: WorkflowApprovalMediumAccount = {
    id: 'tg-1',
    userId: 'user-1',
    medium: 'telegram',
    providerUserId: '123456789',
    providerWorkspaceId: null,
    providerChannelId: '987654321',
  }
  const slackWithChannel: WorkflowApprovalMediumAccount = {
    id: 'sl-1',
    userId: 'user-1',
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'C456',
  }
  const slackUserOnly: WorkflowApprovalMediumAccount = {
    ...slackWithChannel,
    id: 'sl-2',
    providerChannelId: null,
  }
  const telegramNoChannel: WorkflowApprovalMediumAccount = {
    ...telegram,
    id: 'tg-2',
    providerChannelId: null,
  }

  assert.equal(
    preferredAccountOptionLabel(telegram),
    'Telegram conversation · Telegram · Telegram chat · Bot handle unavailable'
  )
  assert.equal(
    preferredAccountOptionLabel(telegramNoChannel),
    'Telegram conversation · Telegram · Telegram chat · Bot handle unavailable'
  )
  assert.equal(
    preferredAccountOptionLabel(slackWithChannel),
    'C456 · Slack · Slack conversation · Slack App unavailable'
  )
  assert.equal(
    preferredAccountOptionLabel(slackUserOnly),
    'Slack conversation · Slack · Slack App unavailable'
  )
})

test('challengeExpirationLabel exposes the challenge expiration', () => {
  assert.equal(
    challengeExpirationLabel({ expiresAt: '2026-06-03T10:30:00.000Z' }),
    'Expires at 2026-06-03T10:30:00.000Z'
  )
  assert.equal(challengeExpirationLabel({ expiresAt: '' }), 'Expiration unavailable')
})

test('challenge countdown rounds up and stops at zero', () => {
  const now = Date.parse('2026-06-03T10:30:00.000Z')

  assert.equal(challengeRemainingSeconds('2026-06-03T10:30:01.001Z', now), 2)
  assert.equal(challengeRemainingSeconds('2026-06-03T10:30:00.000Z', now), 0)
  assert.equal(challengeRemainingSeconds('invalid', now), 0)
  assert.equal(challengeCountdownLabel(125), '02:05')
  assert.equal(challengeCountdownLabel(0), '00:00')
})

// ── Preferred delivery account lifecycle (pure helpers) ──
//
// These mirror the four E2E lifecycle scenarios at the pure-helper level so the
// picker's option set (activeApprovalAccounts) and option label
// (preferredAccountOptionLabel) stay correct as accounts are enabled/disabled.

function telegramAccount(
  id: string,
  providerUserId: string,
  providerChannelId: string | null,
  overrides: Partial<WorkflowApprovalMediumAccount> = {}
): WorkflowApprovalMediumAccount {
  return {
    id,
    userId: 'user-1',
    medium: 'telegram',
    providerUserId,
    providerWorkspaceId: null,
    providerChannelId,
    ...overrides,
  }
}

test('lifecycle: one Telegram account stays selectable (scenario 1)', () => {
  const accountA = telegramAccount('tg-a', '424242', '424242')

  const active = activeApprovalAccounts([accountA])
  assert.deepEqual(active, [accountA])
  assert.equal(active.length, 1)
  assert.equal(
    preferredAccountOptionLabel(accountA),
    'Telegram conversation · Telegram · Telegram chat · Bot handle unavailable'
  )
})

test('lifecycle: two Telegram accounts both selectable (scenario 2)', () => {
  const accountA = telegramAccount('tg-a', '424242', '424242')
  const accountB = telegramAccount('tg-b', '424243', '424243')

  const active = activeApprovalAccounts([accountA, accountB])
  assert.deepEqual(active, [accountA, accountB])
  assert.equal(active.length, 2)
  assert.deepEqual(active.map(preferredAccountOptionLabel), [
    'Telegram conversation · Telegram · Telegram chat · Bot handle unavailable',
    'Telegram conversation · Telegram · Telegram chat · Bot handle unavailable',
  ])
})

test('lifecycle: disabling one of two accounts narrows the picker to one (scenario 3)', () => {
  const accountA = telegramAccount('tg-a', '424242', '424242', {
    disabledAt: '2026-06-05T18:00:00.000Z',
  })
  const accountB = telegramAccount('tg-b', '424243', '424243')

  const active = activeApprovalAccounts([accountA, accountB])
  assert.deepEqual(active, [accountB])
  assert.equal(active.length, 1)
  assert.deepEqual(
    active.map(account => account.id),
    ['tg-b']
  )
  // The disabled account A must no longer appear as a pickable option.
  assert.ok(!active.some(account => account.id === 'tg-a'))
})

test('lifecycle: disabling both accounts empties the picker (scenario 4)', () => {
  const accountA = telegramAccount('tg-a', '424242', '424242', {
    disabledAt: '2026-06-05T18:00:00.000Z',
  })
  const accountB = telegramAccount('tg-b', '424243', '424243', {
    disabledAt: '2026-06-05T18:05:00.000Z',
  })

  const active = activeApprovalAccounts([accountA, accountB])
  assert.deepEqual(active, [])
  assert.equal(active.length, 0)
})

test('lifecycle: preferredAccountOptionLabel handles telegram with and without a channel id', () => {
  const withChannel = telegramAccount('tg-a', '424242', '424242')
  const withoutChannel = telegramAccount('tg-b', '424243', null)

  assert.equal(
    preferredAccountOptionLabel(withChannel),
    'Telegram conversation · Telegram · Telegram chat · Bot handle unavailable'
  )
  assert.equal(
    preferredAccountOptionLabel(withoutChannel),
    'Telegram conversation · Telegram · Telegram chat · Bot handle unavailable'
  )
})

const linkedIdentity: WorkflowApprovalMediumIdentity = {
  id: '6f1c2a4e-8b3d-4c5e-9a7f-0d1e2f3a4b5c',
  medium: 'slack',
  providerWorkspaceId: 'workspace-fixture-1',
  createdAt: '2026-12-01T10:00:00.000Z',
}

test('listWorkflowApprovalMediumsAndIdentities exposes the accounts and identities of one read', async () => {
  const previousFetch = globalThis.fetch
  const requests: Array<{ url: string; init?: RequestInit }> = []
  const account = telegramAccount('tg-a', '424242', '424242')
  globalThis.fetch = (async (input, init) => {
    requests.push({ url: String(input), init })
    return new Response(JSON.stringify({ items: [account], identities: [linkedIdentity] }), {
      status: 200,
    })
  }) as typeof fetch
  try {
    const result = await listWorkflowApprovalMediumsAndIdentities()
    assert.deepEqual(result, { accounts: [account], identities: [linkedIdentity] })
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.url, `${EXTERNAL_REST_API_BASE_URL}/api/v1/workflow-approval-mediums`)
    assert.equal(requests[0]!.init?.method, undefined)
  } finally {
    globalThis.fetch = previousFetch
  }
})

// The field set of control-api's ExternalChannelIdentityWithoutAccount for a Teams identity:
// providerWorkspaceId holds the Teams tenant id, createdAt is an ISO 8601 string.
const linkedTeamsIdentity: WorkflowApprovalMediumIdentity = {
  id: '8b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e',
  medium: 'teams',
  providerWorkspaceId: '3f2e1d0c-9b8a-4c7d-8e6f-5a4b3c2d1e0f',
  createdAt: '2026-12-03T10:00:00.000Z',
}

test('listWorkflowApprovalMediumsAndIdentities returns Teams identities next to Slack ones', async () => {
  const previousFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(
      JSON.stringify({ items: [], identities: [linkedIdentity, linkedTeamsIdentity] }),
      { status: 200 }
    )
  }) as typeof fetch
  try {
    const result = await listWorkflowApprovalMediumsAndIdentities()
    assert.equal(calls, 1)
    assert.deepEqual(result, { accounts: [], identities: [linkedIdentity, linkedTeamsIdentity] })
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('listWorkflowApprovalMediumsAndIdentities refuses a list without identities', async () => {
  const previousFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(JSON.stringify({ items: [] }), { status: 200 })
  }) as typeof fetch
  try {
    await assert.rejects(listWorkflowApprovalMediumsAndIdentities(), {
      message: 'Linked identities were not returned',
    })
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('listWorkflowApprovalMediumsAndIdentities refuses a list without accounts', async () => {
  const previousFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(JSON.stringify({ identities: [] }), { status: 200 })
  }) as typeof fetch
  try {
    await assert.rejects(listWorkflowApprovalMediumsAndIdentities(), {
      message: 'Approval channel accounts were not returned',
    })
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('listWorkflowApprovalMediumsAndIdentities refuses an empty answer', async () => {
  const previousFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    return new Response('', { status: 200 })
  }) as typeof fetch
  try {
    await assert.rejects(listWorkflowApprovalMediumsAndIdentities(), {
      message: 'Approval channel accounts were not returned',
    })
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('removeWorkflowApprovalMediumIdentity deletes the identity by its encoded id', async () => {
  const previousFetch = globalThis.fetch
  const requests: Array<{ url: string; init?: RequestInit }> = []
  globalThis.fetch = (async (input, init) => {
    requests.push({ url: String(input), init })
    return new Response(null, { status: 204 })
  }) as typeof fetch
  try {
    await removeWorkflowApprovalMediumIdentity('identity/1 ?a')
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.init?.method, 'DELETE')
    assert.equal(
      requests[0]!.url,
      `${EXTERNAL_REST_API_BASE_URL}/api/v1/workflow-approval-mediums/identities/identity%2F1%20%3Fa`
    )
  } finally {
    globalThis.fetch = previousFetch
  }
})

async function withListAnswer(body: string, run: () => Promise<void>): Promise<{ calls: number }> {
  const previousFetch = globalThis.fetch
  const seen = { calls: 0 }
  globalThis.fetch = (async () => {
    seen.calls += 1
    return new Response(body, { status: 200 })
  }) as typeof fetch
  try {
    await run()
  } finally {
    globalThis.fetch = previousFetch
  }
  return seen
}

const listsWithItems = [
  {
    name: 'listApprovalChannelTargets',
    read: () => listApprovalChannelTargets(),
    message: 'Approval channel targets were not returned',
  },
  {
    name: 'listWorkflowApprovalMediums',
    read: () => listWorkflowApprovalMediums(),
    message: 'Approval channel accounts were not returned',
  },
] as const

for (const list of listsWithItems) {
  test(`${list.name} refuses an answer without items`, async () => {
    const seen = await withListAnswer(JSON.stringify({}), async () => {
      await assert.rejects(list.read(), { message: list.message })
    })
    assert.equal(seen.calls, 1)
  })

  test(`${list.name} refuses an empty answer`, async () => {
    const seen = await withListAnswer('', async () => {
      await assert.rejects(list.read(), { message: list.message })
    })
    assert.equal(seen.calls, 1)
  })

  test(`${list.name} returns an empty items array as an empty list`, async () => {
    const seen = await withListAnswer(JSON.stringify({ items: [] }), async () => {
      assert.deepEqual(await list.read(), [])
    })
    assert.equal(seen.calls, 1)
  })
}
