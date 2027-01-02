import fc from 'fast-check'
import {
  LARGE_BODY_BYTES,
  MAX_DEFERRAL_MS,
  OUTDATED_WAIT_MS,
  SessionOracle,
  renewAt,
} from './sessionOracle.js'
import { type CreateApp, SessionWorld } from './sessionWorld.js'
import { type ModelDesktop, PART_BYTES, type SimDesktop } from './simDesktop.js'
import type { Route, StepScheduler } from './simNetwork.js'

/**
 * Sequences of what may happen to a session (`fc.commands`), with every order of the steps that it
 * leaves pending (`fc.scheduler`), judged by `SessionOracle`.
 */

type Model = Record<string, never>
/** `D` is what the command needs of the desktop. */
export type Command<D extends ModelDesktop = ModelDesktop> = fc.AsyncCommand<Model, SessionWorld<D>>

const MIN = 60_000

export const command = <D extends ModelDesktop = ModelDesktop>(
  name: string,
  run: (world: SessionWorld<D>) => unknown
): Command<D> => ({
  check: () => true,
  run: async (_model, world) => {
    world.note(name)
    await run(world)
  },
  toString: () => name,
})

/** Judges the world at rest, there and then. */
export const rest = command('rest', async world => {
  await world.settle()
  const oracle = new SessionOracle(world)
  const violations = oracle.atRest()
  if (violations.length > 0)
    throw new Error(`at rest:\n  ${violations.join('\n  ')}\n  ${oracle.describe()}`)
})

export const advance = (ms: number) => command(`advance ${ms / 1000} s`, w => w.advance(ms))

export const advanceTo = (what: 'deadline' | 'exp', offsetMs: number) =>
  command(`advance to ${what} ${offsetMs >= 0 ? '+' : ''}${offsetMs / 1000} s`, async world => {
    const credential = world.desktop.core.credential
    if (!credential) return
    const at = what === 'deadline' ? renewAt(credential) : credential.expiresAtMs
    await world.advanceTo(at, offsetMs)
  })

export const sleep = (ms: number) => command(`sleep ${ms / MIN} min`, w => w.sleep(ms))
export const wake = command('wake', w => w.wake())
export const request = command('request', w => void w.desktop.send())
export const skew = (ms: number) => command(`clock ${ms / 1000} s`, w => w.skew(ms))
export const stall = (route: 'renew' | 'login' | 'me' | 'logout', leg: 'request' | 'response') =>
  command(`the next ${route} hangs (${leg})`, w => (w.network.stallNext = { route, leg }))
export const body = (bodyBytes: number, bytesPerSecond: number) =>
  command(
    `body of ${Math.round(bodyBytes / 1024)} KiB at ${bytesPerSecond / 1000} KB/s`,
    w => void w.desktop.send({ bodyBytes, bytesPerSecond })
  )
export const signIn = (user: string) => command(`sign in ${user}`, w => w.login(user))
export const endElsewhere = command('ended elsewhere', w => w.endSessionElsewhere())
export const credentialRefused = (on: boolean) =>
  command(`edge credential ${on ? 'refused' : 'accepted'}`, w => w.fault({ credentialRefused: on }))
export const minimumVersion = (on: boolean) =>
  command(`minimum version ${on ? 'above' : 'met'}`, w => w.fault({ minimumVersion: on }))
export const policyOff = (off: 'issuance' | 'acceptance' | null) =>
  command(`V2 policy ${off ? `without ${off}` : 'on'}`, w => w.fault({ policyOff: off }))
export const databaseDown = (on: boolean) =>
  command(`database ${on ? 'down' : 'up'}`, w => w.fault({ databaseDown: on }))
export const refusingRoutes = (...routes: Route[]) =>
  command(`401 with the session alive on: ${routes.join(', ') || 'nothing'}`, w =>
    w.fault({ refusingRoutes: new Set(routes) })
  )
/**
 * A refusal whose check takes `ms`, longer than the wait after a failure, so another renewal may be
 * refused meanwhile. A watch that stopped earlier may ask too, and its answer comes first.
 */
export const slowCheck = (ms: number, recheck: boolean) =>
  command<SimDesktop>(
    `a refusal whose check takes ${ms / 1000} s${recheck ? ', and a recheck' : ''}`,
    async w => {
      w.network.slowNext = { route: 'me', ms }
      w.network.refuseNext = 'protected'
      void w.desktop.send()
      await w.advance(8_000)
      if (recheck) w.desktop.recheck()
      await w.advance(ms - 8_000)
    }
  )
/** `wake twice`: also without the network, less than 5 s before, so the second one has to wait. */
type WayBack = 'request' | 'wake' | 'wake twice'
const waysBack: WayBack[] = ['request', 'wake', 'wake twice']

/** The network is back, and what the user or the machine does next brings the session back. */
const networkIsBack = async (world: SessionWorld<ModelDesktop>, way: WayBack) => {
  const lastTryEnds = async () => {
    await world.settle()
    for (let s = 0; world.desktop.renewing && s < 20; s += 1) await world.advance(1_000)
  }
  if (way === 'wake twice') {
    world.wake()
    await lastTryEnds()
  }
  world.network.down = false
  await lastTryEnds()
  if (way !== 'wake twice') await world.advance(5_000)
  const oracle = new SessionOracle(world)
  if (!oracle.mustServe()) return
  const fail = (what: string) => {
    throw new Error(`with the network back, ${what}\n  ${oracle.describe()}`)
  }
  if (way !== 'request') {
    world.wake()
    // A request here would ask for the renewal itself.
    await world.run(way === 'wake' ? 5_000 : 10_000)
    if (oracle.isSuspended()) fail(`the session stayed suspended after a ${way}`)
  }
  let outcome = 'pending'
  void world.desktop.send().then(value => (outcome = value))
  await world.run(20_000)
  if (outcome !== 'ok') fail(`a request was ${outcome}`)
}
export const networkReturns = fc
  .constantFrom(...waysBack)
  .map(way => command(`the network returns: ${way}`, world => networkIsBack(world, way)))
/** One of `minutes` without network, from the expiry of the token. */
export const outageAtExpiry = (...minutes: number[]) =>
  fc.tuple(fc.constantFrom(...minutes), fc.constantFrom(...waysBack)).map(([min, way]) =>
    command(`${min} min without network from the expiry, and back: ${way}`, async world => {
      await advanceTo('exp', 0).run({}, world)
      world.network.down = true
      await world.advance(min * MIN)
      await networkIsBack(world, way)
    })
  )
export const restart = (quit: boolean) =>
  command(quit ? 'quit and start' : 'crash and start', w => w.restart(quit))
export const step = (n: number) =>
  command(`${n} steps`, async w => {
    for (let i = 0; i < n && w.scheduler.count() > 0; i += 1) await w.scheduler.waitNext(1)
  })

type SimCommand = Command<SimDesktop>
const simCommand = command<SimDesktop>

const oneOf = <T>(values: T[], toCommand: (value: T) => SimCommand): fc.Arbitrary<SimCommand> =>
  fc.constantFrom(...values).map(toCommand)
const always = (c: SimCommand) => fc.constant(c)

export type ModelOptions = {
  /** Lost requests, faults of the server and the keychain, restarts and jumps of the clock. */
  faults: boolean
  /** Uploads and requests sent with the commit queue held. */
  uploads: boolean
}

export function commandsOf({ faults, uploads }: ModelOptions): fc.Arbitrary<SimCommand>[] {
  // Most of what can go wrong is around a renewal, so these come up more often.
  const nearRenewal = fc
    .record({
      what: fc.constantFrom('deadline' as const, 'exp' as const),
      offset: fc.constantFrom(-9_000, -2_000, 0, 1_000, 6_000, 12_000),
    })
    .map(({ what, offset }) => advanceTo(what, offset))
  const bodies = fc
    .record({
      bytes: fc.constantFrom(100 * 1024, 300 * 1024, PART_BYTES, 16 * 1024 * 1024),
      rate: fc.constantFrom(560_000, 105_000, 60_000, 20_000),
    })
    .map(({ bytes, rate }) => body(bytes, rate))
  const usual = [
    oneOf([500, 3_000, 9_000, 11_000, 30_000, 5 * MIN, 20 * MIN, 54 * MIN], advance),
    ...Array<typeof nearRenewal>(4).fill(nearRenewal),
    ...Array<typeof bodies>(3).fill(bodies),
    fc.integer({ min: 1, max: 6 }).map(step),
    always(request),
    always(simCommand('two steps', w => void w.desktop.twoSteps())),
    always(simCommand('notifications', w => w.desktop.startNotifications())),
    always(simCommand('watch', w => w.desktop.startWatch())),
    always(simCommand('watch PUT', w => void w.desktop.watchPut())),
    oneOf([30 * MIN, 120 * MIN], sleep),
    always(wake),
    always(simCommand('ask for the session', w => w.askForSession())),
    always(rest),
    oneOf(['u1', 'u2'], signIn),
    always(simCommand('sign out', w => w.logout())),
    oneOf([false, true], fails =>
      simCommand(`environment change${fails ? ' that fails' : ''}`, w => w.switchEnvironment(fails))
    ),
  ]
  const withUploads = [
    fc
      .record({
        parts: fc.constantFrom(1, 3),
        rate: fc.constantFrom(560_000, 105_000),
        lagMs: fc.constantFrom(0, 6_000, 30_000),
      })
      .map(({ parts, rate, lagMs }) =>
        simCommand(
          `upload of ${parts} parts at ${rate / 1000} KB/s, ${lagMs / 1000} s to stop`,
          w => w.desktop.startUpload('part', parts, rate, lagMs)
        )
      ),
    oneOf([0, 6_000, 30_000], lagMs =>
      simCommand(`legacy upload, ${lagMs / 1000} s to stop`, w =>
        w.desktop.startUpload('legacy', 1, 560_000, lagMs)
      )
    ),
    always(simCommand('cancel upload', w => w.desktop.cancelUpload())),
    oneOf([undefined, 3_000, 8_000], cut =>
      simCommand(
        `request holding the queue${cut ? `, cut at ${cut / 1000} s` : ''}`,
        w => void w.desktop.sendHoldingQueue(cut)
      )
    ),
    oneOf([3_000, 15_000, 40_000], cutAfterMs =>
      simCommand(`request cut at ${cutAfterMs / 1000} s`, w => void w.desktop.send({ cutAfterMs }))
    ),
    fc
      .record({
        bytes: fc.constantFrom(300 * 1024, 2_936_012),
        rate: fc.constantFrom(560_000, 60_000, 20_000),
      })
      .map(({ bytes, rate }) =>
        simCommand(
          `editor save of ${Math.round(bytes / 1024)} KiB at ${rate / 1000} KB/s`,
          w => void w.desktop.editorSave(bytes, rate)
        )
      ),
  ]
  const onOff = (toCommand: (on: boolean) => SimCommand) => oneOf([true, false], toCommand)
  const withFaults = [
    always(endElsewhere),
    onOff(on => simCommand(`network ${on ? 'down' : 'up'}`, w => (w.network.down = on))),
    networkReturns,
    outageAtExpiry(1, 5, 12),
    // Shorter than any wait: only the wall clock counts it.
    always(
      simCommand('sleep 10 s and wake', async w => {
        await w.sleep(10_000)
        w.wake()
      })
    ),
    onOff(on =>
      simCommand(`control-api ${on ? 'down' : 'up'}`, w => w.fault({ controlApiDown: on }))
    ),
    oneOf([35_000, 50_000, 70_000], ms => slowCheck(ms, false)),
    oneOf([35_000, 50_000], ms => slowCheck(ms, true)),
    always(simCommand('recheck', w => w.desktop.recheck())),
    always(simCommand('recheck', w => w.desktop.recheck())),
    onOff(credentialRefused),
    onOff(minimumVersion),
    onOff(databaseDown),
    oneOf(['issuance' as const, 'acceptance' as const, null, null], policyOff),
    fc
      .record({
        route: fc.constantFrom('renew' as const, 'login' as const, 'me' as const, 'me' as const),
        leg: fc.constantFrom('request' as const, 'response' as const),
      })
      .map(({ route, leg }) => stall(route, leg)),
    oneOf<Route[]>(
      [
        ['protected'],
        ['notifications'],
        ['watchOpen'],
        ['watchPut'],
        ['protected', 'notifications', 'watchOpen', 'watchPut'],
        [],
        [],
      ],
      routes => refusingRoutes(...routes)
    ),
    onOff(restart),
    oneOf([-30_000, 8_000, 30_000, -10 * MIN], skew),
    oneOf([50, 55, 70, 120, -50, -70, -120], m => skew(m * MIN)),
    oneOf([0, 2_000, 45_000], ms =>
      simCommand(`keychain takes ${ms / 1000} s`, w => (w.store.slowMs = ms))
    ),
    fc
      .record({ save: fc.boolean(), read: fc.boolean(), remove: fc.boolean() })
      .map(failing =>
        simCommand(`keychain fails ${JSON.stringify(failing)}`, w =>
          Object.assign(w.store.failing, failing)
        )
      ),
    always(
      simCommand('sleep 70 min and wake without network', async w => {
        await w.sleep(70 * MIN)
        w.network.down = true
        w.wake()
      })
    ),
    onOff(on =>
      simCommand(`uploads ${on ? 'do not stop' : 'stop'} at a sign-in`, w => {
        w.desktop.loginFaults.uploadsDoNotStop = on
      })
    ),
  ]
  return [
    ...usual,
    ...(uploads ? [...withUploads, ...withUploads] : []),
    ...(faults ? withFaults : []),
  ]
}

/**
 * The faults go away. First only time passes, and a live session must recover by itself. Then the
 * window asks for the session and the user makes a request, which is when a session that ended
 * elsewhere is learnt.
 */
export async function finalViolations(world: SessionWorld<ModelDesktop>): Promise<string[]> {
  world.network.down = false
  world.network.stallNext = null
  world.network.refuseNext = null
  world.network.slowNext = null
  world.fault({
    controlApiDown: false,
    credentialRefused: false,
    minimumVersion: false,
    policyOff: null,
    databaseDown: false,
    refusingRoutes: new Set(),
  })
  Object.assign(world.store.failing, { save: false, read: false, remove: false })
  world.store.slowMs = 0
  world.desktop.loginFaults.uploadsDoNotStop = false
  // Without the event of the system no timer has run since.
  if (world.asleep) world.wake()
  const oracle = new SessionOracle(world)
  const violations: string[] = []
  await world.run(OUTDATED_WAIT_MS + 10_000)
  violations.push(...oracle.atRest(), ...oracle.recoveredAlone(), ...oracle.unheardRefusals())

  world.askForSession()
  await world.run(40_000)
  world.askForSession()
  await world.run(10_000)
  const use = async () => {
    void world.desktop.send()
    await world.run(60_000)
  }
  await use()
  await untilNoLargeBody(world)
  await use()
  await untilStreamsAreBack(world)
  violations.push(...oracle.atTheEnd())
  return [...new Set(violations)]
}

/** A large body of the current token withholds the refusals and puts off the renewal. */
async function untilNoLargeBody(world: SessionWorld<ModelDesktop>): Promise<void> {
  const { token } = world
  const credential = world.desktop.core.credential
  if (!token || !credential) return
  const onItsWay = () =>
    world.network.log.some(
      l => l.token === token && l.bodyBytes >= LARGE_BODY_BYTES && l.endedAt === undefined
    )
  const limit = renewAt(credential) + MAX_DEFERRAL_MS + 60_000
  while (world.token === token && onItsWay() && world.clock.clientNow() < limit)
    await world.run(30_000)
}

/** Each may be waiting for its next heartbeat or its next attempt. */
async function untilStreamsAreBack(world: SessionWorld<ModelDesktop>): Promise<void> {
  const back = () => {
    const { notifications, watch } = world.desktop
    const { open } = notifications
    return (
      (!notifications.wanted || (open !== null && world.serverAccepts(open.token))) &&
      (!watch.wanted || watch.open !== null)
    )
  }
  for (let i = 0; i < 90 && !back(); i += 1) await world.run(2_000)
}

export type ScenarioResult<D extends ModelDesktop = SimDesktop> = {
  world: SessionWorld<D>
  violations: string[]
}

/** Signs in, runs `commands` and judges. A `rest` that finds a violation ends the run there. */
export async function runCommands<D extends ModelDesktop = SimDesktop>(
  scheduler: StepScheduler,
  commands: Iterable<Command<D>>,
  createApp?: CreateApp<D>
): Promise<ScenarioResult<D>> {
  const world = new SessionWorld<D>(scheduler, { createApp })
  world.login('u1')
  await world.settle()
  await fc.asyncModelRun(() => ({ model: {}, real: world }), commands)
  return { world, violations: await finalViolations(world) }
}

/** The message of a run that broke something, with what happened in it. */
export function failureOf({ world, violations }: ScenarioResult<ModelDesktop>): Error | null {
  if (violations.length === 0) return null
  const oracle = new SessionOracle(world)
  oracle.atRest()
  return new Error(`${violations.join('\n  ')}\n  ${oracle.describe()}`)
}

export function sessionProperty(options: ModelOptions, onRun?: (result: ScenarioResult) => void) {
  return fc.asyncProperty(
    fc.scheduler(),
    fc.commands(commandsOf(options), { maxCommands: 60, size: 'max' }),
    async (scheduler, commands) => {
      const result = await runCommands<SimDesktop>(scheduler as unknown as StepScheduler, commands)
      onRun?.(result)
      const failure = failureOf(result)
      if (failure) throw failure
    }
  )
}
