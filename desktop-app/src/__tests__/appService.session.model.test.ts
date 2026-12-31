import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { cleanupNativeCommitTestHarness } from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  type AppDesktop,
  type AppModel,
  type AppStore,
  appWorld,
  leaveAppWorld,
  loadAppModel,
} from '../../testSupport/session/appDesktop.js'
import { oldKindOfToken } from '../../testSupport/session/appServiceSession.js'
import { FifoScheduler } from '../../testSupport/session/fifoScheduler.js'
import {
  type Command,
  advance,
  advanceTo,
  body,
  command,
  credentialRefused,
  databaseDown,
  endElsewhere,
  failureOf,
  networkReturns,
  outageAtExpiry,
  policyOff,
  refusingRoutes,
  request,
  rest,
  runCommands,
  signIn,
  skew,
  sleep,
  stall,
  step,
  wake,
} from '../../testSupport/session/sessionModel.js'
import { SessionWorld } from '../../testSupport/session/sessionWorld.js'
import type { StepScheduler } from '../../testSupport/session/simNetwork.js'
import { readSessionCredential } from '../session/sessionCredential.js'

/**
 * The real AppService with the real TokenStore, against the servers, the network, the clocks and the
 * oracle that the session core was tested with. The core's own model explores renewals further;
 * this one looks for what only the app can do wrong: which session it installs, saves and forgets.
 */

const RUNS = Number(process.env.APP_SESSION_MODEL_RUNS ?? 300)
// Fixed by default so CI explores the same sequences; override to search further.
const SEED = Number(process.env.APP_SESSION_MODEL_SEED ?? 20261231)

let model: AppModel

beforeAll(async () => {
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation(() => undefined)
  model = await loadAppModel()
}, 60_000)

afterEach(leaveAppWorld)

afterAll(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.doUnmock('keytar')
  await cleanupNativeCommitTestHarness()
})

const MIN = 60_000

type AppCommand = Command<AppDesktop>
const appCommand = command<AppDesktop>
const signOut = appCommand('sign out', w => w.logout())
const changeEnvironment = appCommand('environment change', w => w.switchEnvironment())

/** A start with what an earlier version of the app left on the disk. */
const startWithOldToken = appCommand('start with a token of the old kind', async world => {
  const env = world.environment.active
  const token = oldKindOfToken('u1')
  await world.settle()
  world.desktop.writeKeychain(env, token)
  world.store.operations.push({ kind: 'save', env, token, done: true, kept: null })
  await world.restart(false)
})

/**
 * Opening one asks `/me` a second time once the team is chosen, and the app gives the session up when
 * that answer does not come: neither the server nor the user left it.
 */
const workflowOfTeam = appCommand('workflow of a team', world => {
  const { desktop } = world
  void desktop.hop().then(() => {
    if (world.expectedSid && desktop.endedByHop.includes(world.expectedSid))
      world.expectedSid = null
  })
})

const startName = (ms: number, settled: boolean, clockMs: number) =>
  `start after ${ms / MIN} min${clockMs ? `, clock ${clockMs / MIN} min` : ''}${settled ? ', and rest' : ''}`

/** The app was closed for `ms`. What follows meets the start half way, or after it. */
const startAfter = (ms: number, settled: boolean, clockMs = 0) =>
  appCommand(startName(ms, settled, clockMs), async world => {
    await world.settle()
    await world.sleep(ms)
    if (clockMs !== 0) world.skew(clockMs)
    await world.restart(true)
    if (settled) await world.settle()
  })

/** The app starts, and the user does something else before `/me` answers about the saved token. */
const overtakenStart = (name: string, act: AppCommand) =>
  appCommand(`start, and ${name} before \`/me\` answers`, async world => {
    await world.settle()
    world.network.slowNext = { route: 'me', ms: 4_000 }
    await world.restart(true)
    await world.advance(500)
    await act.run({}, world)
  })

/** The answer of a sign-in is on its way, and the user does something else. */
const overtakenSignIn = (name: string, act: AppCommand) =>
  appCommand(`sign in u2, and ${name} before it is answered`, async world => {
    await world.settle()
    world.network.slowNext = { route: 'login', ms: 3_000 }
    world.login('u2')
    await world.advance(500)
    await act.run({}, world)
  })

/** The app ends while the logout is on its way, some steps after the click. */
const cutLogout = (quit: boolean, steps: number) =>
  appCommand(`sign out, and ${quit ? 'quit' : 'crash'} ${steps} steps later`, async world => {
    await world.settle()
    world.logout()
    await step(steps).run({}, world)
    await world.flush()
    await world.restart(quit)
  })

const logoutWithUpload = appCommand('sign out in the middle of an upload', async world => {
  world.desktop.upload()
  await world.advance(2_000)
  world.logout()
})

const unansweredLogout = appCommand('sign out, and nobody answers', async world => {
  world.network.stallNext = { route: 'logout', leg: 'response' }
  world.logout()
  await world.advance(10_000)
})

/** Nobody can use it, and the window has asked for the session since. */
function keepsOldToken({ store, environment, token }: SessionWorld<AppDesktop>): boolean {
  const saved = store.slots[environment.active]
  const refused = store.operations.some(({ kept }) => kept !== null)
  return token === null && saved !== null && !readSessionCredential(saved) && !refused
}

function commandsOfApp(faults: boolean): fc.Arbitrary<AppCommand>[] {
  const oneOf = <T>(values: T[], toCommand: (value: T) => AppCommand) =>
    fc.constantFrom(...values).map(toCommand)
  const always = (c: AppCommand) => fc.constant(c)
  const nearRenewal = fc
    .record({
      what: fc.constantFrom('deadline' as const, 'exp' as const),
      offset: fc.constantFrom(-2_000, 0, 1_000, 6_000, 12_000),
    })
    .map(({ what, offset }) => advanceTo(what, offset))
  const usual: fc.Arbitrary<AppCommand>[] = [
    oneOf([500, 3_000, 11_000, 30_000, 5 * MIN, 54 * MIN], advance),
    ...Array<typeof nearRenewal>(3).fill(nearRenewal),
    ...Array<fc.Arbitrary<AppCommand>>(2).fill(fc.integer({ min: 1, max: 6 }).map(step)),
    always(request),
    oneOf([105_000, 560_000], rate => body(2 * 1024 * 1024, rate)),
    ...Array<fc.Arbitrary<AppCommand>>(2).fill(oneOf(['u1', 'u2'], signIn)),
    always(signOut),
    always(changeEnvironment),
    ...Array<fc.Arbitrary<AppCommand>>(2).fill(
      always(appCommand('ask for the session', w => w.askForSession()))
    ),
    always(appCommand('first screens', w => void w.desktop.openScreens())),
    oneOf([false, true], quit =>
      appCommand(quit ? 'quit and start' : 'crash and start', async world => {
        // Real files: what the app was doing with them ends before the process does.
        await world.flush()
        await world.restart(quit)
      })
    ),
    oneOf(
      [
        overtakenStart('a logout', signOut),
        overtakenStart('a sign-in', signIn('u2')),
        overtakenStart('another environment', changeEnvironment),
      ],
      c => c
    ),
    ...Array<fc.Arbitrary<AppCommand>>(4).fill(
      fc
        .record({ ms: fc.constantFrom(0, 58 * MIN, 9 * 60 * MIN), settled: fc.boolean() })
        .map(({ ms, settled }) => startAfter(ms, settled))
    ),
    oneOf(
      [
        overtakenSignIn('a logout', signOut),
        overtakenSignIn('another sign-in', signIn('u1')),
        overtakenSignIn('another environment', changeEnvironment),
      ],
      c => c
    ),
    fc
      .record({ quit: fc.boolean(), steps: fc.integer({ min: 0, max: 5 }) })
      .map(({ quit, steps }) => cutLogout(quit, steps)),
    always(logoutWithUpload),
    always(startWithOldToken),
    oneOf([30 * MIN, 120 * MIN], sleep),
    always(wake),
    always(appCommand('notifications', w => w.desktop.startNotifications())),
    always(workflowOfTeam),
    always(appCommand('approval', w => void w.desktop.approve())),
    always(appCommand('download', w => void w.desktop.download())),
    always(appCommand('upload', w => w.desktop.upload())),
    always(rest),
  ]
  const onOff = (toCommand: (on: boolean) => AppCommand) => oneOf([true, false], toCommand)
  const withFaults: fc.Arbitrary<AppCommand>[] = [
    // The clock went back: the token looks fresh, and only `/me` says that it expired.
    ...Array<fc.Arbitrary<AppCommand>>(3).fill(always(startAfter(2 * 60 * MIN, false, -90 * MIN))),
    ...Array<fc.Arbitrary<AppCommand>>(2).fill(always(endElsewhere)),
    onOff(on => appCommand(`network ${on ? 'down' : 'up'}`, w => (w.network.down = on))),
    networkReturns,
    outageAtExpiry(1, 12),
    onOff(credentialRefused),
    onOff(databaseDown),
    oneOf(['issuance' as const, 'acceptance' as const, null, null], policyOff),
    fc
      .record({
        route: fc.constantFrom('renew' as const, 'login' as const, 'me' as const),
        leg: fc.constantFrom('request' as const, 'response' as const),
      })
      .map(({ route, leg }) => stall(route, leg)),
    oneOf([[], [], ['protected' as const], ['notifications' as const, 'watchOpen' as const]], r =>
      refusingRoutes(...r)
    ),
    always(unansweredLogout),
    oneOf([0, 30_000], ms =>
      appCommand(`uploads stop in ${ms / 1000} s`, w => (w.desktop.uploadsStopInMs = ms))
    ),
    onOff(on =>
      appCommand(`uploads ${on ? 'do not stop' : 'stop'} at a sign-in or a logout`, w => {
        w.desktop.loginFaults.uploadsDoNotStop = on
      })
    ),
    oneOf([-10 * MIN, 30_000, 70 * MIN, -70 * MIN], skew),
    oneOf([0, 2_000, 45_000], ms =>
      appCommand(`keychain takes ${ms / 1000} s`, w => (w.store.slowMs = ms))
    ),
    fc
      .record({ save: fc.boolean(), read: fc.boolean(), remove: fc.boolean() })
      .map(failing =>
        appCommand(`keychain fails ${JSON.stringify(failing)}`, w =>
          Object.assign(w.store.failing, failing)
        )
      ),
  ]
  return [...usual, ...(faults ? withFaults : [])]
}

describe('AppService against the reference servers', () => {
  it.each([
    ['sign-ins, starts, environments and everything that sends the token', false],
    ['the same with faults', true],
  ])(
    'holds, saves and forgets the session that the user and the servers leave: %s',
    async (_name, faults) => {
      const property = fc.asyncProperty(
        fc.scheduler(),
        fc.commands(commandsOfApp(faults), { maxCommands: 30, size: 'max' }),
        async (scheduler, commands) => {
          await model.reset()
          const result = await runCommands<AppDesktop>(
            scheduler as unknown as StepScheduler,
            commands,
            appWorld(model)
          )
          const { world } = result
          result.violations.push(
            ...world.processes.flatMap(p => p.violations),
            ...(world.store as AppStore).violations
          )
          if (keepsOldToken(world)) result.violations.push('a token of the old kind stayed saved')
          const failure = failureOf(result)
          leaveAppWorld()
          if (failure) throw failure
        }
      )
      await fc.assert(property, {
        numRuns: RUNS,
        seed: SEED,
        endOnFailure: process.env.APP_SESSION_MODEL_SHRINK !== '1',
      })
    },
    3_600_000
  )
})

/** Its streams connect again by themselves, on their own timers, which only this world moves. */
it.each([1, 12, 40])(
  'comes back by itself within 25 s of the network, after %i min without it',
  async minutes => {
    await model.reset()
    const world = new SessionWorld<AppDesktop>(new FifoScheduler(), { createApp: appWorld(model) })
    world.login('u1')
    await world.settle()
    const { desktop } = world
    desktop.startNotifications()
    await world.settle()
    await world.sleep(70 * MIN)
    world.network.down = true
    world.wake()
    await world.run(minutes * MIN)
    expect(desktop.core.renewalState).toBe('unrenewed')

    world.network.down = false
    const from = world.clock.monoNow()
    while (desktop.core.renewalState !== 'ok' && world.clock.monoNow() - from < 5 * MIN)
      await world.advance(500)
    expect(world.clock.monoNow() - from).toBeLessThanOrEqual(25_000)
    await world.run(20_000)
    expect(desktop.notifications.open).not.toBeNull()
  }
)
