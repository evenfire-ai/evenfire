import type { ReactNode } from 'react'
import type { CommunicationChannelProvider } from '@lib/communicationChannelProviders'
import type {
  ExternalChannelLinkedPerson,
  ExternalChannelPeopleList,
  ExternalChannelUnlinkedSender,
} from '@lib/externalChannelPeople'

/**
 * One read of the page, as the part of the page that it fills shows it.
 * `notFound`: the read answered 404.
 */
export type ReadState<T> =
  | { status: 'loading' }
  | { status: 'failed'; message: string; notFound: boolean }
  | { status: 'loaded'; value: T }

export type LinkedPeopleTableProps = {
  state: ReadState<ExternalChannelPeopleList<ExternalChannelLinkedPerson>>
}

export type UnlinkedSendersTableProps = {
  state: ReadState<ExternalChannelPeopleList<ExternalChannelUnlinkedSender>>
  /** Shown above the table: why senders may be missing from it. */
  notice: ReactNode
}

export type ProviderAccountRow = {
  medium: CommunicationChannelProvider
  providerWorkspaceId: string | null
  providerAccountId: string
}
