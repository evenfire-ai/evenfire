import type { CommunicationChannelCRD } from './types'

/**
 * Throws on the first invalid Telegram, email or Teams entry. The stored Slack
 * entries (`spec.slack[]`) are not checked: they cannot stop a channel.
 */
export function validateCommunicationChannelConfig(channelCRD: CommunicationChannelCRD): void {
  const { spec, name } = channelCRD

  if (spec.telegram) {
    for (let i = 0; i < spec.telegram.length; i++) {
      const group = spec.telegram[i]
      const label = `Telegram group[${i}] in channel "${name}"`

      if (!group.channelId || group.channelId.trim() === '') {
        throw new Error(`Invalid ${label}: channelId cannot be empty.`)
      }
      if (
        group.chatType &&
        group.chatType !== 'private' &&
        group.chatType !== 'group' &&
        group.chatType !== 'supergroup'
      ) {
        throw new Error(`Invalid ${label}: chatType must be private, group, or supergroup.`)
      }
      const emptyUserIds = (group.userIds ?? []).filter(id => !id || id.trim() === '')
      if (emptyUserIds.length > 0) {
        throw new Error(`Invalid ${label}: userIds contains empty values.`)
      }
    }
  }

  if (spec.email) {
    for (let i = 0; i < spec.email.length; i++) {
      const group = spec.email[i]
      const label = `Email group[${i}] in channel "${name}"`

      if (!group.channelId || group.channelId.trim() === '') {
        throw new Error(`Invalid ${label}: channelId cannot be empty.`)
      }
      if (!group.emails || group.emails.length === 0) {
        throw new Error(`Invalid ${label}: emails cannot be empty.`)
      }
      const emptyEmails = group.emails.filter(e => !e || e.trim() === '')
      if (emptyEmails.length > 0) {
        throw new Error(`Invalid ${label}: emails contains empty values.`)
      }
    }
  }

  if (spec.teams) {
    for (let i = 0; i < spec.teams.length; i++) {
      const group = spec.teams[i]
      const label = `Teams group[${i}] in channel "${name}"`

      if (!group.channelId || group.channelId.trim() === '') {
        throw new Error(`Invalid ${label}: channelId cannot be empty.`)
      }
      if (!group.tenantId || group.tenantId.trim() === '') {
        throw new Error(`Invalid ${label}: tenantId cannot be empty.`)
      }
      const emptyUserIds = (group.userIds ?? []).filter(id => !id || id.trim() === '')
      if (emptyUserIds.length > 0) {
        throw new Error(`Invalid ${label}: userIds contains empty values.`)
      }
    }
  }
}
