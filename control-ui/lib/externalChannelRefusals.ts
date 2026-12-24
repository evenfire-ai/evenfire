import { apiGet } from './api'
import type { CommunicationChannelProvider } from './communicationChannelProviders'

/** The messages one channel refused on one UTC day, for one provider and one reason. */
export type ExternalChannelRefusalDay = {
  day: string
  medium: CommunicationChannelProvider
  reason: string
  count: number
}

export type ExternalChannelRefusedMessage = {
  refusedAt: string
  medium: CommunicationChannelProvider
  /** Can be empty. */
  providerScopeId: string
  providerAccountId: string
  /** The Evenfire user who has the account now, or the one its last lookup matched. */
  user: { userId: string; name: string | null; email: string } | null
  conversationId: string
  conversationTitle: string | null
  reason: string
  /** The start of the message as the person wrote it: untrusted, shown only as plain text. */
  text: string
}

/** The answer of `GET /admin/communication-channels/:name/refused-messages`. */
export type ExternalChannelRefusals = {
  today: string
  dailyLimit: number
  days: ExternalChannelRefusalDay[]
  messages: ExternalChannelRefusedMessage[]
  more: boolean
}

export async function getExternalChannelRefusals(name: string): Promise<ExternalChannelRefusals> {
  return (await apiGet(
    `/api/v1/admin/communication-channels/${encodeURIComponent(name)}/refused-messages`
  )) as ExternalChannelRefusals
}
