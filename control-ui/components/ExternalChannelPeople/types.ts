import type { CommunicationChannelProvider } from '@lib/communicationChannelProviders'
import type {
  ExternalChannelLinkedPerson,
  ExternalChannelPeopleList,
  ExternalChannelUnlinkedSender,
} from '@lib/externalChannelPeople'

/** One read of the page, as the part of the page that it fills shows it. */
export type ReadState<T> =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'loaded'; value: T }

export type LinkedPeopleTableProps = {
  state: ReadState<ExternalChannelPeopleList<ExternalChannelLinkedPerson>>
}

export type UnlinkedSendersTableProps = {
  state: ReadState<ExternalChannelPeopleList<ExternalChannelUnlinkedSender>>
}

export type ProviderAccountRow = {
  medium: CommunicationChannelProvider
  providerWorkspaceId: string | null
  providerAccountId: string
}
