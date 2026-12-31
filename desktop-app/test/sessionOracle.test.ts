import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { FifoScheduler } from '../testSupport/session/fifoScheduler.js'
import {
  advance,
  advanceTo,
  body,
  command,
  databaseDown,
  minimumVersion,
  policyOff,
  refusingRoutes,
  request,
  rest,
  restart,
  runCommands,
  sessionProperty,
  skew,
  sleep,
  slowCheck,
  step,
  wake,
} from '../testSupport/session/sessionModel.js'
import { type Excuse, SessionOracle } from '../testSupport/session/sessionOracle.js'
import { MIB, MIN, SessionScenario } from '../testSupport/session/sessionScenario.js'
import type { SessionWorld } from '../testSupport/session/sessionWorld.js'
import type { StepScheduler } from '../testSupport/session/simNetwork.js'

const inOrder = (steps = 4_000) =>
  fc.schedulerFor(Array.from({ length: steps }, (_, i) => i + 1)) as unknown as StepScheduler
const failing = (save: boolean, read: boolean, remove: boolean) =>
  command('keychain fails', w => Object.assign(w.store.failing, { save, read, remove }))
const askForSession = command('ask for the session', w => w.askForSession())
const signOut = command('sign out', w => w.logout())

/** Sequences that an earlier oracle reported, each with what excuses it, if anything does. */
const accepted: Record<string, [Parameters<typeof runCommands>[1], Excuse[]]> = {
  'the app quits with a renewal on its way': [
    [skew(70 * MIN), request, step(1), restart(true), sleep(70 * MIN), request],
    ['savedTokenBehind'],
  ],
  'a sleep that no event ends': [
    [advance(20 * MIN), sleep(30 * MIN), body(16 * MIB, 20_000), advanceTo('exp', 12_000)],
    [],
  ],
  'a keychain that brings a session back after a sign-out': [
    [failing(false, false, true), signOut, advance(54 * MIN), askForSession],
    ['keychainKeptToken'],
  ],
  'a suspended session that the keychain brings back with the clock set right': [
    [
      failing(false, false, true),
      skew(120 * MIN),
      request,
      minimumVersion(true),
      step(2),
      signOut,
      skew(-120 * MIN),
      step(1),
      databaseDown(true),
    ],
    ['keychainKeptToken', 'clientOutdated'],
  ],
  'the policy comes back while the end of a session clears the disk': [
    [
      skew(70 * MIN),
      policyOff('acceptance'),
      restart(true),
      step(5),
      command('keychain takes 2 s', w => (w.store.slowMs = 2_000)),
      step(3),
      policyOff(null),
    ],
    ['policyOff'],
  ],
  'a clock that jumps in the instant of a sign-in, with a slow body': [
    [skew(50 * MIN), body(16 * MIB, 20_000), rest],
    [],
  ],
  'a renewed token that this clock sees past its deadline, with a slow body': [
    [
      skew(-30_000),
      advanceTo('deadline', -9_000),
      skew(55 * MIN),
      body(16 * MIB, 20_000),
      body(100 * 1024, 560_000),
    ],
    ['bornPastDeadline'],
  ],
  'a route that refuses for ever a token that the policy does not let renew': [
    [
      policyOff('issuance'),
      refusingRoutes('notifications'),
      command('notifications', w => w.desktop.startNotifications()),
      advanceTo('deadline', -9_000),
      rest,
    ],
    ['policyOff'],
  ],
  'a renewal lost to a sleep after the clock went back within the same renewal': [
    [
      sleep(70 * MIN),
      command('network down', w => (w.network.down = true)),
      wake,
      skew(-120 * MIN),
      rest,
      command('network up', w => (w.network.down = false)),
      advance(3_000),
      sleep(30 * MIN),
      advanceTo('deadline', -9_000),
    ],
    [],
  ],
  'a replaced token that the keychain brings back, renewed at once': [
    [
      failing(true, false, true),
      advanceTo('deadline', 6_000),
      signOut,
      askForSession,
      advance(30_000),
      restart(true),
    ],
    ['keychainKeptToken'],
  ],
  'a token renewed twice by two processes, with the clock ahead in the second one': [
    [advanceTo('deadline', 6_000), restart(true), skew(55 * MIN), rest],
    ['bornPastDeadline'],
  ],
  'an environment change cut by a quit': [
    [
      command('environment change', w => w.switchEnvironment()),
      restart(true),
      advanceTo('deadline', -9_000),
    ],
    [],
  ],
}

describe('the oracle accepts', () => {
  it.each(Object.entries(accepted))('%s', async (_name, [commands, excuses]) => {
    const { world, violations } = await runCommands(inOrder(), commands)
    expect(violations).toEqual([])
    const oracle = new SessionOracle(world)
    oracle.atRest()
    expect(oracle.names()).toEqual(expect.arrayContaining(excuses))
  })
})

describe('the oracle accepts what an abandoned attempt does', () => {
  it('when its process ended and the next one had already renewed', async () => {
    const s = await SessionScenario.signedIn()
    await s.toDeadline(-1)
    s.world.network.stallNext = { route: 'renew', leg: 'request' }
    await s.world.advance(2)
    const [abandoned] = s.requests('renew')
    await s.world.restart(false)
    await s.world.advance(5_000)
    expect(s.requests('renew').at(-1)!.status).toBe(200)
    await s.world.advance(20_000)
    await s.scheduler.release(`${abandoned!.tag}:request`)
    expect(s.reuses).toEqual([abandoned!.tag])
    expect(s.oracle.atRest()).toEqual([])
    expect(s.oracle.names()).toContain('lateAttempt')
  })

  it('when it replaces, after the overlap, the token that its retry had just got again', async () => {
    const s = await SessionScenario.signedIn()
    s.world.skew(65 * MIN)
    const sent = s.desktop.send()
    await s.world.settle()
    await sent
    const from = s.world.clock.serverNow()
    const sinceRenewal = () => s.world.clock.serverNow() - from
    const pass = (ms: number) => s.world.clock.moveTo(s.world.clock.monoNow() + ms)
    const renewals = () => s.requests('renew')
    await s.world.advance(5_000)
    // The app starts again inside the overlap, and the first attempt of its renewal hangs.
    s.world.network.stallNext = { route: 'renew', leg: 'request' }
    void s.world.restart(true)
    const hung = () => renewals().find(r => r.arrivedAt === undefined)
    while (!hung()) await s.scheduler.waitNext(1)
    const abandoned = hung()!
    while (renewals().at(-1) === abandoned) await s.world.advance(500)
    await s.scheduler.release(`${renewals().at(-1)!.tag}:request`)
    pass(11_100 - sinceRenewal())
    await s.scheduler.release(`${abandoned.tag}:request`)
    pass(1_000)
    await s.scheduler.waitIdle()
    await s.world.advance(15_000)
    void s.desktop.send()
    await s.world.settle()
    expect(s.reuses).toHaveLength(1)
    expect(s.oracle.atRest()).toEqual([])
    expect(s.oracle.names()).toContain('lateAttempt')
  })
})

describe('the oracle reports', () => {
  const signedIn = SessionScenario.signedIn

  it('a replaced token presented after its overlap, unless something explains that very one', async () => {
    const s = await signedIn()
    const { token, sid } = s.credential
    await s.toDeadline(20_000)
    await s.world.settle()
    s.world.network.servers[0].me(token, 'stray')
    expect(s.oracle.atRest()).toContainEqual(
      expect.stringMatching(/^replaced token presented: stray/)
    )
    s.oracle.excuses.push({ excuse: 'successorLost', sid, jti: 'another', from: 0 })
    expect(s.oracle.atRest()).toContainEqual(expect.stringMatching(/^replaced token presented/))
  })

  it('a held request that had already left with a replaced token, and not one that had not', async () => {
    for (const replacedBefore of [false, true]) {
      const s = await signedIn()
      const { token } = s.credential
      const leave = () => {
        s.world.network.stallNext = { route: 'protected', leg: 'request' }
        const access = { token, restBaseUrl: 'http://rest-0.test' }
        void s.world.network.request(s.desktop.process, { route: 'protected', ...access })
      }
      await s.toDeadline(-1)
      if (!replacedBefore) leave()
      await s.world.advance(5_000)
      if (replacedBefore) leave()
      await s.world.advance(15_000)
      await s.world.settle()
      const red = [expect.stringMatching(/^replaced token presented: protected/)]
      expect(s.reuses).toHaveLength(1)
      expect(s.oracle.atRest().filter(v => v.startsWith('replaced'))).toEqual(
        replacedBefore ? red : []
      )
    }
  })

  it('a live session that is gone, and one that is over and still held', async () => {
    const s = await signedIn()
    s.core.clear()
    expect(s.oracle.atTheEnd()).toContain('live session lost: sid-1')
    const t = await signedIn()
    t.world.endSessionElsewhere()
    expect(t.oracle.atTheEnd()).toContain('ended session still held: sid-1')
  })

  it('a refusal that nobody followed up', async () => {
    const s = await signedIn()
    s.world.endSessionElsewhere()
    const access = { token: s.credential.token, restBaseUrl: 'http://rest-0.test' }
    void s.world.network.request(s.desktop.process, { route: 'protected', ...access })
    await s.world.settle()
    expect(s.oracle.unheardRefusals()).toEqual([expect.stringMatching(/^nobody asked/)])
  })

  it('a session without its deadline, which ends with an expired token in use', async () => {
    const s = await signedIn()
    const [deadline] = s.world.clock.pendingTimers()
    s.world.clock.clearTimeout(deadline!.id)
    expect(s.oracle.atRest()).toEqual(['0 deadlines armed'])
    await s.world.run(61 * MIN)
    expect(s.oracle.atRest()).toContain('expired token in use: jti-2')
    // A clock that was only ahead explains nothing.
    s.world.skew(55 * MIN)
    s.world.skew(-55 * MIN)
    expect(s.oracle.atRest()).toContain('expired token in use: jti-2')
  })

  it('five questions to `/me` with one token in 30 s, the ones of a restore aside', async () => {
    const s = await signedIn()
    const ask = (kind: string) => {
      const access = { token: s.credential.token, restBaseUrl: 'http://rest-0.test' }
      void s.world.network.request(s.desktop.process, { route: 'me', kind, ...access })
      return s.world.run(5_000)
    }
    for (let i = 0; i < 4; i += 1) await ask('me')
    await ask('me-restore')
    expect(s.oracle.atRest()).toEqual([])
    await ask('me')
    expect(s.oracle.atRest()).toEqual(['/me asked more than 4 times in 30 s with one token'])
  })

  describe('the fifth question to `/me` in 30 s', () => {
    const FOUR = '/me asked more than 4 times in 30 s with one token'
    const FIVE = '/me asked more than 5 times in 30 s with one token'
    const mostIn30s = (world: SessionWorld) => {
      const asked = world.network.log.filter(l => l.tag.startsWith('me#'))
      const from = (a: (typeof asked)[number]) =>
        asked.filter(b => {
          const later = b.dispatchedAt - a.dispatchedAt
          return b.token === a.token && later >= 0 && later < 30_000
        }).length
      return Math.max(...asked.map(from))
    }

    /** A check that renewed, a watch refused meanwhile, and a last question 30 s after the renewal. */
    async function fiveQuestions(last: 'check' | 'recheck'): Promise<SessionScenario> {
      const s = await signedIn()
      s.world.fault({ refusingRoutes: new Set(['watchOpen']) })
      s.world.store.slowMs = 4_000 // the question of the first check waits for the save
      s.world.network.refuseNext = 'protected'
      void s.desktop.send()
      await s.world.settle()
      void s.core.checkSession() // the watch had stopped before, and its question waits too
      await s.world.run(4_000)
      s.desktop.startWatch()
      await s.world.run(26_500)
      if (last === 'check') {
        s.world.endSessionElsewhere()
        void s.desktop.send()
      } else void s.core.checkSession()
      await s.world.settle()
      expect(mostIn30s(s.world)).toBe(5)
      return s
    }

    it('is allowed there, and a sixth is not', async () => {
      const s = await fiveQuestions('check')
      expect(s.oracle.atRest()).toEqual([])
      const last = s.requests('me').at(-1)!
      s.world.network.log.push({ ...last, tag: 'me#x', order: s.world.network.nextOrder() })
      expect(mostIn30s(s.world)).toBe(6)
      expect(s.oracle.atRest()).toContain(FIVE)
    })

    it('is not when the watch was never refused, nor with a single renewal', async () => {
      const s = await fiveQuestions('check')
      for (const l of s.requests('watchOpen')) l.status = 503
      expect(s.oracle.atRest()).toContain(FOUR)
      expect((await fiveQuestions('recheck')).oracle.atRest()).toContain(FOUR)
    })

    // Found by the model: the clock jumps past the deadline, and a wake asks for the second renewal
    // 29 s after the first one.
    it('is allowed whatever asks for the second renewal', async () => {
      const ids = Array.from({ length: 4_000 }, (_, i) => i + 1)
      ids.splice(11, 3, 13, 14, 12)
      const { world, violations } = await runCommands(
        fc.schedulerFor(ids) as unknown as StepScheduler,
        [
          refusingRoutes('watchOpen'),
          command('editor save', w => void w.desktop.editorSave(300 * 1024, 560_000)),
          command('watch', w => w.desktop.startWatch()),
          rest,
          sleep(30 * MIN),
          slowCheck(35_000, true),
          skew(55 * MIN),
          command('ended elsewhere', w => w.endSessionElsewhere()),
          command('request holding the queue', w => void w.desktop.sendHoldingQueue()),
        ]
      )
      expect(mostIn30s(world)).toBe(5)
      expect(world.desktop.episodes.map(e => e.trigger)).toEqual(['refusal', 'wake'])
      expect(violations).toEqual([])
    })
  })

  it('a token taken to the server of another environment, or to another session', async () => {
    const s = await signedIn()
    const { token } = s.credential
    const send = (restBaseUrl: string, forSid?: string) =>
      void s.world.network.request(s.desktop.process, {
        route: 'protected',
        token,
        restBaseUrl,
        forSid,
      })
    send('http://rest-1.test')
    send('http://rest-0.test', 'another')
    expect(s.oracle.atRest()).toEqual([
      expect.stringMatching(/took a token to the server of another environment/),
      expect.stringMatching(/presented a token of sid-1/),
    ])
  })

  it('a section that nothing can end, also after the app is killed', async () => {
    const s = await signedIn()
    await s.holdQueue()
    expect(s.oracle.atRest()).toContainEqual(expect.stringMatching(/^deadlock/))
    await s.world.advance(2 * MIN)
    await s.world.restart(false)
    await s.world.settle()
    expect(s.oracle.atRest()).toContainEqual(expect.stringMatching(/^deadlock/))
  })

  it('a loop that never lets the time move', async () => {
    const s = await signedIn()
    for (let i = 0; i < 600; i += 1) void s.desktop.send()
    await s.world.settle()
    expect(s.oracle.atRest()).toContainEqual(expect.stringMatching(/^more than 500 requests/))
  })
})

describe('the model', () => {
  it('reaches every accepted loss and every answer of a renewal', async () => {
    const excuses = new Set<string>()
    const answers = new Set<string>()
    let excused = 0
    let runs = 0
    const property = sessionProperty({ faults: true, uploads: true }, ({ world }) => {
      const oracle = new SessionOracle(world)
      oracle.atRest()
      runs += 1
      if (oracle.names().length > 0) excused += 1
      for (const name of oracle.names()) excuses.add(name)
      for (const { episodes } of world.processes)
        for (const e of episodes) answers.add(String(e.status))
    })
    await fc.assert(property, { numRuns: 1_500, seed: 9 })
    expect([...answers].sort()).toEqual(['200', '401', '426', '500', '503', 'undefined'])
    const common = [
      'bornPastDeadline',
      'clientOutdated',
      'clockAhead',
      'deferralExhausted',
      'keychainKeptToken',
      'policyOff',
      'savedTokenBehind',
      'successorLost',
    ]
    expect([...excuses]).toEqual(expect.arrayContaining(common))
    // Most runs are judged with nothing to excuse them.
    expect(excused / runs).toBeLessThan(0.4)
  })
})

describe('the scheduler of the scenarios', () => {
  it('says that it waits for a step that nobody asks for, and does not hang', async () => {
    const scheduler = new FifoScheduler()
    const waiting = async () => {
      while (scheduler.count() === 0) await scheduler.waitNext(1)
    }
    await expect(waiting()).rejects.toThrow('waiting for a step that nobody asks for')
  })

  it('lets what it waits for arrive', async () => {
    const scheduler = new FifoScheduler()
    setImmediate(() => void scheduler.schedule(Promise.resolve(), 'late'))
    while (scheduler.count() === 0) await scheduler.waitNext(1)
    expect(scheduler.labels()).toEqual(['late'])
  })
})
