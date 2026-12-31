'use client'

import type { ReactNode } from 'react'
import { useAuth } from '@components/AuthContext'

/**
 * For whoever opens an address below /members without the entry in the sidebar, which an
 * administrator does not have.
 */
export default function MembersLayout({ children }: { children: ReactNode }) {
  const { authState } = useAuth()
  if (!authState.me?.isAdministrator) return <>{children}</>

  return (
    <div className="profile-page profile-page--members">
      <h1 className="page-title">Members</h1>
      <div className="message message--plain">
        You are an administrator. Manage teams and members in Control UI.
      </div>
    </div>
  )
}
