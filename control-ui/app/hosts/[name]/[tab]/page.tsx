import { notFound } from 'next/navigation'
import { HOST_TAB_SLUGS } from '@constants/hostDetails'
import HostDetailsPage from '../page'

interface HostTabPageProps {
  params: Promise<{ tab: string }>
}

export default async function HostTabPage({ params }: HostTabPageProps) {
  const { tab } = await params
  if (!Object.values(HOST_TAB_SLUGS).includes(tab)) notFound()

  return <HostDetailsPage />
}
