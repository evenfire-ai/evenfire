/**
 * What an exit from a session promises, over the world of `world.ts`. Each sentence says what is broken:
 * `mutants.ts` finds its mutants by them.
 */
import fs from 'node:fs'
import {
  activate,
  activeEnvironment,
  broke,
  currentSession,
  doc,
  drain,
  keptStreams,
  nameOf,
  observe,
  openExports,
  savedSessionForgotten,
  savedSessionReturns,
  temporaryFiles,
  world,
} from './world.js'

/** Holds at every step. */
export function always() {
  observe()
  const session = currentSession()
  for (const d of world.docs)
    if (d.alive && session)
      for (const seen of d.saw)
        if (seen !== session && !world.replaced.has(seen))
          broke(`a document with ${seen} is alive with ${session} inside`)
  for (const { shown, owner } of world.notifications)
    if (shown && session && owner !== session && !world.replaced.has(owner ?? ''))
      broke(`a notification of ${owner} is shown to ${session}`)
  // Told in the very step in which main is asked, and again to a document that boots meanwhile.
  const d = doc()
  if (world.logouts > 0 && d?.alive && d.toldOfExits && !d.signingOut)
    broke('the window does not say that it is signing out')
  if (world.windows.length > 1) broke('two windows')
}

/** Each exit has its cause, by its reason. */
function exitProblems() {
  const { logout, password_updated, handoff, environment, expired } = world.asked
  const told = (reason: string) => world.exits.filter(exit => exit === reason).length
  const problems: string[] = []
  const between = (reason: string, least: number, most: number) => {
    if (told(reason) < least || told(reason) > most)
      problems.push(`${told(reason)} exits by ${reason}; expected ${least} to ${most}`)
  }
  between('logout', logout, logout)
  between('password_updated', password_updated, password_updated)
  between('environment_switch', handoff, handoff + environment)
  between('expired', 0, expired)
  return problems
}

async function signInAsAna(d: NonNullable<ReturnType<typeof doc>>) {
  const asked = d.invoke('auth:passwordLogin', { email: 'ana@example.test', password: 'good' })
  void asked.then(() => d.loadSession()).catch(() => undefined)
  await drain(always)
}
/** What is wrong once nothing is pending. It opens windows and signs in to see what comes next, so it ends the run. */
export async function atRest() {
  if (world.dead) return [...new Set(world.broken)]
  const problems = [...new Set(world.broken), ...exitProblems()]
  // One reload each at most: an exit, a crash, and a login or an environment that outlived who asked for it.
  const orphaned = world.orphanLogins + world.orphanChanges.size
  const extra = world.reloads - world.justified - world.crashes - orphaned
  // Main does not look whether the change that a window left behind did happen.
  if (extra > 0 && extra <= world.vainChanges.size)
    world.excused['reload after a change that did not happen'] += 1
  else if (extra > 0)
    problems.push(`${world.reloads} reloads for ${world.justified} exits, ${world.crashes} crashes`)
  const window = world.windows[0]
  const blank = Boolean(window && !window.webContents.doc)
  // Main gives up a window whose first load falls, as before: the user opens it again.
  world.excused['window lost in its first load'] = world.fellLoading
  if (!window && !world.closedByUser && !world.fellLoading) problems.push('the window is gone')
  // Nothing retries a reload that fails, so the window stays empty until the user opens it again.
  if (blank && !world.failedLoads) problems.push('the window is empty')
  if (temporaryFiles().length || openExports())
    problems.push(`${temporaryFiles().length} files and ${openExports()} exports are left`)
  const open = world.streams.filter(stream => !stream.signal.aborted)
  const orphans = open.filter(stream => !stream.asker?.alive).length
  if (orphans) problems.push(`${orphans} streams of dead documents are open`)
  const streaming = window?.webContents.doc?.streaming ?? 0
  // Everything the document that is there asked for goes on, and nothing else.
  if (!world.replaced.size && (keptStreams() !== streaming || open.length - orphans !== streaming))
    problems.push(`${keptStreams()} streams kept, ${open.length} open; the window has ${streaming}`)
  if (!window || blank) {
    // The user opens it again.
    window?.destroy()
    await drain(always)
    activate()
    await drain(always)
  }
  const d = doc()
  const session = currentSession()
  if (!d?.alive) return [...problems, 'no document']
  if (d.screen !== (session ? 'shell' : 'login'))
    problems.push(`the document shows ${d.screen} with ${session} in main`)
  if (!d.readyAnswered) problems.push('the document never got ready')
  if (d.signingOut) problems.push('the document still says that it is signing out')
  if (session && world.current!.place !== activeEnvironment())
    problems.push(`${session} goes on in another environment`)
  if (d.shows !== activeEnvironment())
    problems.push(`the window shows ${d.shows} with ${activeEnvironment()} active`)
  const last = world.exits.at(-1)
  if (d.screen === 'login' && last) {
    if (d.notice?.reason !== last) problems.push(`the reason is ${d.notice?.reason}, not ${last}`)
    if (d.notice?.email !== world.lastEmail)
      problems.push(`the address is ${d.notice?.email}, not ${world.lastEmail}`)
    // Each environment of this world has a name of its own.
    const warning = d.said.find(text => text.startsWith('Signed out, but'))
    const { then, still } = d.tokensLeft
    const named = warning ? then : [nameOf(world.leftPlace!)]
    if (d.notice && named.length && !named.includes(d.notice.environment))
      problems.push(`the environment is ${d.notice.environment}, not ${named}`)
    if (warning && !warning.includes(`in “${d.notice.environment}”.`))
      problems.push(`it does not say where: ${warning}`)
    if (Boolean(warning) !== still.length > 0) {
      // Nobody left it since, so nothing took the warning back.
      if (warning && then.length)
        world.excused['warning of a token that a change of environment removed'] += 1
      else problems.push(`a token remains: ${still.length > 0}; it says ${d.said}`)
    }
  }
  if (d.screen === 'login' && d.said.includes('Signed in.'))
    problems.push('it says Signed in. with nobody inside')
  if (d.screen === 'shell' && d.bootedSignedIn && d.notice)
    problems.push('the reason of an exit is told with someone inside')
  for (const { shown, owner } of world.notifications)
    if (shown && owner !== session && !world.replaced.has(owner ?? ''))
      problems.push(`a notification of ${owner} is still shown`)
  for (const [token, times] of world.setups)
    if (times !== 1) problems.push(`the setup link ${token} arrived ${times} times`)
  for (const [url, times] of world.handoffs)
    if (times !== 1) problems.push(`the environment link ${url} arrived ${times} times`)
  for (const { name, gone, received } of world.completions)
    if (received > 1 || (!gone && !received)) problems.push(`${name} arrived ${received} times`)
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
  else if (d.links.isUp) problems.push('the barrier over the links never came down')
  const expected = `${[...world.links].sort()}`
  const offered = () => `${[...d.offered].sort()}`
  if (savedSessionForgotten()) problems.push('nobody asked for the session saved here')
  if (!heldBack && offered() !== expected && !currentSession()) {
    // An EvenDrive link may wait in main for whoever signs in.
    await signInAsAna(d)
  }
  if (!heldBack && offered() !== expected)
    problems.push(`offered ${offered()}; expected ${expected}`)
  for (const { path, wanted } of world.savedArchives)
    if (fs.existsSync(path) !== wanted)
      problems.push(`an archive ${wanted ? 'is missing' : 'of a dead document was saved'}`)
  if (!(await savedSessionReturns(() => drain(always))))
    problems.push('a saved session that nobody ended did not return')
  problems.push(...new Set(world.broken.filter(b => !problems.includes(b))))
  return problems
}
