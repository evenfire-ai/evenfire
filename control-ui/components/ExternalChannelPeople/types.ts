import type { CommunicationChannelProvider } from '@lib/communicationChannelProviders'
import type {
  ExternalChannelLinkedPerson,
  ExternalChannelPeopleList,
  ExternalChannelUnlinkedSender,
} from '@lib/externalChannelPeople'

/** One of the two reads of the page, as its table shows it. */
export type PeopleReadState<T> =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'loaded'; list: ExternalChannelPeopleList<T> }

export type LinkedPeopleTableProps = {
  state: PeopleReadState<ExternalChannelLinkedPerson>
}

export type UnlinkedSendersTableProps = {
  state: PeopleReadState<ExternalChannelUnlinkedSender>
}

export type ProviderAccountRow = {
  medium: CommunicationChannelProvider
  providerAccountId: string
}
