'use client'

import { useEffect, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { AuthGate } from '@components/AuthGate'
import { DetailPageShell } from '@components/DetailPageShell'
import { LinkedPeopleTable } from '@components/ExternalChannelPeople/LinkedPeopleTable'
import { UnlinkedSendersTable } from '@components/ExternalChannelPeople/UnlinkedSendersTable'
import type { PeopleReadState } from '@components/ExternalChannelPeople/types'
import { IconBroadcast } from '@components/Sidebar/icons'
import { CONTROL_ROUTES } from '@constants/routes'
import { isSilentApiError } from '@lib/api'
import {
  type ExternalChannelLinkedPerson,
  type ExternalChannelPeopleList,
  type ExternalChannelUnlinkedSender,
  getExternalChannelLinkedPeople,
  getExternalChannelUnlinkedSenders,
} from '@lib/externalChannelPeople'

export default function ExternalChannelPeoplePage() {
  const router = useRouter()
  const params = useParams<{ name: string }>()
  const name = decodeURIComponent(params?.name ?? '')
  const [linkedPeople, setLinkedPeople] = useState<PeopleReadState<ExternalChannelLinkedPerson>>({
    status: 'loading',
  })
  const [senders, setSenders] = useState<PeopleReadState<ExternalChannelUnlinkedSender>>({
    status: 'loading',
  })

  // Only the reads of the last run are shown: the cleanup drops the answers and
  // the errors of an earlier run, for this channel or for another one.
  useEffect(() => {
    const controller = new AbortController()

    async function show<T>(
      read: Promise<ExternalChannelPeopleList<T>>,
      setState: (state: PeopleReadState<T>) => void
    ) {
      setState({ status: 'loading' })
      try {
        const list = await read
        if (!controller.signal.aborted) setState({ status: 'loaded', list })
      } catch (error) {
        // A silent error is an expired session: the app is already redirecting.
        if (controller.signal.aborted || isSilentApiError(error)) return
        setState({
          status: 'failed',
          message: error instanceof Error ? error.message : 'The request failed.',
        })
      }
    }

    void show(getExternalChannelLinkedPeople(name, controller.signal), setLinkedPeople)
    void show(getExternalChannelUnlinkedSenders(name, controller.signal), setSenders)
    return () => controller.abort()
  }, [name])

  return (
    <AuthGate>
      <DetailPageShell
        icon={<IconBroadcast />}
        title={name}
        subtitle="Who is linked in this channel, and which senders are not."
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
