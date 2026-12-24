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
import { SlackEmailPermissionNotice } from '@components/SlackEmailPermissionNotice'
import { useSlackEmailPermission } from '@components/SlackEmailPermissionNotice/hooks'
import { Button } from '@components/ui'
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
          notFound: (error as { status?: unknown } | null)?.status === 404,
        })
      }
    }

    void show(getExternalChannel(name, controller.signal), setChannel)
    void show(getExternalChannelLinkedPeople(name, controller.signal), setLinkedPeople)
    void show(getExternalChannelUnlinkedSenders(name, controller.signal), setSenders)
    return () => controller.abort()
  }, [name])

  const providers =
    channel.status === 'loaded' ? configuredCommunicationChannelProviders(channel.value) : []
  // Named by the loaded channel: right after `name` changes, the state still
  // holds the earlier one.
  const slackEmailPermission = useSlackEmailPermission(
    channel.status === 'loaded' && providers.includes('slack')
      ? (channel.value.metadata?.name ?? null)
      : null
  )
  const channelNotFound = channel.status === 'failed' && channel.notFound
  const backToChannels = () => router.push(CONTROL_ROUTES.externalChannels.root)

  return (
    <AuthGate>
      <DetailPageShell
        icon={<IconBroadcast />}
        title={name}
        titleActions={providers.map(provider => (
          <span key={provider} className="cu-chip">
            {communicationChannelProviderLabel(provider)}
          </span>
        ))}
        subtitle={
          channel.status === 'loaded' ? `Agent: ${channel.value.spec?.hostRef || '-'}` : null
        }
        error={
          channel.status === 'failed' && !channelNotFound
            ? `Could not load the channel details: ${channel.message}`
            : undefined
        }
        // Without the channel, the notice holds the only way back.
        backLabel={channelNotFound ? '' : 'Back to channels'}
        onBack={backToChannels}
        contentMode={channelNotFound ? 'card' : 'plain'}
      >
        {channelNotFound ? (
          <div className="cu-warning-card" role="alert">
            <strong>This channel was not found</strong>
            <span>It may have been deleted, or the link may be wrong.</span>
            <span>
              <Button type="button" size="sm" onClick={backToChannels}>
                Back to channels
              </Button>
            </span>
          </div>
        ) : (
          <>
            <LinkedPeopleTable state={linkedPeople} />
            <UnlinkedSendersTable
              state={senders}
              notice={<SlackEmailPermissionNotice {...slackEmailPermission} />}
            />
          </>
        )}
      </DetailPageShell>
    </AuthGate>
  )
}
