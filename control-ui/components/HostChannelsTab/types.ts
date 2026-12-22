import type { ReactNode } from 'react'

export type HostChannelsTabProps = {
  hostName: string
  onActionsChange?: (actions: ReactNode) => void
}
