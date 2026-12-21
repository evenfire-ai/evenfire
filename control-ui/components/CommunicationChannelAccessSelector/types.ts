import type { Dispatch, SetStateAction } from 'react'
import type { HostResource } from '@lib/api'
import type { ChannelAccessState, ChannelAccessSubject } from '@lib/communicationChannelAccess'
import type { CommunicationChannelProvider } from '@lib/communicationChannelProviders'

export type AccessDirectoryEntry = {
  label: string
  description?: string
  /** The person was removed from Evenfire. Only a stored entry can name one. */
  retired?: boolean
}

/** The people and teams that hold the selected agent directly. */
export type AgentHolders =
  | { status: 'loading' }
  | { status: 'failed' }
  | {
      status: 'ready'
      users: string[]
      teams: string[]
      /** Absent when control-api is older than the count. */
      membersWithoutAgent?: number
    }

export type ChannelAccessEditor = {
  access: ChannelAccessState
  setAccess: Dispatch<SetStateAction<ChannelAccessState>>
  holders: AgentHolders
  /**
   * Loads the holders again if their load failed. The page calls it when another
   * read of them succeeded. The failure stays on screen until this load succeeds.
   */
  retryFailedHolders: () => void
  /** False while the access step waits for the holders or for a list to start. */
  ready: boolean
  directory: Record<ChannelAccessSubject, Record<string, AccessDirectoryEntry>>
  /** Everyone the picker offers besides the holders and the entries of the list. */
  candidates: Record<ChannelAccessSubject, string[]>
  directoryError: string
  searchMembers: (query: string) => void
  nameOf: (subject: ChannelAccessSubject, id: string) => string
}

export type CommunicationChannelAccessSelectorProps = {
  editor: ChannelAccessEditor
  /** The agent's Host, when the page has it: its approval settings are shown. */
  agentHost?: HostResource
  disabled: boolean
  provider: CommunicationChannelProvider
}

export type OpenChannelNoticesProps = { editor: ChannelAccessEditor }

export type AccessListProps = { editor: ChannelAccessEditor; disabled: boolean }

export type CommunicationChannelAccessTab = 'members' | 'teams'
