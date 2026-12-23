import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  ACCESS_BASE_CHANGED,
  CHANNEL_CHANGED_WHILE_SAVING,
  EVERYONE_CHANGE_NOT_PROCESSED,
  accessSubjectsNotFoundText,
  grantedEveryoneText,
} from '@constants/communicationChannelAccess'
import { formatApiError } from '../api'
import {
  type ChannelSaveAnswer,
  NEW_CHANNEL_ACCESS,
  accessAfterAcceptedSave,
  buildAccessChange,
  resetChannelAccess,
  storedChannelAccess,
} from '../communicationChannelAccess'
import {
  type CommunicationChannelDraftState,
  buildCommunicationChannelSpec,
  createCommunicationChannelDraft,
} from '../communicationChannelEdit'
import {
  type ConversationRemoval,
  buildChannelSaveBody,
  buildConversationDeletionBody,
  channelWriteErrorText,
  channelWriteFailure,
  draftWithoutConversation,
  storedChannelOfAnswer,
  unprocessedAccessText,
} from '../communicationChannelSave'
import type { CommunicationChannelItem } from '../communicationChannels'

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

/** control-api's contract test sends the same bodies to the route. */
const visit = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../tests/contracts/communication-channel-settings-save.json'),
    'utf8'
  )
) as {
  stored: CommunicationChannelItem
  edit: Partial<CommunicationChannelDraftState>
  save: { body: unknown; answer: Answer }
  deleted: ConversationRemoval
  deletion: { body: unknown }
}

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
    text: null,
    message:
      '503 Status - control-api could not check that no other External channel uses the same Slack app: Slack gave no usable answer, or control-api could not list the other External channels or read the credentials Secret of one of them. This request saved nothing. Try again.',
  },
  slack_email_permission_required: {
    failure: 'refused',
    text: null,
    message:
      '409 Status - The channel was not saved: its Slack app does not have the users:read.email permission, so it cannot be set to "Everyone in Evenfire". Add the permission, reinstall the app and save the bot token again. In a workspace your company does not administer, choose "Only selected members and teams".',
  },
  slack_email_permission_check_unavailable: {
    failure: 'refused',
    text: null,
    message:
      '503 Status - control-api could not check that the Slack app of this channel has the users:read.email permission: Slack gave no usable answer, or control-api could not read the credentials Secret of this channel. This request saved nothing. Try again.',
  },
  settings_base_changed: {
    failure: 'refused',
    text: "This channel's settings changed while you were editing, so your version of them was not saved. Reload the page and apply your changes again.",
  },
  provider_has_conversations: {
    failure: 'refused',
    text: 'Someone confirmed a new conversation while you were editing, so the channel was not saved. Reload the page to see it and make your changes again. To turn the provider off, delete that conversation too.',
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
    expect(channelWriteErrorText(error, (kind, id) => `${kind} ${id}`, UNKNOWN_OUTCOME)).toBe(text)
    if (text === null) expect(error.message).toBe(message)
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

describe('the body of a channel save and of a conversation deletion', () => {
  const access = { hostRef: 'agent-a', mode: 'members' as const, users: ['u1'], teams: [] }
  // No block is what the form would build: one lacks a flag, one is empty.
  const spec = {
    hostRef: 'agent-a',
    access: { mode: 'members' as const, users: ['u1'], teams: [] },
    telegramSettings: { botHandle: '@ops_bot' },
    telegram: [
      { channelId: 'chat-1', chatType: 'private' as const },
      { channelId: ' chat-1 ', chatType: 'private' as const },
    ],
    teamsSettings: {},
    email: [{ channelId: 'inbox', emails: ['a1@example.com'] }],
  }
  const stored = { metadata: { name: 'fixture-channel', namespace: 'channels' }, spec }
  const draft = createCommunicationChannelDraft(stored)

  it('carries the stored settings blocks as they are and leaves out a missing one', () => {
    const accessChange = { grantUsers: ['u2'] }
    const edited = { ...draft, telegramBotHandle: '@next_bot' }
    const body = buildChannelSaveBody({ stored, draft: edited, access, accessChange })

    expect(body.settingsBase).toStrictEqual({
      telegramSettings: { botHandle: '@ops_bot' },
      teamsSettings: {},
      email: spec.email,
    })
    expect(body.spec).toEqual(buildCommunicationChannelSpec(edited, access))
    expect(body.spec.telegramSettings?.botHandle).toBe('@next_bot')
    expect(body.accessChange).toBe(accessChange)
    expect(body).not.toHaveProperty('conversationRemoval')
  })

  it('names the deleted conversation with its exact id and changes no access', () => {
    const conversation = { provider: 'telegram' as const, channelId: ' chat-1 ', title: 'Alpha' }
    const nextDraft = draftWithoutConversation(draft, conversation)
    const body = buildConversationDeletionBody({ stored, draft: nextDraft, access, conversation })

    expect(body.conversationRemoval).toStrictEqual({ provider: 'telegram', channelId: ' chat-1 ' })
    expect(body.spec.telegram).toEqual([spec.telegram[0]])
    expect(body.accessChange).toEqual({})
    expect(body.settingsBase).toStrictEqual(
      buildChannelSaveBody({ stored, draft, access, accessChange: {} }).settingsBase
    )
  })

  it('is what the route gets from a save and from the deletion that follows it', () => {
    const { stored, edit, save, deleted, deletion } = visit
    const accessState = resetChannelAccess(storedChannelAccess(stored), false)
    const saveBody = buildChannelSaveBody({
      stored,
      draft: { ...createCommunicationChannelDraft(stored), ...edit },
      access: accessAfterAcceptedSave(accessState),
      accessChange: buildAccessChange(accessState),
    })
    // As the request carries it: JSON has no undefined values.
    expect(JSON.parse(JSON.stringify(saveBody))).toStrictEqual(save.body)

    const answered = storedChannelOfAnswer(save.answer.body)!
    const deletionBody = buildConversationDeletionBody({
      stored: answered,
      draft: draftWithoutConversation(createCommunicationChannelDraft(answered), deleted),
      access: storedChannelAccess(answered),
      conversation: deleted,
    })
    expect(JSON.parse(JSON.stringify(deletionBody))).toStrictEqual(deletion.body)
  })
})
