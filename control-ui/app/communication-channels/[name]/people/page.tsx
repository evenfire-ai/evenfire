'use client'

import { useEffect, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { AuthGate } from '@components/AuthGate'
import { DetailPageShell } from '@components/DetailPageShell'
import { LinkedPeopleTable } from '@components/ExternalChannelPeople/LinkedPeopleTable'
import { UnlinkedSendersTable } from '@components/ExternalChannelPeople/UnlinkedSendersTable'
import type {
  LinkedPeopleTableProps,
  ReadState,
  UnlinkedSendersTableProps,
} from '@components/ExternalChannelPeople/types'
import { IconBroadcast } from '@components/Sidebar/icons'
import { CONTROL_ROUTES } from '@constants/routes'
import { isSilentApiError } from '@lib/api'
import { communicationChannelProviderLabel } from '@lib/communicationChannelProviders'
import {
  type CommunicationChannelItem,
  configuredCommunicationChannelProviders,
} from '@lib/communicationChannels'
import {
  getExternalChannel,
  getExternalChannelLinkedPeople,
  getExternalChannelUnlinkedSenders,
} from '@lib/externalChannelPeople'

export default function ExternalChannelPeoplePage() {
  const router = useRouter()
  const params = useParams<{ name: string }>()
  const name = decodeURIComponent(params?.name ?? '')
  const [channel, setChannel] = useState<ReadState<CommunicationChannelItem>>({ status: 'loading' })
  const [linkedPeople, setLinkedPeople] = useState<LinkedPeopleTableProps['state']>({
    status: 'loading',
  })
  const [senders, setSenders] = useState<UnlinkedSendersTableProps['state']>({ status: 'loading' })

  // Only the reads of the last run are shown: the cleanup drops the answers and
  // the errors of an earlier run, for this channel or for another one.
  useEffect(() => {
    const controller = new AbortController()

    async function show<T>(read: Promise<T>, setState: (state: ReadState<T>) => void) {
      setState({ status: 'loading' })
      try {
        const value = await read
        if (!controller.signal.aborted) setState({ status: 'loaded', value })
      } catch (error) {
        // A silent error is an expired session: the app is already redirecting.
        if (controller.signal.aborted || isSilentApiError(error)) return
        setState({
          status: 'failed',
          message: error instanceof Error ? error.message : 'The request failed.',
        })
      }
    }

    void show(getExternalChannel(name, controller.signal), setChannel)
    void show(getExternalChannelLinkedPeople(name, controller.signal), setLinkedPeople)
    void show(getExternalChannelUnlinkedSenders(name, controller.signal), setSenders)
    return () => controller.abort()
  }, [name])

  return (
    <AuthGate>
      <DetailPageShell
        icon={<IconBroadcast />}
        title={name}
        titleActions={
          channel.status === 'loaded'
            ? configuredCommunicationChannelProviders(channel.value).map(provider => (
                <span key={provider} className="cu-chip">
                  {communicationChannelProviderLabel(provider)}
                </span>
              ))
            : null
        }
        subtitle={
          channel.status === 'loaded' ? `Agent: ${channel.value.spec?.hostRef || '-'}` : null
        }
        error={
          channel.status === 'failed'
            ? `Could not load the channel details: ${channel.message}`
            : undefined
        }
        backLabel="Back to channels"
        onBack={() => router.push(CONTROL_ROUTES.externalChannels.root)}
        contentMode="plain"
      >
        <LinkedPeopleTable state={linkedPeople} />
        <UnlinkedSendersTable state={senders} />
      </DetailPageShell>
    </AuthGate>
  )
}
