'use client'

import { useEffect, useRef, useState } from 'react'
import type { OnboardingMailKey } from '../administratorErrors'
import {
  describeOnboardingMailError,
  keepOnboardingMailKey,
  mayHaveSentOnboardingMail,
} from '../administratorErrors'
import { sendOnboardingEmail } from '../administrators'
import { isSilentApiError, newRequestId } from '../api'
import { getReadRequestPrincipal } from '../readRequestCache'
import { emitRootToast } from '../rootToast'

/** An administrator as the page shows them. */
export type OnboardingMailTarget = { userId: string; generation: string; email: string }

export type OnboardingMailFailure = { target: OnboardingMailTarget; code: unknown; text: string }

export type OnboardingMailState = {
  /** The id of the person whose mail is on its way. One at a time. */
  sendingTo: string | null
  /** Why the last one failed, until the next attempt. */
  failure: OnboardingMailFailure | null
  /**
   * True when it was sent. A failure is in `failure`. Once the page was left, the result is a
   * toast, and this is false.
   */
  send: (target: OnboardingMailTarget) => Promise<boolean>
}

export const onboardingMailSent = (email: string) => `Email about admin access sent to ${email}.`

/** Nothing else shows this text, so it stays long enough to read it. */
const LATE_FAILURE_DURATION_MS = 15_000

/**
 * Only for the person who asked, on whichever page they are by now. The sign-in page and the
 * next person in the same tab must not see the address: signing out stops no request. That
 * leaves out an ended session too, which the page shows by itself.
 */
function emitLateToast(sender: string | undefined, ...toast: Parameters<typeof emitRootToast>) {
  if (sender && getReadRequestPrincipal()?.principalId === sender) emitRootToast(...toast)
}

/** Sends the mail that tells somebody that they are an administrator, when somebody asks for it. */
export function useOnboardingMail(onFailure?: (failure: unknown) => void): OnboardingMailState {
  const [sendingTo, setSendingTo] = useState<string | null>(null)
  const [failure, setFailure] = useState<OnboardingMailFailure | null>(null)
  // Only of mails that may be sent again, by the person and the address: the key is bound to both.
  const keys = useRef(new Map<string, OnboardingMailKey>())
  // The mails of which an earlier attempt may have gone out although it failed.
  const mayHaveArrived = useRef(new Set<string>())
  const sending = useRef(false)
  const open = useRef(true)

  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])

  async function send(target: OnboardingMailTarget): Promise<boolean> {
    if (sending.current) return false
    sending.current = true
    setSendingTo(target.userId)
    setFailure(null)
    const mail = JSON.stringify([target.userId, target.email])
    const key = keys.current.get(mail) ?? { idempotencyKey: newRequestId(), unavailable: 0 }
    keys.current.delete(mail)
    const sender = getReadRequestPrincipal()?.principalId
    try {
      await sendOnboardingEmail({
        userId: target.userId,
        observedGeneration: target.generation,
        observedEmail: target.email,
        idempotencyKey: key.idempotencyKey,
      })
      mayHaveArrived.current.delete(mail)
      if (open.current) return true
      emitLateToast(sender, onboardingMailSent(target.email), { tone: 'success' })
      return false
    } catch (error) {
      const kept = keepOnboardingMailKey(key, error)
      if (kept) keys.current.set(mail, kept)
      const text = describeOnboardingMailError(error, mayHaveArrived.current.has(mail))
      if (mayHaveSentOnboardingMail(error)) mayHaveArrived.current.add(mail)
      if (!open.current) {
        emitLateToast(sender, `${target.email}: ${text}`, {
          tone: 'error',
          durationMs: LATE_FAILURE_DURATION_MS,
        })
        return false
      }
      if (!isSilentApiError(error)) {
        const { code } = (error ?? {}) as { code?: unknown }
        setFailure({ target, code, text })
      }
      onFailure?.(error)
      return false
    } finally {
      sending.current = false
      if (open.current) setSendingTo(null)
    }
  }

  return { sendingTo, failure, send }
}
