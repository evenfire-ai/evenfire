import { describe, expect, it } from 'vitest'
import { HelperModelGate } from '../modelGate'
import { Semaphore } from '../semaphore'

interface Deferred {
  promise: Promise<void>
  resolve: () => void
}
function deferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>(r => {
    resolve = r
  })
  return { promise, resolve }
}
const tick = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

function probe() {
  let inFlight = 0
  let peak = 0
  const started: number[] = []
  const gates: Deferred[] = []
  const task = (id: number) => async (): Promise<number> => {
    inFlight += 1
    peak = Math.max(peak, inFlight)
    started.push(id)
    const d = deferred()
    gates[id] = d
    await d.promise
    inFlight -= 1
    return id
  }
  return {
    task,
    gates,
    started,
    get inFlight() {
      return inFlight
    },
    get peak() {
      return peak
    },
  }
}

const live = new AbortController().signal

describe('HelperModelGate', () => {
  it.each([
    { oauthBroker: true, expected: 2 },
    { oauthBroker: false, expected: 4 },
  ])(
    'peaks at exactly $expected when oauthBroker=$oauthBroker',
    async ({ oauthBroker, expected }) => {
      const gate = new HelperModelGate()
      const p = probe()
      const runs = Array.from({ length: 6 }, (_, i) =>
        gate.run(p.task(i), { signal: live, carriesImage: false, oauthBroker })
      )
      await tick()
      expect(p.inFlight).toBe(expected)
      for (let i = 0; i < 6; i++) {
        await tick()
        p.gates[i]?.resolve()
      }
      await Promise.all(runs)
      expect(p.peak).toBe(expected)
      expect(p.inFlight).toBe(0)
    }
  )

  it('one image call at a time on an oauth-broker chain while non-image calls reach 2', async () => {
    const gate = new HelperModelGate()
    const image = probe()
    const imageRuns = [0, 1].map(i =>
      gate.run(image.task(i), { signal: live, carriesImage: true, oauthBroker: true })
    )
    await tick()
    // The second image call waits for the image slot although a model slot is free.
    expect(image.started).toEqual([0])

    const plain = probe()
    const plainRuns = [0, 1, 2].map(i =>
      gate.run(plain.task(i), { signal: live, carriesImage: false, oauthBroker: true })
    )
    await tick()
    // One model slot is held by the image call, so one non-image call runs.
    expect(plain.started).toEqual([0])

    image.gates[0]?.resolve()
    await tick()
    // The freed model slot goes to the longer-waiting plain call; image 1 holds the image slot and queues.
    expect(plain.started).toEqual([0, 1])
    expect(image.started).toEqual([0])
    plain.gates[0]?.resolve()
    await tick()
    // Plain 2 queued before image 1 asked for a model slot, so it goes first.
    expect(plain.started).toEqual([0, 1, 2])
    expect(image.started).toEqual([0])
    plain.gates[1]?.resolve()
    await tick()
    expect(image.started).toEqual([0, 1])
    image.gates[1]?.resolve()
    plain.gates[2]?.resolve()
    await Promise.all([...imageRuns, ...plainRuns])
    expect(image.peak).toBe(1)
    expect(plain.peak).toBe(2)
  })

  it('releases slots when the call throws', async () => {
    const gate = new HelperModelGate()
    await expect(
      gate.run(() => Promise.reject(new Error('boom')), {
        signal: live,
        carriesImage: true,
        oauthBroker: true,
      })
    ).rejects.toThrow('boom')
    const p = probe()
    const runs = [0, 1].map(i =>
      gate.run(p.task(i), { signal: live, carriesImage: true, oauthBroker: true })
    )
    await tick()
    expect(p.started).toEqual([0])
    p.gates[0]?.resolve()
    await tick()
    p.gates[1]?.resolve()
    await Promise.all(runs)
  })
})

describe('Semaphore', () => {
  it('FIFO: waiters start in arrival order', async () => {
    const sem = new Semaphore(1)
    const first = await sem.acquire()
    const order: number[] = []
    const waiters = [1, 2, 3].map(n =>
      sem.acquire().then(release => {
        order.push(n)
        return release
      })
    )
    await tick()
    expect(order).toEqual([])
    first()
    for (const w of waiters) {
      const release = await w
      release()
    }
    expect(order).toEqual([1, 2, 3])
  })

  it('an aborted waiter rejects and inFlight is unchanged', async () => {
    const sem = new Semaphore(1)
    const held = await sem.acquire()
    const ac = new AbortController()
    const waiting = sem.acquire(ac.signal)
    const next = sem.acquire()
    expect(sem.inFlight).toBe(1)
    ac.abort(new Error('stop'))
    await expect(waiting).rejects.toThrow('stop')
    expect(sem.inFlight).toBe(1)
    held()
    const release = await next
    expect(sem.inFlight).toBe(1)
    release()
    expect(sem.inFlight).toBe(0)
  })

  it('an already-aborted signal rejects without taking a slot', async () => {
    const sem = new Semaphore(2)
    const ac = new AbortController()
    ac.abort()
    await expect(sem.acquire(ac.signal)).rejects.toBeDefined()
    expect(sem.inFlight).toBe(0)
  })

  it('release is idempotent', async () => {
    const sem = new Semaphore(1)
    const release = await sem.acquire()
    release()
    release()
    expect(sem.inFlight).toBe(0)
  })
})
