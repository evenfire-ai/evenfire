import { useSyncExternalStore } from 'react'

/** The forms whose answer may replace or delete the session cookie. */
export type SessionForm = 'sign-in' | 'accept' | 'password'

// Of the page and not of a component: going to another route and back mounts the form again, and
// its first submit may still be on its way.
let sending: SessionForm | null = null
const listeners = new Set<() => void>()

function setSending(form: SessionForm | null): void {
  sending = form
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** The form that is waiting for its answer. */
export function pendingSessionForm(): SessionForm | null {
  return sending
}

export function usePendingSessionForm(): SessionForm | null {
  return useSyncExternalStore(subscribe, pendingSessionForm, () => null)
}

/** Runs `send`, unless one of these forms is still waiting: two answers would fight for the cookie. */
export async function submitSessionForm(
  form: SessionForm,
  send: () => Promise<void>
): Promise<void> {
  if (sending) return
  setSending(form)
  try {
    await send()
  } finally {
    setSending(null)
  }
}

/** As loading the page again does. For the tests. */
export function resetSessionForms(): void {
  setSending(null)
}
