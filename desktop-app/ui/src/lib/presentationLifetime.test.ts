import { describe, expect, it, vi } from 'vitest'
import { PresentationLifetime, presentationLifetimeFor } from './presentationLifetime'

const snapshot = (epoch: number, generation: number, account = 'account') => ({
  epoch,
  generation,
  account,
})

describe('document presentation lifetime', () => {
  it('reuses the local fence for one document key and isolates another', () => {
    const documentA = {} as Document
    const documentB = {} as Document
    const first = presentationLifetimeFor(documentA)
    const id = first.publish(snapshot(1, 5), first.capture())
    expect(presentationLifetimeFor(documentA).current()).toBe(id)
    expect(presentationLifetimeFor(documentB).current()).toBeNull()
    expect(presentationLifetimeFor(documentB)).not.toBe(first)
  })

  it('tracks the current presentation across replacement mounts', () => {
    const lifetime = new PresentationLifetime()
    const first = Symbol('first mount')
    const second = Symbol('second mount')
    const detachFirst = lifetime.attachPresentation(first)
    expect(lifetime.isCurrentPresentation(first)).toBe(true)
    const detachSecond = lifetime.attachPresentation(second)
    expect(lifetime.isCurrentPresentation(first)).toBe(false)
    detachFirst()
    expect(lifetime.isCurrentPresentation(second)).toBe(true)
    detachSecond()
    expect(lifetime.isCurrentPresentation(second)).toBe(false)
  })

  it('matches only the account of the current accepted lifetime', () => {
    const lifetime = new PresentationLifetime()
    expect(lifetime.matchesCurrentAccount('account-a')).toBe(false)
    expect(lifetime.publish(snapshot(1, 5, 'account-a'), lifetime.capture())).not.toBeNull()
    expect(lifetime.matchesCurrentAccount('account-a')).toBe(true)
    expect(lifetime.matchesCurrentAccount('account-b')).toBe(false)
    expect(lifetime.publish(snapshot(1, 5, 'account-b'), lifetime.capture())).toBeNull()
    expect(lifetime.matchesCurrentAccount('account-b')).toBe(false)
    lifetime.reset()
    expect(lifetime.matchesCurrentAccount('account-a')).toBe(false)
  })
  it('retains identity through same-lifetime generation changes and replaces it for a newer epoch', () => {
    const lifetime = new PresentationLifetime()
    const first = lifetime.publish(snapshot(1, 5), lifetime.capture())
    expect(first).not.toBeNull()
    expect(first?.id).toEqual(expect.any(String))
    expect(lifetime.publish(snapshot(1, 6), lifetime.capture())).toBe(first)
    const replacement = lifetime.publish(snapshot(2, 7), lifetime.capture())
    expect(replacement).not.toBeNull()
    expect(replacement).not.toBe(first)
    expect(replacement?.id).not.toBe(first?.id)
    lifetime.invalidate(6)
    expect(lifetime.current()).toBe(replacement)
    lifetime.invalidate(8)
    expect(lifetime.current()).toBeNull()
  })

  it('rejects old async publications across replacement or committed reset', () => {
    const lifetime = new PresentationLifetime()
    const first = lifetime.publish(snapshot(1, 5), lifetime.capture())
    const oldReceipt = lifetime.capture()
    const replacement = lifetime.publish(snapshot(2, 7), lifetime.capture())
    expect(lifetime.publish(snapshot(1, 8), oldReceipt)).toBeNull()
    expect(lifetime.current()).toBe(replacement)
    const beforeReset = lifetime.capture()
    lifetime.reset()
    expect(lifetime.publish(snapshot(2, 8), beforeReset)).toBeNull()
    expect(lifetime.current()).toBeNull()
    const fresh = lifetime.publish(snapshot(2, 8), lifetime.capture())
    expect(fresh).not.toBeNull()
    expect(fresh).not.toBe(first)
    expect(fresh).not.toBe(replacement)
  })

  it('rejects stale generations, invalid metadata and same-epoch account changes', () => {
    const lifetime = new PresentationLifetime()
    const current = lifetime.publish(snapshot(3, 10), lifetime.capture())
    expect(lifetime.publish(snapshot(3, 9), lifetime.capture())).toBeNull()
    expect(lifetime.publish(snapshot(2, 11), lifetime.capture())).toBeNull()
    expect(lifetime.publish(snapshot(3, 11, 'other'), lifetime.capture())).toBeNull()
    expect(lifetime.publish(snapshot(Number.NaN, 12), lifetime.capture())).toBeNull()
    expect(lifetime.current()).toBe(current)
  })

  it('fences an earlier no-owner receipt after a current unclassifiable publication', () => {
    const lifetime = new PresentationLifetime()
    const earlier = lifetime.capture()
    const later = lifetime.capture()
    expect(lifetime.publish(snapshot(NaN, 5), later)).toBeNull()
    expect(lifetime.publish(snapshot(1, 5), earlier)).toBeNull()
    expect(lifetime.current()).toBeNull()
    expect(lifetime.publish(snapshot(1, 5), lifetime.capture())).not.toBeNull()
  })

  it('ignores a demonstrably older unclassifiable projection without fencing current work', () => {
    const lifetime = new PresentationLifetime()
    const current = lifetime.publish(snapshot(4, 10), lifetime.capture())
    const pending = lifetime.capture()
    expect(
      lifetime.publish({ epoch: 3, generation: 9, account: '' }, lifetime.capture())
    ).toBeNull()
    expect(lifetime.publish(snapshot(5, 11), pending)).not.toBe(current)
  })

  it('does not let a delayed signed-out publication retire a newer accepted owner', () => {
    const lifetime = new PresentationLifetime()
    lifetime.publish(snapshot(1, 5), lifetime.capture())
    const old = lifetime.capture()
    const current = lifetime.publish(snapshot(2, 7), lifetime.capture())
    lifetime.publishSignedOut(old, 6)
    expect(lifetime.current()).toBe(current)
    lifetime.publishSignedOut(lifetime.capture(), 7)
    expect(lifetime.current()).toBeNull()
  })

  it('does not retire a current owner for a below-floor signed-out generation', () => {
    const lifetime = new PresentationLifetime()
    const current = lifetime.publish(snapshot(4, 10), lifetime.capture())
    lifetime.publishSignedOut(lifetime.capture(), 5)
    expect(lifetime.current()).toBe(current)
  })

  it.each([undefined, NaN, -1, 1.5])(
    'does not treat signed-out metadata with invalid generation %s as a lifetime end',
    generation => {
      const lifetime = new PresentationLifetime()
      const current = lifetime.publish(snapshot(1, 5), lifetime.capture())
      const oldReceipt = lifetime.capture()
      lifetime.publishSignedOut(lifetime.capture(), generation as number)
      expect(lifetime.current()).toBe(current)
      expect(lifetime.publish(snapshot(2, 6), oldReceipt)).toBeNull()
      expect(lifetime.publish(snapshot(2, 6), lifetime.capture())).not.toBeNull()
    }
  )

  it.each(['reset', 'invalidate'] as const)(
    'retains the epoch-account binding across %s',
    action => {
      const lifetime = new PresentationLifetime()
      expect(lifetime.publish(snapshot(1, 5, 'account-a'), lifetime.capture())).not.toBeNull()
      if (action === 'reset') lifetime.reset()
      else lifetime.invalidate(6)
      expect(lifetime.publish(snapshot(1, 6, 'account-b'), lifetime.capture())).toBeNull()
      expect(lifetime.current()).toBeNull()
      if (action === 'reset')
        expect(lifetime.publish(snapshot(1, 6, 'account-a'), lifetime.capture())).not.toBeNull()
      else expect(lifetime.publish(snapshot(1, 6, 'account-a'), lifetime.capture())).toBeNull()
      expect(lifetime.publish(snapshot(2, 7, 'account-b'), lifetime.capture())).not.toBeNull()
    }
  )

  it('retires the last known epoch if authoritative invalidation arrives after a local reset', () => {
    const lifetime = new PresentationLifetime()
    lifetime.publish(snapshot(1, 5), lifetime.capture())
    lifetime.reset()
    lifetime.invalidate(6)
    expect(lifetime.publish(snapshot(1, 6), lifetime.capture())).toBeNull()
    expect(lifetime.publish(snapshot(2, 6), lifetime.capture())).not.toBeNull()
  })

  it('does not let an older invalidation retire a newer lifetime after local reset', () => {
    const lifetime = new PresentationLifetime()
    lifetime.publish(snapshot(1, 5), lifetime.capture())
    lifetime.publish(snapshot(2, 8), lifetime.capture())
    lifetime.reset()
    lifetime.invalidate(6)
    expect(lifetime.publish(snapshot(2, 8), lifetime.capture())).not.toBeNull()
  })

  it('retires a known Main lifetime on an accepted signed-out snapshot', () => {
    const lifetime = new PresentationLifetime()
    lifetime.publish(snapshot(1, 5), lifetime.capture())
    lifetime.publishSignedOut(lifetime.capture(), 5)
    expect(lifetime.publish(snapshot(1, 5), lifetime.capture())).toBeNull()
    expect(lifetime.publish(snapshot(2, 6), lifetime.capture())).not.toBeNull()
  })

  it('does not invent a retired epoch for an invalidation before any lifetime is known', () => {
    const lifetime = new PresentationLifetime()
    lifetime.invalidate(3)
    expect(lifetime.publish(snapshot(0, 3), lifetime.capture())).not.toBeNull()
  })

  it('rejects a publication receipt captured from a different document owner', () => {
    const first = new PresentationLifetime()
    const second = new PresentationLifetime()
    expect(second.publish(snapshot(1, 5), first.capture())).toBeNull()
    expect(second.current()).toBeNull()
    expect(second.publish(snapshot(1, 5), second.capture())).not.toBeNull()
    second.publishSignedOut(first.capture(), 5)
    expect(second.current()).not.toBeNull()
  })

  it('notifies presentation subscribers only when the local owner changes', () => {
    const lifetime = new PresentationLifetime()
    const listener = vi.fn()
    const unsubscribe = lifetime.subscribe(listener)
    const current = lifetime.publish(snapshot(1, 5), lifetime.capture())
    expect(listener).toHaveBeenCalledTimes(1)
    expect(lifetime.publish(snapshot(1, 6), lifetime.capture())).toBe(current)
    expect(listener).toHaveBeenCalledTimes(1)
    lifetime.invalidate(7)
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    lifetime.publish(snapshot(2, 7), lifetime.capture())
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('allows the current snapshot function to be passed directly to a subscriber host', () => {
    const lifetime = new PresentationLifetime()
    const getSnapshot = lifetime.current
    expect(getSnapshot()).toBeNull()
    const current = lifetime.publish(snapshot(1, 5), lifetime.capture())
    expect(getSnapshot()).toBe(current)
  })

  it('does not return an owner retired reentrantly by a presentation subscriber', () => {
    const lifetime = new PresentationLifetime()
    let first = true
    lifetime.subscribe(() => {
      if (first) {
        first = false
        lifetime.reset()
      }
    })
    expect(lifetime.publish(snapshot(1, 5), lifetime.capture())).toBeNull()
    expect(lifetime.current()).toBeNull()
    expect(lifetime.publish(snapshot(1, 5), lifetime.capture())).not.toBeNull()
  })

  it('does not retain an obsolete presentation if new identity generation fails', () => {
    const lifetime = new PresentationLifetime()
    expect(lifetime.publish(snapshot(1, 5), lifetime.capture())).not.toBeNull()
    const random = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
      throw new Error('fixture identity failure')
    })
    try {
      expect(() => lifetime.publish(snapshot(4, 6), lifetime.capture())).toThrow(
        'fixture identity failure'
      )
      expect(lifetime.current()).toBeNull()
    } finally {
      random.mockRestore()
    }
    expect(lifetime.publish(snapshot(3, 6), lifetime.capture())).toBeNull()
    expect(lifetime.publish(snapshot(4, 6, 'other'), lifetime.capture())).toBeNull()
    expect(lifetime.publish(snapshot(4, 6), lifetime.capture())).not.toBeNull()
  })

  it('requires a current receipt to create a presentation after no-slot identity failure', () => {
    const lifetime = new PresentationLifetime()
    const oldReceipt = lifetime.capture()
    const random = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
      throw new Error('fixture identity failure')
    })
    try {
      expect(() => lifetime.publish(snapshot(4, 6), lifetime.capture())).toThrow(
        'fixture identity failure'
      )
    } finally {
      random.mockRestore()
    }
    expect(lifetime.publish(snapshot(4, 6), oldReceipt)).toBeNull()
    expect(lifetime.current()).toBeNull()
    expect(lifetime.publish(snapshot(4, 6), lifetime.capture())).not.toBeNull()
  })

  it('does not let an older same-owner receipt replace a newer accepted publication', () => {
    const lifetime = new PresentationLifetime()
    const original = lifetime.publish(snapshot(1, 5), lifetime.capture())
    const oldReceipt = lifetime.capture()
    expect(lifetime.publish(snapshot(1, 6), lifetime.capture())).toBe(original)
    expect(lifetime.publish(snapshot(2, 7), oldReceipt)).toBeNull()
    expect(lifetime.current()).toBe(original)
    expect(lifetime.publish(snapshot(2, 7), lifetime.capture())).not.toBe(original)
  })

  it('does not invoke a self-resubscribed listener repeatedly in one notification', () => {
    const lifetime = new PresentationLifetime()
    let calls = 0
    let unsubscribe = () => {}
    const listener = () => {
      calls += 1
      unsubscribe()
      if (calls < 3) unsubscribe = lifetime.subscribe(listener)
    }
    unsubscribe = lifetime.subscribe(listener)
    const current = lifetime.publish(snapshot(1, 5), lifetime.capture())
    expect(calls).toBe(1)
    expect(lifetime.current()).toBe(current)
    lifetime.reset()
    expect(calls).toBe(2)
  })

  it('commits the owner and notifies other listeners before surfacing a listener error', () => {
    const lifetime = new PresentationLifetime()
    const failure = new Error('fixture listener failure')
    const later = vi.fn()
    lifetime.subscribe(() => {
      throw failure
    })
    lifetime.subscribe(later)
    expect(() => lifetime.publish(snapshot(1, 5), lifetime.capture())).toThrow(failure)
    expect(later).toHaveBeenCalledOnce()
    expect(lifetime.current()).not.toBeNull()
  })
})
