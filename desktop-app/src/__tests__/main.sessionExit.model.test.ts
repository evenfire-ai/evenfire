/**
 * What an exit from a session promises, checked at rest and at every step
 * (testSupport/sessionExit/atRest.ts) over the real main process (world.ts).
 * SESSION_EXIT_SEEDS and SESSION_EXIT_RUNS choose a longer run.
 */
import { beforeAll, expect, it } from 'vitest'
import fc from 'fast-check'
import fs from 'node:fs'
import { claimsOf } from '../../testSupport/session/fakeSessionServer.js'
import { always, atRest } from '../../testSupport/sessionExit/atRest.js'
import {
  activate,
  browserReturns,
  currentSession,
  currentToken,
  doc,
  drain,
  observe,
  openEnvironmentLink,
  openUrl,
  otherEnvironment,
  pluginNotifies,
  quit,
  restart,
  sleep,
  startMain,
  world,
} from '../../testSupport/sessionExit/world.js'

type Model = { serial: number; ran: number; quitAt: number | null }
type Real = object
const contents = () => world.windows[0]?.webContents
/** In the background, as a user or a server acts: the next command does not wait for it. */
const go = (promise: Promise<unknown>) => void promise.catch(() => undefined)
const link = 'evenfire://desktop-setup?email=new%40example.test&authorizationToken='

const actions: Record<string, (m: Model) => void> = {
  goodLogin: () => signIn('good'),
  badLogin: () => signIn('bad'),
  menuLogout() {
    const d = shell()
    if (!d || d.busy) return
    d.busy = true
    go(d.invoke('auth:logout'))
  },
  /** The user accepts the environment of a link: the logout carries it to the next window. */
  environmentLogout(m) {
    const d = shell()
    // The renderer takes no link until it has started.
    if (!d || d.busy || !d.readyAnswered) return
    d.busy = true
    const externalRestApiBaseUrl = `https://linked-${(m.serial += 1)}.example.test`
    go(d.invoke('auth:logout', { nextEnvironment: { externalRestApiBaseUrl, appName: 'Linked' } }))
  },
  environmentLink: m => openEnvironmentLink(`https://linked-${(m.serial += 1)}.example.test`),
  choiceUnsaved: () => void (world.choiceUnsaved = true),
  choiceSaved: () => void (world.choiceUnsaved = false),
  linkLogout() {
    world.asked.password_updated += 1
    openUrl('evenfire://logout')
  },
  /** With someone inside, or at the sign-in screen. */
  changeEnvironment() {
    const d = doc()
    if (!d?.alive || d.screen === 'boot' || d.busy || d.view.phase === 'redeeming') return
    go(d.changeEnvironment('auth:selectRuntimeConfig', { optionId: otherEnvironment() }))
  },
  serverEnds() {
    const session = currentSession()
    if (!session) return
    world.asked.expired += 1
    endOnServer()
    go(world.service.sessionCore.checkSession())
  },
  /** A `/me` that says nothing about the session is no exit. */
  serverSaysNothing() {
    if (!currentSession()) return
    world.noVerdict = true
    go(world.service.sessionCore.checkSession().finally(() => (world.noVerdict = false)))
  },
  /** The token expires, and the renewal holds the queue that every exit waits for. */
  sleep: () => sleep(),
  removalFails: () => void (world.removalFails = true),
  removalWorks: () => void (world.removalFails = false),
  uploadsFail: () => void (world.uploadsFail = true),
  uploadsWork: () => void (world.uploadsFail = false),
  serverSlow: () => void (world.serverSlow = true),
  meDown: () => void (world.meDown = true),
  meUp: () => void (world.meDown = false),
  crash: () => contents()?.crash(),
  close: () => world.windows[0]?.close(),
  reopen: () => activate(),
  reloadFails: () => void (world.loadsFail = 1),
  unsavedText() {
    const d = doc()
    if (d?.alive && d.screen === 'shell') d.unsavedText = true
  },
  appLink(m) {
    const appRef = `ns/app-${(m.serial += 1)}`
    observe()
    world.links.push(appRef)
    openUrl(`evenfire://app/${appRef}`)
  },
  driveLink(m) {
    const uri = `gfs://main/${(m.serial += 1).toString(16).padStart(32, '0')}`
    observe()
    world.links.push(uri)
    openUrl(`evenfire://files?uri=${encodeURIComponent(uri)}`)
  },
  setupLink(m) {
    // Main remembers each setup by its token, and the runs share one process.
    const token = `${(world.serial += 1)}`
    world.setups.set(token, 0)
    openUrl(`${link}${token}`)
  },
  mcpOauth(m) {
    const name = `mcp-${(m.serial += 1)}`
    observe()
    world.completions.push({ name, gone: false, received: 0 })
    openUrl(`clerum://oauth-completed?clientId=c&provider=p&source=mcp&mcpServerName=${name}`)
  },
  browserStart() {
    const d = doc()
    if (!d?.alive || d.screen !== 'login' || d.busy || d.view.phase === 'redeeming') return
    go(
      d
        .invoke('auth:startBrowserSignIn')
        .then(({ attemptId }) => d.browser({ attemptId, phase: 'waiting' }))
    )
  },
  browserReturns: () => browserReturns(true),
  browserRefused: () => browserReturns(false),
  openStream(m) {
    const d = shell()
    if (d && d.streaming < 4) go(d.stream((m.serial += 1)))
  },
  exportZip() {
    const d = shell()
    if (d && d.exporting < 2) go(d.export())
  },
  notify() {
    const d = doc()
    if (!d?.alive || d.screen !== 'shell') return
    const id = `n-${(world.serial += 1)}`
    d.handlers.add(id)
    const actions = [{ action: 'approve', title: 'Approve' }]
    go(d.invoke('notifications:show', { id, title: 'needs approval', actions }))
  },
  /** Also one that main has just taken away: the click may have been on its way. */
  clickNotification: () => world.notifications.at(-1)?.click('action'),
  clickOnNotification: () => world.notifications.at(-1)?.click('click'),
  pluginNotify: () => go(pluginNotifies()),
  /** An action whose answer makes the document ask for more. */
  approve() {
    const d = doc()
    if (!d?.alive || d.screen !== 'shell') return
    const decide = { approvalId: 'ap-1', decision: 'approve' }
    go(d.invoke('approvals:decide', decide).then(() => d.invoke('approvals:decide', decide)))
  },
}
function shell() {
  const d = doc()
  return d?.alive && d.screen === 'shell' ? d : null
}
/** Its session ends on the server, by another device or an administrator. */
function endOnServer() {
  world.server.endElsewhere(claimsOf(currentToken()!).sid)
}
function signIn(password: 'good' | 'bad') {
  const d = doc()
  if (!d?.alive || d.screen !== 'login' || d.busy || d.view.phase === 'redeeming') return
  d.busy = true
  d.signingIn = true
  d.error = null
  const user = world.serial % 2 ? 'ana' : 'bea'
  go(
    d
      .invoke('auth:passwordLogin', { email: `${user}@example.test`, password })
      .then(
        () => d.loadSession(),
        error => void (d.error = error.message)
      )
      .finally(() => (d.busy = d.signingIn = false))
  )
}
/** What a step sets off, and waits for nothing, is over before the next one: each stands for milliseconds. */
async function untilItSettles(run: () => Promise<void>) {
  await run()
  for (let i = 0; i < 60; i += 1) await null
}
class Act implements fc.AsyncCommand<Model, Real> {
  constructor(readonly name: string) {}
  check = () => true
  async run(m: Model) {
    if (world.dead) return
    if (m.ran++ === m.quitAt) return quit()
    actions[this.name]!(m)
  }
  toString = () => this.name
}

beforeAll(startMain, 60_000)

const seeds = (process.env.SESSION_EXIT_SEEDS ?? '1').split(',').map(Number)
const runs = Number(process.env.SESSION_EXIT_RUNS ?? 1500)
it.each(seeds)(
  `seed %i, ${runs} runs`,
  async seed => {
    const seen: Record<string, number> = {}
    const commands = fc.commands(
      // A browser sign-in needs three of them in a row, so they come up more often.
      [...Object.keys(actions), 'browserStart', 'browserReturns', 'browserReturns'].map(name =>
        fc.constant(new Act(name))
      ),
      { maxCommands: 30, size: 'max' }
    )
    const quits = fc.oneof(
      { arbitrary: fc.constant(null), weight: 5 },
      { arbitrary: fc.nat(29), weight: 1 }
    )
    const starts = fc.nat(5).map(n => n === 0)
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler({ act: untilItSettles }),
        commands,
        quits,
        starts,
        async (s, cmds, quitAt, elsewhere) => {
          await restart()
          const model: Model = { serial: 0, ran: 0, quitAt }
          world.s = s as never
          world.look = always
          // Every run starts with someone inside.
          actions.goodLogin!(model)
          await drain(always)
          // Some go on from the sign-in screen of the environment where somebody is saved.
          for (const name of elsewhere ? ['menuLogout', 'changeEnvironment'] : []) {
            actions[name]!(model)
            await drain(always)
          }
          await fc.scheduledModelRun(s, () => ({ model, real: {} }), cmds)
          await drain(always)
          // A mutant has to die by its own cause, not by whatever else it upsets first.
          const cause = new RegExp(process.env.SESSION_EXIT_CAUSE ?? '')
          const problems = (await atRest()).filter(problem => cause.test(problem))
          for (const [key, value] of Object.entries({
            exits: world.exits.length,
            'two exits or more': Number(world.exits.length > 1),
            crashes: world.crashes,
            renewals: world.renewals,
            'orphan logins': world.orphanLogins,
            'orphan changes': world.orphanChanges.size,
            setups: world.setups.size,
            reloads: world.reloads,
            quits: Number(world.dead),
            'windows kept by unsaved text': world.docs.filter(d => d.kept).length,
            'quits held': world.quits - Number(world.dead),
            'tokens kept': world.kept.size,
            browser: world.docs.filter(d => d.said.includes('Signed in.')).length,
            'environments changed': world.asked.environment,
            handoffs: world.handoffs.size,
            exports: world.exports,
            'exports of the dead': world.docs.filter(d => !d.alive && d.exporting).length,
            completions: world.completions.length,
            streams: world.streams.length,
            'restores asked': world.restores,
            'dan inside': world.docs.filter(d => [...d.saw].some(id => id.startsWith('dan')))
              .length,
            ...world.excused,
            logins: world.docs.filter(d => d.saw.size).length,
          }))
            seen[key] = (seen[key] ?? 0) + value
          expect(problems).toEqual([])
        }
      ),
      { seed, numRuns: runs, endOnFailure: Boolean(process.env.SESSION_EXIT_CAUSE) }
    )
    if (process.env.SESSION_EXIT_SEEDS)
      process.stdout.write(`session exits, seed ${seed}: ${JSON.stringify(seen)}\n`)
  },
  3_600_000
)
