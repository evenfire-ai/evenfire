'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { AuthGate } from '@components/AuthGate'
import { CommunicationChannelsTable } from '@components/CommunicationChannelsTable'
import { DashboardLayout } from '@components/DashboardLayout'
import { CONTROL_ROUTES } from '@constants/routes'
import { apiGet, isSilentApiError } from '@lib/api'
import type { CommunicationChannelProvider } from '@lib/communicationChannelProviders'
import type { CommunicationChannelItem } from '@lib/communicationChannels'
import type { CommunicationChannelsContentProps } from './types'

export function CommunicationChannelsContent({
  provider = 'telegram',
}: CommunicationChannelsContentProps) {
  const router = useRouter()
  const [channels, setChannels] = useState<CommunicationChannelItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // Only the newest list read may write state: a poll that lands after a later
  // reload (for example the one a delete triggers) would bring back old rows.
  const listRequestId = useRef(0)
  const listReadsPending = useRef(0)

  // Reads the list without touching `loading`, so the periodic status poll
  // neither shows the skeleton nor spins and disables the reload button. The
  // poll passes a signal: `apiGet` shares an in-flight read only between reads
  // without one, so a reload after a delete never gets a poll's older answer.
  const refreshChannels = useCallback(async (signal?: AbortSignal) => {
    const id = ++listRequestId.current
    listReadsPending.current += 1
    try {
      const channelsResponse = (await apiGet(
        '/api/v1/admin/communication-channels',
        {},
        { signal }
      )) as {
        items?: CommunicationChannelItem[]
      }
      if (id !== listRequestId.current) return
      setChannels(channelsResponse.items || [])
      setError('')
    } catch (nextError) {
      if (signal?.aborted || id !== listRequestId.current || isSilentApiError(nextError)) return
      setError(
        nextError instanceof Error ? nextError.message : 'Failed to load communication channels'
      )
    } finally {
      listReadsPending.current -= 1
    }
  }, [])

  async function loadAll() {
    setLoading(true)
    setError('')
    try {
      await refreshChannels()
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadAll()
  }, [])

  // The credentials badge follows the status host-context-controller writes.
  // A tick that finds any list read still pending does nothing: a newer read
  // would discard the answer of that one.
  useEffect(() => {
    const controller = new AbortController()
    const id = setInterval(() => {
      if (listReadsPending.current === 0) void refreshChannels(controller.signal)
    }, 10_000)
    return () => {
      clearInterval(id)
      controller.abort()
    }
  }, [refreshChannels])

  function copyChannel(name: string, provider: CommunicationChannelProvider) {
    const params = new URLSearchParams({
      copyFrom: name,
      provider,
    })
    router.push(CONTROL_ROUTES.externalChannels.new(Object.fromEntries(params)))
  }

  return (
    <AuthGate>
      <DashboardLayout>
        {error ? <div className="cu-banner cu-banner--error">{error}</div> : null}
        <CommunicationChannelsTable
          items={channels}
          provider={provider}
          onChanged={loadAll}
          loading={loading}
          onRefresh={loadAll}
          refreshing={loading}
          onCreateChannel={() => router.push(CONTROL_ROUTES.externalChannels.new({ provider }))}
          onCopyChannel={copyChannel}
          onOpenChannel={name => router.push(CONTROL_ROUTES.externalChannels.edit(name))}
          onOpenRefusals={name => router.push(CONTROL_ROUTES.externalChannels.refusals(name))}
        />
      </DashboardLayout>
    </AuthGate>
  )
}
