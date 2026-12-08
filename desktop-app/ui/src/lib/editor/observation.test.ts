import { describe, expect, it } from 'vitest'
import { EditorObservationCoordinator } from './observation'

function started(coordinator: EditorObservationCoordinator) {
  const admission = coordinator.begin()
  if (admission.kind !== 'started') throw new Error('expected an admitted observation')
  return admission.owner
}

function pending(coordinator: EditorObservationCoordinator, owner: ReturnType<typeof started>) {
  const result = coordinator.settle(owner)
  expect(result.released).toBe(true)
  if (!result.followUp) throw new Error('expected pending follow-up')
  return result.followUp
}

describe('per-entry joined observations', () => {
  it('joins current work and atomically claims a later distinct trigger', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    expect(coordinator.noteTrigger(1)).toBe(true)
    expect(coordinator.noteTrigger(1)).toBe(false)
    expect(coordinator.begin()).toEqual({ kind: 'joined', owner: first })
    expect(coordinator.noteTrigger(2)).toBe(true)
    const demand = pending(coordinator, first)
    const next = coordinator.claimFollowUp(demand)
    expect(next.kind).toBe('started')
    if (next.kind !== 'started') throw new Error('expected follow-up start')
    expect(coordinator.claimFollowUp(demand)).toEqual({ kind: 'unavailable' })
    expect(coordinator.settle(next.owner)).toEqual({ released: true, followUp: null })
  })

  it('covers a newer trigger received after settlement with one claimed follow-up', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    expect(coordinator.noteTrigger(1)).toBe(true)
    const held = pending(coordinator, first)
    expect(coordinator.noteTrigger(2)).toBe(true)
    const next = coordinator.claimFollowUp(held)
    expect(next.kind).toBe('started')
    if (next.kind !== 'started') throw new Error('expected follow-up start')
    expect(coordinator.settle(next.owner)).toEqual({ released: true, followUp: null })
    expect(coordinator.claimFollowUp(held)).toEqual({ kind: 'unavailable' })
  })

  it('keeps a delivery arriving after a follow-up starts and rejects stale settlement', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    coordinator.noteTrigger(1)
    const demand = pending(coordinator, first)
    const next = coordinator.claimFollowUp(demand)
    if (next.kind !== 'started') throw new Error('expected follow-up start')
    expect(coordinator.noteTrigger(2)).toBe(true)
    expect(coordinator.settle(first)).toEqual({ released: false, followUp: null })
    expect(coordinator.isCurrent(next.owner)).toBe(true)
    const later = pending(coordinator, next.owner)
    const third = coordinator.claimFollowUp(later)
    if (third.kind !== 'started') throw new Error('expected later start')
    expect(coordinator.settle(third.owner)).toEqual({ released: true, followUp: null })
  })

  it('drops unstarted demand on detach while letting bounded owned work settle offscreen', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    coordinator.noteTrigger(1)
    coordinator.detach()
    expect(coordinator.begin()).toEqual({ kind: 'unavailable' })
    expect(coordinator.noteTrigger(2)).toBe(false)
    expect(coordinator.isCurrent(first)).toBe(true)
    expect(coordinator.settle(first)).toEqual({ released: true, followUp: null })
    coordinator.attach()
    const second = started(coordinator)
    expect(coordinator.settle(second)).toEqual({ released: true, followUp: null })
  })

  it('joins a still-current offscreen read after reattach and retains a later delivery', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    coordinator.detach()
    coordinator.attach()
    expect(coordinator.begin()).toEqual({ kind: 'joined', owner: first })
    expect(coordinator.noteTrigger(1)).toBe(true)
    const next = coordinator.claimFollowUp(pending(coordinator, first))
    expect(next.kind).toBe('started')
  })

  it('fences an old owner and cannot let its late result release replacement work', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    coordinator.noteTrigger(1)
    coordinator.fence()
    const second = started(coordinator)
    expect(coordinator.isCurrent(first)).toBe(false)
    expect(coordinator.settle(first)).toEqual({ released: false, followUp: null })
    expect(coordinator.isCurrent(second)).toBe(true)
    expect(coordinator.settle(second)).toEqual({ released: true, followUp: null })
  })

  it('permanently fences owner, triggers and attachment after disposal', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    coordinator.dispose()
    coordinator.attach()
    expect(coordinator.isCurrent(first)).toBe(false)
    expect(coordinator.settle(first)).toEqual({ released: false, followUp: null })
    expect(coordinator.noteTrigger(1)).toBe(false)
    expect(coordinator.begin()).toEqual({ kind: 'unavailable' })
  })

  it('does not start a held follow-up after detach and reattach', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    coordinator.noteTrigger(1)
    const held = pending(coordinator, first)
    coordinator.detach()
    coordinator.attach()
    expect(coordinator.claimFollowUp(held)).toEqual({ kind: 'unavailable' })
  })

  it('does not start a held follow-up after an authority fence', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    coordinator.noteTrigger(1)
    const held = pending(coordinator, first)
    coordinator.fence()
    expect(coordinator.claimFollowUp(held)).toEqual({ kind: 'unavailable' })
  })

  it('does not start a held follow-up after a newer observation already covered it', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    coordinator.noteTrigger(1)
    const held = pending(coordinator, first)
    coordinator.noteTrigger(2)
    const second = started(coordinator)
    expect(coordinator.settle(second)).toEqual({ released: true, followUp: null })
    expect(coordinator.claimFollowUp(held)).toEqual({ kind: 'unavailable' })
  })

  it('accepts only increasing safe trigger sequences and never starts transport itself', () => {
    const coordinator = new EditorObservationCoordinator()
    expect(coordinator.noteTrigger(4)).toBe(true)
    expect(coordinator.noteTrigger(3)).toBe(false)
    expect(coordinator.noteTrigger(Number.NaN)).toBe(false)
    expect(coordinator.noteTrigger(Number.MAX_SAFE_INTEGER + 1)).toBe(false)
    const first = started(coordinator)
    expect(coordinator.settle(first)).toEqual({ released: true, followUp: null })
  })

  it('cancels dependent verification demand without erasing an independent watch follow-up', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    const demand = coordinator.requestDependentFollowUp()
    if (!demand) throw new Error('expected dependent demand')
    expect(coordinator.noteTrigger(1)).toBe(true)
    expect(coordinator.cancelDependentFollowUp(demand)).toBe(true)
    const followUp = pending(coordinator, first)
    expect(coordinator.hasWatchFollowUp(followUp)).toBe(true)
    const next = coordinator.claimFollowUp(followUp)
    expect(next.kind).toBe('started')
  })

  it('drops only the exact canceled dependent demand and prevents an obsolete claim', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    const old = coordinator.requestDependentFollowUp()!
    expect(coordinator.cancelDependentFollowUp(old)).toBe(true)
    const current = coordinator.requestDependentFollowUp()!
    expect(coordinator.cancelDependentFollowUp(old)).toBe(false)
    const followUp = pending(coordinator, first)
    expect(coordinator.hasWatchFollowUp(followUp)).toBe(false)
    expect(coordinator.cancelDependentFollowUp(current)).toBe(true)
    expect(coordinator.claimFollowUp(followUp)).toEqual({ kind: 'unavailable' })
  })

  it('fences dependent demand when detached or replaced by an independently started read', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    const demand = coordinator.requestDependentFollowUp()!
    const followUp = pending(coordinator, first)
    const independent = started(coordinator)
    expect(coordinator.cancelDependentFollowUp(demand)).toBe(false)
    expect(coordinator.claimFollowUp(followUp)).toEqual({ kind: 'unavailable' })
    expect(coordinator.settle(independent).released).toBe(true)
    const next = started(coordinator)
    const later = coordinator.requestDependentFollowUp()!
    coordinator.detach()
    coordinator.attach()
    expect(coordinator.cancelDependentFollowUp(later)).toBe(false)
    expect(coordinator.settle(next)).toEqual({ released: true, followUp: null })
  })

  it.each(['fence', 'dispose'] as const)('invalidates dependent demand after %s', action => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    const demand = coordinator.requestDependentFollowUp()!
    const followUp = pending(coordinator, first)
    coordinator[action]()
    expect(coordinator.cancelDependentFollowUp(demand)).toBe(false)
    expect(coordinator.hasWatchFollowUp(followUp)).toBe(false)
    expect(coordinator.claimFollowUp(followUp)).toEqual({ kind: 'unavailable' })
  })

  it('retains an already offered watch follow-up when dependent demand is canceled', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    const demand = coordinator.requestDependentFollowUp()!
    expect(coordinator.noteTrigger(1)).toBe(true)
    const followUp = pending(coordinator, first)
    expect(coordinator.cancelDependentFollowUp(demand)).toBe(true)
    expect(coordinator.hasWatchFollowUp(followUp)).toBe(true)
    expect(coordinator.claimFollowUp(followUp).kind).toBe('started')
  })

  it('keeps a newer watch trigger when a reentrant start covers the prior demands', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    const dependent = coordinator.requestDependentFollowUp()!
    expect(coordinator.noteTrigger(1)).toBe(true)
    const oldFollowUp = pending(coordinator, first)
    const reentrant = started(coordinator)
    expect(coordinator.cancelDependentFollowUp(dependent)).toBe(false)
    expect(coordinator.claimFollowUp(oldFollowUp)).toEqual({ kind: 'unavailable' })
    expect(coordinator.noteTrigger(2)).toBe(true)
    const newerFollowUp = pending(coordinator, reentrant)
    expect(coordinator.hasWatchFollowUp(newerFollowUp)).toBe(true)
    expect(coordinator.claimFollowUp(newerFollowUp).kind).toBe('started')
  })

  it('reports independent demand when a reentrant start consumes an offered watch follow-up', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    coordinator.requestDependentFollowUp()
    coordinator.noteTrigger(1)
    const offered = pending(coordinator, first)
    const reentrant = coordinator.begin()
    expect(reentrant.kind).toBe('started')
    if (reentrant.kind !== 'started') throw new Error('expected start')
    expect(reentrant.coversWatchDemand).toBe(true)
    expect(coordinator.claimFollowUp(offered)).toEqual({ kind: 'unavailable' })
  })

  it('reports a dependent-only offered start without inventing independent demand', () => {
    const coordinator = new EditorObservationCoordinator()
    const first = started(coordinator)
    coordinator.requestDependentFollowUp()
    const offered = pending(coordinator, first)
    const next = coordinator.claimFollowUp(offered)
    expect(next.kind).toBe('started')
    if (next.kind !== 'started') throw new Error('expected start')
    expect(next.coversWatchDemand).toBe(false)
  })
})
