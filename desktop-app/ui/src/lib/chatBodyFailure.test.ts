import { expect, it, vi } from 'vitest'
import { ChatBodyFailureOwner } from './chatBodyFailure'

it('rejects a stale committed body candidate after a newer message source', () => {
  const owner = new ChatBodyFailureOwner(() => true)
  const first = Object.freeze({ messageId: 'message', source: 'first' })
  const replacement = Object.freeze({ messageId: 'message', source: 'replacement' })
  expect(owner.commit(first, owner.capture('message'))).toBe(true)
  const captured = owner.capture('message')
  expect(owner.commit(replacement, captured)).toBe(true)
  expect(owner.commit(first, captured)).toBe(false)
  expect(owner.fail(first)).toBe(false)
  expect(owner.current('message', 'replacement')?.receipt).toBe(replacement)
})

it('rejects a candidate whose message retired before its first commit', () => {
  const owner = new ChatBodyFailureOwner(() => true)
  const pending = Object.freeze({ messageId: 'message', source: 'old' })
  const captured = owner.capture('message')
  owner.retireMessage('message')
  expect(owner.commit(pending, captured)).toBe(false)
  expect(owner.current('message', 'old')).toBeNull()
})

it('notifies remaining boundaries when a listener throws and bounds reentrant subscriptions', () => {
  const owner = new ChatBodyFailureOwner(() => true)
  const healthy = vi.fn()
  let calls = 0
  let unsubscribe = () => {}
  const reentrant = () => {
    calls += 1
    unsubscribe()
    if (calls < 5) unsubscribe = owner.subscribe(reentrant)
  }
  unsubscribe = owner.subscribe(reentrant)
  owner.subscribe(() => {
    throw new Error('fixture listener failure')
  })
  owner.subscribe(healthy)
  const receipt = Object.freeze({ messageId: 'message', source: 'source' })
  expect(() => owner.commit(receipt, owner.capture('message'))).toThrow('fixture listener failure')
  expect(calls).toBe(1)
  expect(healthy).toHaveBeenCalledOnce()
  expect(owner.current('message', 'source')?.receipt).toBe(receipt)
})

it('visits a self-resubscribing listener only once per notification', () => {
  const owner = new ChatBodyFailureOwner(() => true)
  let calls = 0
  let unsubscribe = () => {}
  const listener = () => {
    calls += 1
    unsubscribe()
    if (calls < 5) unsubscribe = owner.subscribe(listener)
  }
  unsubscribe = owner.subscribe(listener)
  const receipt = Object.freeze({ messageId: 'message', source: 'source' })
  expect(owner.commit(receipt, owner.capture('message'))).toBe(true)
  expect(calls).toBe(1)
})
