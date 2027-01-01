/**
 * What an exit from a session promises, checked at rest and at every step over the real main process
 * (testSupport/sessionExit/world.ts). SESSION_EXIT_SEEDS and SESSION_EXIT_RUNS choose a longer run.
 */
import { beforeAll, expect, it } from 'vitest'
import fc from 'fast-check'
import fs from 'node:fs'
import { claimsOf } from '../../testSupport/session/fakeSessionServer.js'
import {
  activate,
  activeEnvironment,
  broke,
  browserReturns,
  currentSession,
  currentToken,
  doc,
  drain,
  keptStreams,
  nameOf,
  observe,
  openEnvironmentLink,
  openExports,
  openUrl,
  otherEnvironment,
  pluginNotifies,
  quit,
  restart,
  savedSessionForgotten,
  savedSessionReturns,
  sleep,
  startMain,
  temporaryFiles,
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
  /** E4: with someone inside, or at the sign-in screen. */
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

/** Holds at every step. */
function always() {
  observe()
  const session = currentSession()
  for (const d of world.docs)
    if (d.alive && session)
      for (const seen of d.saw)
        if (seen !== session && !world.replaced.has(seen))
          broke(`I1 a document with ${seen} is alive with ${session} inside`)
  for (const { shown, owner } of world.notifications)
    if (shown && session && owner !== session && !world.replaced.has(owner ?? ''))
      broke(`C5 a notification of ${owner} is shown to ${session}`)
  // Told in the very step in which main is asked, and again to a document that boots meanwhile.
  const d = doc()
  if (world.logouts > 0 && d?.alive && d.toldOfExits && !d.signingOut)
    broke('I4 the window does not say that it is signing out')
  if (world.windows.length > 1) broke('I4 two windows')
}

/** Each exit has its cause, by its reason. */
function exitProblems() {
  const { logout, password_updated, handoff, environment, expired } = world.asked
  const told = (reason: string) => world.exits.filter(exit => exit === reason).length
  const problems: string[] = []
  const between = (reason: string, least: number, most: number) => {
    if (told(reason) < least || told(reason) > most)
      problems.push(`I5 ${told(reason)} exits by ${reason}; expected ${least} to ${most}`)
  }
  between('logout', logout, logout)
  between('password_updated', password_updated, password_updated)
  between('environment_switch', handoff, handoff + environment)
  between('expired', 0, expired)
  return problems
}

async function signInAsAna(d: NonNullable<ReturnType<typeof doc>>) {
  const asked = d.invoke('auth:passwordLogin', { email: 'ana@example.test', password: 'good' })
  go(asked.then(() => d.loadSession()))
  await drain(always)
}
async function atRest() {
  if (world.dead) return [...new Set(world.broken)]
  const problems = [...new Set(world.broken), ...exitProblems()]
  // One reload each at most: an exit, a crash, and a login or an environment that outlived who asked for it.
  const orphaned = world.orphanLogins + world.orphanChanges.size
  const extra = world.reloads - world.justified - world.crashes - orphaned
  // Main does not look whether the change that a window left behind did happen.
  if (extra > 0 && extra <= world.vainChanges.size)
    world.excused['reload after a change that did not happen'] += 1
  else if (extra > 0)
    problems.push(
      `I5/I7 ${world.reloads} reloads for ${world.justified} exits, ${world.crashes} crashes`
    )
  const window = world.windows[0]
  const blank = Boolean(window && !window.webContents.doc)
  // Main gives up a window whose first load falls, as before: the user opens it again.
  world.excused['window lost in its first load'] = world.fellLoading
  if (!window && !world.closedByUser && !world.fellLoading) problems.push('I4 the window is gone')
  // F4: nothing retries a reload that fails, so the window stays empty until the user opens it again.
  if (blank && !world.failedLoads) problems.push('I4 the window is empty')
  if (temporaryFiles().length || openExports())
    problems.push(`I9 ${temporaryFiles().length} files and ${openExports()} exports are left`)
  const open = world.streams.filter(stream => !stream.signal.aborted)
  const orphans = open.filter(stream => !stream.asker?.alive).length
  if (orphans) problems.push(`I9 ${orphans} streams of dead documents are open`)
  const streaming = window?.webContents.doc?.streaming ?? 0
  // Everything the document that is there asked for goes on, and nothing else.
  if (!world.replaced.size && (keptStreams() !== streaming || open.length - orphans !== streaming))
    problems.push(
      `I9 ${keptStreams()} streams kept, ${open.length} open; the window has ${streaming}`
    )
  // Main finished something for a window that had fallen, and the one in its place has unsaved text. It
  // goes on as it was, and receives what comes, until the user closes it.
  const kept = Boolean(window?.webContents.doc?.kept)
  if (kept) {
    world.excused['window that unsaved text keeps as it was'] += 1
    for (const [token, times] of world.setups)
      if (!times)
        problems.push(`I6 the setup link ${token} never arrived to the window that stayed`)
    for (const [url, times] of world.handoffs)
      if (!times)
        problems.push(`I6 the environment link ${url} never arrived to the window that stayed`)
  }
  if (!window || blank || kept) {
    // The user opens it again.
    window?.destroy()
    await drain(always)
    activate()
    await drain(always)
  }
  const d = doc()
  const session = currentSession()
  if (!d?.alive) return [...problems, 'I4 no document']
  if (d.screen !== (session ? 'shell' : 'login'))
    problems.push(`I4 the document shows ${d.screen} with ${session} in main`)
  if (!d.readyAnswered) problems.push('I4 the document never got ready')
  if (d.signingOut) problems.push('I4 the document still says that it is signing out')
  if (session && world.current!.place !== activeEnvironment())
    problems.push(`I1 ${session} goes on in another environment`)
  if (d.shows !== activeEnvironment())
    problems.push(`I6 the window shows ${d.shows} with ${activeEnvironment()} active`)
  const last = world.exits.at(-1)
  if (d.screen === 'login' && last) {
    if (d.notice?.reason !== last)
      problems.push(`I4 the reason is ${d.notice?.reason}, not ${last}`)
    if (d.notice?.email !== world.lastEmail)
      problems.push(`CA-68 the address is ${d.notice?.email}, not ${world.lastEmail}`)
    // Each environment of this world has a name of its own.
    const warning = d.said.find(text => text.startsWith('Signed out, but'))
    const { then, still } = d.tokensLeft
    const named = warning ? then : [nameOf(world.leftPlace!)]
    if (d.notice && named.length && !named.includes(d.notice.environment))
      problems.push(`I4 the environment is ${d.notice.environment}, not ${named}`)
    if (warning && !warning.includes(`in “${d.notice.environment}”.`))
      problems.push(`I4 it does not say where: ${warning}`)
    if (Boolean(warning) !== still.length > 0) {
      // Nobody left it since, so nothing took the warning back.
      if (warning && then.length)
        world.excused['warning of a token that a change of environment removed'] += 1
      else problems.push(`I4 a token remains: ${still.length > 0}; it says ${d.said}`)
    }
  }
  if (d.screen === 'login' && d.said.includes('Signed in.'))
    problems.push('I4 it says Signed in. with nobody inside')
  if (d.screen === 'shell' && d.bootedSignedIn && d.notice)
    problems.push('C3 the reason of an exit is told with someone inside')
  for (const { shown, owner } of world.notifications)
    if (shown && owner !== session && !world.replaced.has(owner ?? ''))
      problems.push(`C5 a notification of ${owner} is still shown`)
  for (const [token, times] of world.setups)
    if (times !== 1) problems.push(`I6 the setup link ${token} arrived ${times} times`)
  for (const [url, times] of world.handoffs)
    if (times !== 1) problems.push(`I6 the environment link ${url} arrived ${times} times`)
  for (const { name, gone, received } of world.completions)
    if (received > 1 || (!gone && !received)) problems.push(`I6 ${name} arrived ${received} times`)
  if (d.links.isUp && d.screen === 'login') {
    // It may stay up while nobody is inside, if a login that failed crossed its question: whoever signs in next
    // brings it down, and until then no link opens.
    world.excused['barrier up until somebody signs in'] += 1
    await signInAsAna(d)
  }
  // The barrier waits for the window and main to agree on the generation, and nobody told the window of the last one.
  const heldBack = d.links.isUp && (world.calledOff > 0 || world.crossedInVain > 0)
  if (heldBack)
    world.excused[
      world.calledOff
        ? 'barrier up after a change that did not happen'
        : 'barrier up after a login crossed in vain'
    ] += 1
  else if (d.links.isUp) problems.push('I6 the barrier over the links never came down')
  const expected = `${[...world.links].sort()}`
  const offered = () => `${[...d.offered].sort()}`
  if (savedSessionForgotten()) problems.push('I8 nobody asked for the session saved here')
  if (!heldBack && offered() !== expected && !currentSession()) {
    // An EvenDrive link may wait in main for whoever signs in.
    await signInAsAna(d)
  }
  if (!heldBack && offered() !== expected)
    problems.push(`I6 offered ${offered()}; expected ${expected}`)
  for (const { path, wanted } of world.savedArchives)
    if (fs.existsSync(path) !== wanted)
      problems.push(`I9 an archive ${wanted ? 'is missing' : 'of a dead document was saved'}`)
  if (!(await savedSessionReturns(() => drain(always))))
    problems.push('I8 a saved session that nobody ended did not return')
  problems.push(...new Set(world.broken.filter(b => !problems.includes(b))))
  return problems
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
