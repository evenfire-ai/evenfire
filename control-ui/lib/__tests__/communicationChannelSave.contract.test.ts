import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  ACCESS_BASE_CHANGED,
  CHANNEL_CHANGED_WHILE_SAVING,
  CHANNEL_GONE,
  EVERYONE_CHANGE_NOT_PROCESSED,
  accessSubjectsNotFoundText,
  grantedEveryoneText,
} from '@constants/communicationChannelAccess'
import { formatApiError } from '../api'
import { type ChannelSaveAnswer, NEW_CHANNEL_ACCESS } from '../communicationChannelAccess'
import {
  channelNameRefusalText,
  channelRefusalText,
  channelWriteErrorText,
  channelWriteFailure,
  unprocessedAccessText,
} from '../communicationChannelSave'

/** control-api's contract test gets the same answers from the route. */
type Answer = { status: number; body: Record<string, unknown> }
const contract = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../tests/contracts/communication-channel-access-save.json'),
    'utf8'
  )
) as {
  accepted: { status: number; body: ChannelSaveAnswer }
  refusals: Record<string, Answer>
}

const codes = (
  JSON.parse(
    readFileSync(resolve(__dirname, '../../../tests/contracts/control-ui-error-codes.json'), 'utf8')
  ) as { communicationChannel: Record<string, Answer> }
).communicationChannel
/** The same answer with another sentence: what the page says must not change. */
const reworded = (answer: Answer): Answer => ({
  ...answer,
  body: { ...answer.body, error: 'otra frase' },
})

const UNKNOWN_OUTCOME = 'Reload the page.'

/** The error that the page catches, built by the client's own code. */
function caught({ status, body }: Answer): Error {
  const text = JSON.stringify(body)
  return formatApiError(new Response(text, { status, statusText: 'Status' }), text)
}

/** What the page shows: its own `text`, or the message of the error when `text` is null. */
type Reading = { failure: 'refused' | 'unknown'; text: string | null; message?: string }
const readings: Record<string, Reading> = {
  access_base_changed: { failure: 'refused', text: ACCESS_BASE_CHANGED },
  access_change_required: {
    failure: 'refused',
    text: null,
    message:
      '409 Status - This save would give the agent to every active member. Reload the page and save again.',
  },
  resource_changed: { failure: 'refused', text: CHANNEL_CHANGED_WHILE_SAVING },
  access_subject_not_found: {
    failure: 'refused',
    text: accessSubjectsNotFoundText([
      'user 00000000-0000-4000-8000-000000000001',
      'team 00000000-0000-4000-8000-000000000002',
    ]),
  },
  // Sent after the write, so the page cannot say that nothing was stored.
  communication_channel_crd_outdated: {
    failure: 'unknown',
    text: null,
    message:
      '409 Status - CommunicationChannel spec.access.mode was not persisted by Kubernetes. Apply the latest clerum-crds before creating or updating this provider.',
  },
  slack_app_check_unavailable: {
    failure: 'refused',
    text: 'Evenfire could not check whether another External Channel uses the same Slack app. Try again in a moment.',
  },
  slack_email_permission_required: {
    failure: 'refused',
    text: 'The channel cannot be set to "Everyone in Evenfire" until email linking is on. See the notice above.',
  },
  slack_email_permission_check_unavailable: {
    failure: 'refused',
    text: "Evenfire could not check whether this channel's Slack app has the users:read.email permission. Try again in a moment.",
  },
}

describe('what the page makes of the answers of a channel access save', () => {
  it('has a reading for every refusal of the contract', () => {
    expect(Object.keys(contract.refusals).length).toBeGreaterThan(0)
    expect(Object.keys(readings).sort()).toEqual(Object.keys(contract.refusals).sort())
  })

  it.each(Object.entries(contract.refusals))('reads the refusal %s', (name, answer) => {
    const error = caught(answer)
    const { failure, text, message } = readings[name]!
    expect(channelWriteFailure(error)).toBe(failure)
    expect(channelWriteErrorText(error, (kind, id) => `${kind} ${id}`, UNKNOWN_OUTCOME, true)).toBe(
      text
    )
    if (text === null) expect(error.message).toBe(message)
  })

  // The bodies of `sendSlackAppCheckRefusal`, control-api/src/routes/admin/communicationChannelCredentials.ts.
  it.each([
    [
      'the channel that has the same Slack app',
      {
        status: 409,
        body: {
          code: 'slack_app_shared',
          error: 'the text of the server',
          conflictingChannels: ['channels/sales-slack'],
        },
      },
      'This channel\'s bot token belongs to the same Slack app as the External Channel "sales-slack". Each External Channel needs its own Slack app. Enter the bot token of another Slack app in the Provider step and save again, or replace the bot token of "sales-slack".',
    ],
    [
      'every channel that has the same Slack app',
      {
        status: 409,
        body: {
          code: 'slack_app_shared',
          error: 'the text of the server',
          conflictingChannels: ['channels/sales-slack', 'channels/old-slack'],
        },
      },
      'This channel\'s bot token belongs to the same Slack app as the External Channels "sales-slack", "old-slack". Each External Channel needs its own Slack app. Enter the bot token of another Slack app in the Provider step and save again, or replace the bot token of "sales-slack", "old-slack".',
    ],
    [
      'the channels the Slack app check got no result for',
      {
        status: 503,
        body: {
          code: 'slack_app_check_unavailable',
          error: 'the text of the server',
          unansweredChannels: ['channels/sales-slack', 'channels/old-slack'],
        },
      },
      'Evenfire could not check whether another External Channel uses the same Slack app. Try again in a moment. The check got no result for "sales-slack", "old-slack". If this continues, replace the Slack bot token of each one or remove Slack from it.',
    ],
  ])('names %s', (_case, answer, text) => {
    expect(
      channelWriteErrorText(caught(answer), (kind, id) => `${kind} ${id}`, UNKNOWN_OUTCOME, false)
    ).toBe(text)
  })

  it.each([
    ['credential_required_on_create', 'Slack Signing Secret'],
    ['credential_required_on_edit', 'Slack Bot User OAuth Token'],
    ['credential_required_in_envelope', 'Slack Signing Secret'],
    ['bot_token_required_to_open', 'Slack Bot User OAuth Token'],
  ])('names the field of a missing credential: %s', (name, label) => {
    const text = `Enter the ${label} in the Provider step and save again.`
    const answer = codes[name]!
    expect(channelRefusalText(caught(answer), false)).toBe(text)
    expect(channelRefusalText(caught(reworded(answer)), false)).toBe(text)
  })

  it.each([
    ['telegram-bot-token', 'Telegram bot token'],
    ['teams-app-password', 'CLIENT_SECRET'],
  ])('names the field of the credential %s', (key, label) => {
    const { status, body } = codes.credential_required_on_edit!
    const answer = { status, body: { ...body, params: { key } } }
    expect(channelRefusalText(caught(answer), false)).toBe(
      `Enter the ${label} in the Provider step and save again.`
    )
  })

  it('keeps the sentence of the server for a credential it does not know', () => {
    const { status, body } = codes.credential_required_on_edit!
    for (const params of [{ key: 'new-provider-token' }, undefined]) {
      expect(channelRefusalText(caught({ status, body: { ...body, params } }), false)).toBeNull()
    }
    // Another 400 about the same field.
    const invalid = { status: 400, body: { error: 'credentials["slack-bot-token"] is required' } }
    expect(channelRefusalText(caught(invalid), false)).toBeNull()
  })

  it.each(['not_found_on_read', 'not_found_on_write'])(
    'says that the channel is gone: %s',
    name => {
      const answer = codes[name]!
      expect(channelRefusalText(caught(answer), false)).toBe(CHANNEL_GONE)
      expect(channelRefusalText(caught(reworded(answer)), false)).toBe(CHANNEL_GONE)
    }
  )

  it('does not say that the channel is gone for the 404 of something else', () => {
    for (const error of [
      'credentials_secret_not_found',
      'secrets "cc-sales-credentials" not found',
      'communicationchannels/sales not found in namespace channels',
    ]) {
      expect(channelRefusalText(caught({ status: 404, body: { error } }), false)).toBeNull()
    }
  })

  it.each([
    [
      'an agent that is gone',
      [{ field: 'spec.hostRef', message: 'agent "agent-a" does not exist' }],
      'Agent "agent-a" does not exist. Choose another agent and save again.',
    ],
    [
      'an agent that is gone, in other words',
      [{ field: 'spec.hostRef', message: 'that agent was deleted' }],
      'That agent was deleted. Choose another agent and save again.',
    ],
    [
      'several fields',
      [
        { field: 'spec.a', message: 'first is required' },
        { field: 'spec.b', message: 'Second is wrong.' },
      ],
      'First is required. Second is wrong.',
    ],
    ['a list without messages', [{ field: 'spec.a' }, null], null],
    ['no list', undefined, null],
  ])('reads the field errors of a 422: %s', (_case, errors, text) => {
    const error = caught({ status: 422, body: { errors } })
    expect(channelWriteErrorText(error, (kind, id) => `${kind} ${id}`, UNKNOWN_OUTCOME, true)).toBe(
      text
    )
  })

  it.each(['name_taken_by_channel', 'name_taken_by_secret'])(
    'reads that the name of a new channel is in use: %s',
    name => {
      const text =
        'A channel named "sales" already exists. Choose another name in the Channel step.'
      const answer = codes[name]!
      expect(channelNameRefusalText(caught(answer), 'sales')).toBe(text)
      expect(channelNameRefusalText(caught(reworded(answer)), 'sales')).toBe(text)
    }
  )

  it('does not read another refusal as a name in use', () => {
    const conflict = { status: 409, body: { error: 'secrets "x" already exists' } }
    for (const answer of [...Object.values(contract.refusals), conflict]) {
      expect(channelNameRefusalText(caught(answer), 'sales')).toBeNull()
    }
  })

  it('reads that the access change was processed and who got the agent', () => {
    const answer = contract.accepted.body
    const opened = { ...NEW_CHANNEL_ACCESS, hostRef: 'agent-a' }
    expect(unprocessedAccessText(opened, answer)).toBeNull()
    expect(grantedEveryoneText(answer.grantedEveryone!)).toBe('7 members got the agent agent-a.')
    // An answer without the field is the one the page warns about.
    expect(unprocessedAccessText(opened, {})).toBe(EVERYONE_CHANGE_NOT_PROCESSED)
  })
})
