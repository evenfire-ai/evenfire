'use client'

import { useEffect, useRef, useState } from 'react'
import { ConfirmationDialog } from '@clerum/frontend-components'
import { useToast } from '@components/Toast'
import { describeAdministratorError, describeReadError } from '@lib/administratorErrors'
import { getOperatorLink, reactivateOperatorLink, revokeOperatorLink } from '@lib/administrators'
import type { OperatorLink } from '@lib/administrators.types'
import { isSilentApiError } from '@lib/api'
import { saysIdentityCapabilitiesChanged } from '@lib/identityCapabilities'
import { describeLinkOwner } from '@lib/operatorLink'
import type { OperatorLinkDialogProps, OperatorLinkTarget } from './types'

const ALREADY_REVOKED = 'Desktop EvenDrive operator access was already revoked.'

const TEXTS = {
  revoke: {
    title: 'Revoke Desktop EvenDrive operator access',
    question: 'Revoke Desktop EvenDrive operator access for',
    consequence: 'The account, its password and access to Control UI stay as they are.',
    confirmLabel: 'Revoke access',
    tone: 'error',
    done: 'Desktop EvenDrive operator access revoked.',
  },
  reactivate: {
    title: 'Reactivate Desktop EvenDrive operator access',
    question: 'Reactivate Desktop EvenDrive operator access for',
    consequence:
      'This creates a new audited link generation and changes no password and no other access.',
    confirmLabel: 'Reactivate access',
    tone: 'info',
    done: 'Desktop EvenDrive operator access reactivated.',
  },
} as const

/** Why the change cannot be made with the link as it is, or null. */
function obstacle(change: OperatorLinkTarget['change'], link: OperatorLink): string | null {
  if (change === 'revoke') {
    return link.gfsOperatorLinkStatus === 'active' ? null : 'This link is already revoked.'
  }
  if (link.gfsOperatorLinkStatus === 'active') return 'This link is already active.'
  return link.predecessorId ? null : 'There is no earlier link that could be reactivated.'
}

function OperatorLinkConfirmation({
  target,
  administrators,
  onClose,
  onChanged,
  onModeChanged,
}: OperatorLinkDialogProps & { target: OperatorLinkTarget }) {
  const { administrator, change } = target
  const texts = TEXTS[change]
  const { showToast } = useToast()
  const [link, setLink] = useState<OperatorLink | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const sending = useRef(false)
  const open = useRef(true)

  function showFailure(failure: unknown, text: string) {
    if (isSilentApiError(failure)) return
    setError(text)
    if (saysIdentityCapabilitiesChanged(failure)) onModeChanged()
  }

  async function load(explanation = '') {
    try {
      const read = await getOperatorLink(administrator.id)
      if (!open.current) return
      setLink(read)
      setError(explanation)
      if (obstacle(change, read)) onChanged()
    } catch (failure) {
      if (!open.current) return
      setLink(null)
      showFailure(
        failure,
        `${explanation} ${describeReadError(failure, 'Failed to load this link')}`.trim()
      )
    }
  }

  useEffect(() => {
    open.current = true
    void load()
    return () => {
      open.current = false
    }
    // Once for each dialog: its key is the administrator and the change.
  }, [])

  async function confirm() {
    if (!link || sending.current) return
    sending.current = true
    setPending(true)
    setError('')
    try {
      const answer = await (change === 'revoke'
        ? revokeOperatorLink(link)
        : reactivateOperatorLink(link))
      if (!open.current) return
      showToast('revoked' in answer && !answer.revoked ? ALREADY_REVOKED : texts.done, {
        tone: 'success',
      })
      onChanged()
      onClose()
    } catch (failure) {
      if (!open.current) return
      const text = describeAdministratorError(failure)
      if ((failure as { code?: unknown }).code === 'link_conflict') {
        onChanged()
        await load(text)
      } else {
        showFailure(failure, text)
      }
    } finally {
      sending.current = false
      if (open.current) setPending(false)
    }
  }

  const hindered = link ? obstacle(change, link) : null
  const ofEarlierAccount = link?.parentKind === 'control_admin'
  return (
    <ConfirmationDialog
      open
      title={texts.title}
      description={
        hindered ?? (
          <>
            {texts.question} <strong>{administrator.name || administrator.email}</strong> (
            {administrator.email})? {texts.consequence}
            {change === 'reactivate' && ofEarlierAccount
              ? ' The new link names the member account instead of the earlier admin account.'
              : null}
          </>
        )
      }
      tone={texts.tone}
      confirmLabel={texts.confirmLabel}
      confirmDisabled={!link || hindered !== null}
      pending={pending}
      error={error || undefined}
      onCancel={onClose}
      onConfirm={() => void confirm()}
    >
      {link ? (
        <div className="cu-summary-list">
          <div className="cu-summary-list__row">
            <span>State</span>
            <strong>
              {link.gfsOperatorLinkStatus === 'active'
                ? describeLinkOwner(link, administrators)
                : `Revoked${link.revocationReason ? ` (${link.revocationReason})` : ''}`}
            </strong>
          </div>
          <div className="cu-summary-list__row">
            <span>Desktop user</span>
            <strong>{link.desktopUserId ?? 'None'}</strong>
          </div>
          <div className="cu-summary-list__row">
            <span>Generation</span>
            <strong>{link.generation ?? 'Unknown'}</strong>
          </div>
        </div>
      ) : null}
    </ConfirmationDialog>
  )
}

/** Asks before the link of an administrator is revoked or reactivated, for unified accounts. */
export function OperatorLinkDialog(props: OperatorLinkDialogProps) {
  const { target } = props
  if (!target) return null
  return (
    <OperatorLinkConfirmation
      key={`${target.change}:${target.administrator.id}`}
      {...props}
      target={target}
    />
  )
}
