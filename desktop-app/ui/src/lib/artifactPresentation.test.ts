import { expect, it, vi } from 'vitest'
import { ArtifactPresentationOwner } from './artifactPresentation'

it('retains one current open source and failure across a consumer remount', () => {
  const owner = new ArtifactPresentationOwner()
  const claim = owner.open('message', 'host', 'report.md')
  const source = owner.accept(owner.beginRead(claim)!, 'private source')!
  expect(owner.fail(source)).toBe(true)
  expect(owner.current('message', 'host', 'report.md')).toMatchObject({
    claim,
    source: 'private source',
    failed: true,
  })
  expect(owner.current('other-message', 'host', 'report.md')).toBeNull()
  expect(owner.accept(owner.beginRead(claim)!, 'private source')).toBe(source)
})

it('rejects old results and failure reports after hide, reopen or retirement', () => {
  const owner = new ArtifactPresentationOwner()
  const old = owner.open('message', 'host', 'report.md')
  const request = owner.beginRead(old)!
  const first = owner.accept(request, 'first')!
  expect(owner.hide(old)).toBe(true)
  const next = owner.open('message', 'host', 'report.md')
  expect(next).not.toBe(old)
  expect(owner.accept(request, 'obsolete')).toBeNull()
  expect(owner.fail(first)).toBe(false)
  const second = owner.accept(owner.beginRead(next)!, 'second')!
  expect(owner.fail(second)).toBe(true)
  owner.dispose()
  expect(owner.current('message', 'host', 'report.md')).toBeNull()
  expect(owner.beginRead(next)).toBeNull()
})

it('rejects older overlapping reads and an obsolete failure after source A-B-A', () => {
  const owner = new ArtifactPresentationOwner()
  const claim = owner.open('message', 'host', 'report.md')
  const oldRead = owner.beginRead(claim)!
  const newRead = owner.beginRead(claim)!
  const firstA = owner.accept(newRead, 'A')!
  expect(owner.accept(oldRead, 'old')).toBeNull()
  expect(owner.accept(owner.beginRead(claim)!, 'B')).not.toBeNull()
  const secondA = owner.accept(owner.beginRead(claim)!, 'A')!
  expect(secondA).not.toBe(firstA)
  expect(owner.fail(firstA)).toBe(false)
  expect(owner.fail(secondA)).toBe(true)
})

it('retires one removed message without affecting another live message or artifact', () => {
  const owner = new ArtifactPresentationOwner()
  const removed = owner.open('removed', 'host', 'one.md')
  const sibling = owner.open('live', 'host', 'one.md')
  const siblingFile = owner.open('live', 'host', 'two.md')
  const oldRead = owner.beginRead(removed)!
  const accepted = owner.accept(owner.beginRead(sibling)!, 'live')!
  expect(owner.accept(owner.beginRead(siblingFile)!, 'other')).not.toBeNull()
  owner.retireMessage('removed')
  expect(owner.accept(oldRead, 'late')).toBeNull()
  expect(owner.current('removed', 'host', 'one.md')).toBeNull()
  expect(owner.fail(accepted)).toBe(true)
  expect(owner.current('live', 'host', 'two.md')?.source).toBe('other')
})

it('notifies other consumers after a reentrant or throwing listener', () => {
  const owner = new ArtifactPresentationOwner()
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
  expect(() => owner.open('message', 'host', 'file.md')).toThrow('fixture listener failure')
  expect(calls).toBe(1)
  expect(healthy).toHaveBeenCalledOnce()
  expect(owner.current('message', 'host', 'file.md')).not.toBeNull()
})
