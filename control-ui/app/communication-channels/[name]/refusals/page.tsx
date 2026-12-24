'use client'

import { useParams } from 'next/navigation'
import { AuthGate } from '@components/AuthGate'
import { ExternalChannelRefusalsPage } from '@components/ExternalChannelRefusals'

export default function CommunicationChannelRefusalsPage() {
  const params = useParams<{ name: string }>()
  const name = decodeURIComponent(params?.name ?? '')

  return (
    <AuthGate>
      <ExternalChannelRefusalsPage name={name} />
    </AuthGate>
  )
}
