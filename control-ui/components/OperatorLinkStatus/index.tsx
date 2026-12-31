'use client'

import { useEffect, useState } from 'react'
import { describeReadError } from '@lib/administratorErrors'
import { getOperatorLink } from '@lib/administrators'
import type { OperatorLink } from '@lib/administrators.types'
import { describeLinkOwner } from '@lib/operatorLink'
import type { OperatorLinkStatusProps } from './types'

/**
 * Whether the administrator has a Desktop user who works with their rights in EvenDrive. The
 * list only says that a link is active, so its details are read here.
 */
export function OperatorLinkStatus({ administrator, administrators }: OperatorLinkStatusProps) {
  const { id, gfsOperatorLinkStatus: status } = administrator
  const [link, setLink] = useState<OperatorLink | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    setLink(null)
    setError('')
    if (status !== 'active') return
    const controller = new AbortController()
    getOperatorLink(id, controller.signal).then(
      answer => {
        if (!controller.signal.aborted) setLink(answer)
      },
      failure => {
        if (!controller.signal.aborted) {
          setError(describeReadError(failure, 'Failed to load the details'))
        }
      }
    )
    return () => controller.abort()
    // A new list is a new object for the same administrator, and its link may be another.
  }, [administrator, id, status])

  if (status === 'none') return <>Not linked</>
  if (status === 'revoked') return <>Revoked</>
  if (error) return <>Linked, details unavailable: {error}</>
  if (!link) return <>Loading…</>
  if (link.gfsOperatorLinkStatus !== 'active') return <>Revoked</>
  return <>{describeLinkOwner(link, administrators)}</>
}
