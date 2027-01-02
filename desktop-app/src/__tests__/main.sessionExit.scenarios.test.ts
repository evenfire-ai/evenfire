/**
 * Orders of an exit that the model (main.sessionExit.model.test.ts) finds only once in thousands of
 * runs, step by step, and what is left as it is (titles that start with "left:"). Same world.
 */
import { beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { claimsOf } from '../../testSupport/session/fakeSessionServer.js'
import { always, atRest } from '../../testSupport/sessionExit/atRest.js'
import {
  Doc,
  activate,
  activeEnvironment,
  browserReturns,
  currentSession,
  currentToken,
  doc,
  inOrder,
  keptStreams,
  observe,
  openEnvironmentLink,
  openExports,
  openUrl,
  otherEnvironment,
  pluginNotifies,
  restart,
  sleep,
  startMain,
  temporaryFiles,
  world,
} from '../../testSupport/sessionExit/world.js'
import { createDesktopEnvironmentSetupHandler } from '../../ui/src/hooks/domain/desktopEnvironmentHandoff.js'

type Step = { label: string; go: () => void }
let steps: Step[] = []
const settle = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve))
}
/** Lets the first pending step whose label matches go on. */
async function let_(label: RegExp) {
  await settle()
  const index = steps.findIndex(step => label.test(step.label))
  if (index < 0) throw new Error(`no ${label} among ${steps.map(step => step.label).join(', ')}`)
  steps.splice(index, 1)[0]!.go()
  await settle()
}
async function letAll(but = /^$/) {
  for (;;) {
    await settle()
    const next = steps.find(step => !but.test(step.label))
    if (!next) return
    await let_(new RegExp(`^${next.label.replace(/[^\w ]/g, '.')}$`))
  }
}
let getDesktopRuntimeConfigState: typeof import('../config.js').getDesktopRuntimeConfigState
beforeAll(async () => {
  const clean = await startMain()
  ;({ getDesktopRuntimeConfigState } = await import('../config.js'))
  return clean
}, 60_000)
beforeEach(async () => {
  // A test that failed half way leaves main waiting for a step.
  await letAll()
  await restart()
  world.look = observe
  forTwo = `late-${(setups += 1)}1`
  steps = []
  world.s = {
    schedule: (task: Promise<unknown>, label = '') =>
      new Promise(resolve => steps.push({ label, go: () => resolve(task) })),
    count: () => steps.length,
    waitOne: async () => undefined,
  } as never
})
/** The session ends on the server, and main asks about it. */
function endOnServer() {
  world.server.endElsewhere(claimsOf(currentToken()!).sid)
  void world.service.sessionCore.checkSession()
}
const signIn = (user: string) =>
  doc()!
    .invoke('auth:passwordLogin', { email: `${user}@example.test`, password: 'x' })
    .then(
      () => 'in',
      error => error.message as string
    )

/** Something else is at main's queue: what is asked now waits, and has not begun. Returns the end of it. */
function turnTaken() {
  let end = () => {}
  void world.service.withNativeAuthEnvironmentCommit(() => new Promise<void>(go => (end = go)))
  return () => end()
}
async function inside(user: string) {
  void signIn(user).then(() => doc()!.loadSession())
  await letAll()
  expect(currentSession()).toMatch(new RegExp(`^${user}`))
}
const ask = (channel: string, payload?: unknown) =>
  void doc()!
    .invoke(channel, payload)
    .catch(() => undefined)
const newWindow = async () => {
  // Five seconds later: before, main does not try again.
  world.service.savedSessionRestoreAttemptedAtMs = -Infinity
  world.windows[0]!.close()
  activate()
  await letAll()
}

it('the transfer of an export ends with its document, and its file and its place go at once', async () => {
  await inside('ana')
  void doc()!.export()
  await letAll(/^bytes of/)
  expect(temporaryFiles()).toHaveLength(1)
  doc()!.window.webContents.crash()
  expect({ files: temporaryFiles().length, open: openExports() }).toEqual({ files: 0, open: 0 })
  expect(world.transfer!.aborted).toBe(true)
  await letAll()
})

/** Ana leaves an environment that keeps her token, and the change of environment fails to remove it again. */
async function anaStaysSaved() {
  await inside('ana')
  world.removalFails = true
  // Nor does the server end it: otherwise her token would be good for nothing.
  world.serverSlow = true
  ask('auth:logout')
  await letAll()
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll()
}

it('Bea signs in and out in another environment, and Ana is not back on the return to hers', async () => {
  await anaStaysSaved()
  await inside('bea')
  ask('auth:logout')
  await letAll()
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll()
  await newWindow()
  expect(currentSession()).toBeNull()
})

it('nor with nobody else, once a window opened in the other environment', async () => {
  await anaStaysSaved()
  await newWindow()
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll()
  expect(currentSession()).toBeNull()
  await newWindow()
  expect(currentSession()).toBeNull()
  // Whoever signs in there again can be restored again.
  await inside('ana')
})

it('a setup link that comes while main removes the token of Ana waits for the next window', async () => {
  await inside('ana')
  const old = doc()!
  endOnServer()
  await letAll(/^remove the token/)
  expect({ session: currentSession(), alive: old.alive }).toEqual({ session: null, alive: true })
  world.setups.set('late', 0)
  openUrl('evenfire://desktop-setup?email=new%40example.test&authorizationToken=late')
  expect(world.setups.get('late')).toBe(0)
  await letAll()
  expect(old.alive).toBe(false)
  expect(world.setups.get('late')).toBe(1)
})

it('left: a password login that crosses a good browser sign-in takes its place in the same window', async () => {
  ask('auth:startBrowserSignIn')
  await letAll()

  browserReturns(true)
  await letAll(/asks auth:getSessionState/)
  const same = doc()!
  expect({ session: currentSession()?.slice(0, 3), screen: same.screen }).toEqual({
    session: 'eva',
    screen: 'login',
  })
  void signIn('ana').then(() => same.loadSession())
  await letAll()
  expect(currentSession()).toMatch(/^ana/)
  expect(world.exits).toEqual([])
  expect([...same.saw].map(id => id.slice(0, 3))).toEqual(['eva', 'ana'])
})

it('nor does a link go to a window that falls and boots meanwhile', async () => {
  await inside('ana')
  endOnServer()
  await letAll(/^remove the token/)
  doc()!.window.webContents.crash()
  await letAll(/^remove the token/)
  const between = doc()!
  expect({ screen: between.screen, asked: between.readyAnswered }).toEqual({
    screen: 'login',
    asked: true,
  })
  world.setups.set('late', 0)
  openUrl('evenfire://desktop-setup?email=new%40example.test&authorizationToken=late')
  expect(world.setups.get('late')).toBe(0)
  await letAll()
  expect(between.alive).toBe(false)
  expect(world.setups.get('late')).toBe(1)
})

it.each([
  ['status', 0],
  ['activity', 1],
  ['progress', 2],
  ['notifications', 3],
])('the %s stream of a window that falls ends with it, open or still opening', async (_, kind) => {
  await inside('ana')
  const open = () => world.streams.filter(stream => !stream.signal.aborted).length
  void doc()!.stream(kind)
  await letAll()
  expect({ kept: keptStreams(), open: open() }).toEqual({ kept: 1, open: 1 })
  void doc()!.stream(kind)
  await letAll(/^RPC token|^a stream of/)
  expect(keptStreams()).toBe(2)
  doc()!.window.webContents.crash()
  expect({ kept: keptStreams(), open: open() }).toEqual({ kept: 0, open: 0 })
  await letAll()
  expect(currentSession()).toMatch(/^ana/)
  void doc()!.stream(kind)
  await letAll()
  expect({ kept: keptStreams(), open: open(), ever: world.streams.length }).toEqual({
    kept: 1,
    open: 1,
    ever: 2,
  })
})

it('a restore that waits its turn while the user goes back to the environment of Ana does not bring her in', async () => {
  await anaStaysSaved()
  // Five seconds later, so that the next window asks.
  world.service.savedSessionRestoreAttemptedAtMs = -Infinity
  // The change of environment waits its turn, and the restore behind it.
  const goOn = turnTaken()
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await let_(/asks auth:selectRuntimeConfig/)
  ask('auth:getSessionState')
  await let_(/asks auth:getSessionState/)
  goOn()
  await letAll()
  expect(currentSession()).toBeNull()
})

it('a password login whose turn comes when its window is being replaced sends nothing and lets nobody in', async () => {
  ask('auth:startBrowserSignIn')
  await letAll()
  browserReturns(true)
  await letAll(/asks auth:getSessionState/)
  const old = doc()!
  void old.loadSession()
  const goOn = turnTaken()
  // Asked while the window stays, and the exit comes behind it.
  const login = signIn('ana')
  await let_(/asks auth:passwordLogin/)
  await let_(/asks auth:getSessionState/)
  openUrl('evenfire://logout')
  goOn()
  const logins = world.logins
  await letAll(/commits$/)
  expect({ session: currentSession(), alive: old.alive }).toEqual({ session: null, alive: true })
  expect(await login).toContain('document_replaced')
  expect(world.logins).toBe(logins)
  await letAll()
  expect({ screen: doc()!.screen, reason: doc()!.notice.reason }).toEqual({
    screen: 'login',
    reason: 'password_updated',
  })
  // The window that took its place is not refused.
  await inside('ana')
  expect(doc()!.window.webContents.replacing()).toBe(false)
})

it('a browser sign-in whose turn comes when its window has fallen does not open the browser', async () => {
  const goOn = turnTaken()
  ask('auth:startBrowserSignIn')
  await let_(/asks auth:startBrowserSignIn/)
  doc()!.window.webContents.crash()
  goOn()
  await letAll()
  expect(world.browserPages).toEqual([])
  ask('auth:startBrowserSignIn')
  await letAll()
  expect(world.browserPages).toHaveLength(1)
})

it('a window asks for the session and its turn comes when it is being replaced: only the next one gets it', async () => {
  const old = doc()!
  world.service.savedSessionRestoreAttemptedAtMs = -Infinity
  const goOn = turnTaken()
  openUrl('evenfire://logout')
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await let_(/asks auth:selectRuntimeConfig/)
  ask('auth:getSessionState')
  await let_(/asks auth:getSessionState/)
  goOn()
  await letAll(/commits$/)
  expect({ session: currentSession(), alive: old.alive }).toEqual({ session: null, alive: true })
  await letAll()
  expect(currentSession()).toMatch(/^dan/)
  expect(doc()!.screen).toBe('shell')
})

/** Runs `meanwhile` once a restore has asked for its turn and before it gets it. */
function beforeItsTurn(meanwhile: () => void) {
  const { service } = world
  const once = service.restoreSavedSessionOnce.bind(service)
  const spy = vi.spyOn(service, 'restoreSavedSessionOnce').mockImplementationOnce(options => {
    const answer = once(options)
    meanwhile()
    return answer
  })
  const read = vi.spyOn(service.tokenStore, 'getSessionToken')
  onTestFinished(() => {
    spy.mockRestore()
    read.mockRestore()
  })
  service.savedSessionRestoreAttemptedAtMs = -Infinity
  return () => read.mock.calls.length
}

it('a restore whose turn comes after an exit was asked for brings nobody into the window that goes', async () => {
  void doc()!.changeEnvironment('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll()
  const old = doc()!
  const reads = beforeItsTurn(() => openUrl('evenfire://logout'))
  void old.loadSession()
  await letAll()
  expect({ reads: reads(), saw: [...old.saw], alive: old.alive }).toEqual({
    reads: 0,
    saw: [],
    alive: false,
  })
  expect(doc()!.screen).toBe('login')
})

it('a window that asks for the session on its way out of an environment leaves the one saved in the next to its successor', async () => {
  await inside('ana')
  const old = doc()!
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll(/^remove the token/)
  // As the renderer does when main tells it that the session is no longer valid.
  void old.loadSession()
  await letAll(/commits$/)
  expect({ session: currentSession(), alive: old.alive }).toEqual({ session: null, alive: true })
  await letAll()
  expect([...old.saw].map(id => id.slice(0, 3))).toEqual(['ana'])
  expect([...doc()!.saw].map(id => id.slice(0, 3))).toEqual(['dan'])
})

it('a link that comes during a logout with nobody inside, just before the reload, waits for the next window', async () => {
  // Main writes what it learnt of the environment at the end of a logout: that is the wait.
  let write = () => {}
  const pending = new Promise<void>(resolve => (write = resolve))
  const commit = vi
    .spyOn(world.service, 'commitPendingRuntimeConfigDiscoveryIfSafe')
    .mockImplementationOnce(() => pending)
  onTestFinished(() => {
    write()
    commit.mockRestore()
  })
  const old = doc()!
  openUrl('evenfire://logout')
  await letAll()
  expect(commit).toHaveBeenCalled()
  expect({ alive: old.alive, replacing: old.window.webContents.replacing() }).toEqual({
    alive: true,
    replacing: false,
  })
  world.setups.set('late', 0)
  openUrl('evenfire://desktop-setup?email=new%40example.test&authorizationToken=late')
  openUrl('evenfire://app/ns/late')
  expect(world.setups.get('late')).toBe(0)
  write()
  await letAll()
  expect(old.alive).toBe(false)
  expect(world.setups.get('late')).toBe(1)
  expect(doc()!.offered).toEqual(['ns/late'])
})

it('left: a window that boots while a login runs is not given the saved session, and stays signed out if it fails', async () => {
  world.service.savedSessionRestoreAttemptedAtMs = -Infinity
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll()
  ask('auth:startBrowserSignIn')
  await letAll()
  browserReturns(false)
  await settle()
  doc()!.window.webContents.crash()
  await letAll(/^redeem/)
  await letAll()
  expect({ session: currentSession(), screen: doc()!.screen }).toEqual({
    session: null,
    screen: 'login',
  })
  await newWindow()
  expect(currentSession()).toMatch(/^dan/)
})

const setup = (token: string) => {
  world.setups.set(token, 0)
  openUrl(`evenfire://desktop-setup?email=new%40example.test&authorizationToken=${token}`)
}
/** The setup of this link is for the second environment. */
let forTwo = ''
let setups = 0

it.each(['menu', 'link'])(
  'a setup link during a slow logout by %s goes to the next window, which shows its environment',
  async how => {
    await inside('ana')
    const old = doc()!
    world.serverSlow = true
    if (how === 'menu') {
      ask('auth:logout')
      await let_(/asks auth:logout/)
    } else openUrl('evenfire://logout')
    // The token goes, the server does not answer, and an upload still has to stop.
    await letAll(/^logout of|^the uploads stop/)
    setup(forTwo)
    expect({ arrived: world.setups.get(forTwo), alive: old.alive }).toEqual({
      arrived: 0,
      alive: true,
    })
    await letAll(/^the uploads stop/)
    expect({ arrived: world.setups.get(forTwo), session: currentSession()?.slice(0, 3) }).toEqual({
      arrived: 0,
      session: 'ana',
    })
    await letAll()
    expect({ alive: old.alive, arrived: world.setups.get(forTwo) }).toEqual({
      alive: false,
      arrived: 1,
    })
    expect(activeEnvironment()).toContain('two')
    expect({ shows: doc()!.shows, screen: doc()!.screen }).toEqual({
      shows: activeEnvironment(),
      screen: 'login',
    })
    expect(world.broken).toEqual([])
  }
)

it('a window that falls while a logout waits comes back with who is still inside, and leaves with her', async () => {
  await inside('ana')
  openUrl('evenfire://logout')
  await letAll(/^the uploads stop/)
  doc()!.window.webContents.crash()
  await letAll(/^the uploads stop/)
  const between = doc()!
  expect({ screen: between.screen, asked: between.readyAnswered }).toEqual({
    screen: 'shell',
    asked: true,
  })
  setup(forTwo)
  expect(world.setups.get(forTwo)).toBe(0)
  await letAll()
  expect({
    alive: between.alive,
    screen: doc()!.screen,
    arrived: world.setups.get(forTwo),
  }).toEqual({
    alive: false,
    screen: 'login',
    arrived: 1,
  })
})

it('a logout whose every step fails, and a second one behind it, end in a window that receives links', async () => {
  await inside('ana')
  world.removalFails = world.uploadsFail = world.serverSlow = true
  ask('auth:logout')
  await let_(/asks auth:logout/)
  openUrl('evenfire://logout')
  await letAll()
  expect({ session: currentSession(), screen: doc()!.screen, exits: world.exits }).toEqual({
    session: null,
    screen: 'login',
    exits: ['logout', 'password_updated'],
  })
  setup(forTwo)
  expect(world.setups.get(forTwo)).toBe(1)
})

it('an environment that does not change after all gives the window what waited', async () => {
  await inside('ana')
  const same = doc()!
  world.uploadsFail = true
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll(/^the uploads stop/)
  setup(forTwo)
  expect(world.setups.get(forTwo)).toBe(0)
  await letAll()
  expect({ session: currentSession()?.slice(0, 3), same: doc() === same }).toEqual({
    session: 'ana',
    same: true,
  })
  expect(world.setups.get(forTwo)).toBe(1)
  world.uploadsFail = false
})

it('nor does it give anything while a logout waits behind the change that failed', async () => {
  await inside('ana')
  const old = doc()!
  world.uploadsFail = true
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll(/^the uploads stop/)
  openUrl('evenfire://logout')
  await let_(/^the uploads stop/)
  setup(forTwo)
  expect({ arrived: world.setups.get(forTwo), signingOut: old.signingOut }).toEqual({
    arrived: 0,
    signingOut: true,
  })
  await letAll()
  expect({ alive: old.alive, arrived: world.setups.get(forTwo) }).toEqual({
    alive: false,
    arrived: 1,
  })
  expect(world.broken).toEqual([])
})

it('a change of environment at the sign-in screen leaves behind the links of the one before', async () => {
  openUrl('evenfire://app/ns/of-one')
  openUrl(`evenfire://files?uri=${encodeURIComponent(`gfs://main/${'c'.repeat(32)}`)}`)
  await letAll()
  expect(doc()!.offered).toHaveLength(2)
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll()
  // The renderer is told, because no reload does it.
  expect(doc()!.offered).toEqual([])
  await inside('bea')
  await newWindow()
  expect(doc()!.offered).toEqual([])
})

it('a setup changes the environment and leaves behind the links of the one before, but not other setups', async () => {
  openUrl('evenfire://app/ns/of-one')
  openUrl(`evenfire://files?uri=${encodeURIComponent(`gfs://main/${'c'.repeat(32)}`)}`)
  setup(forTwo)
  setup('late-3')
  await letAll()
  expect(activeEnvironment()).toContain('two')
  expect({ shows: doc()!.shows, offered: doc()!.offered }).toEqual({
    shows: activeEnvironment(),
    offered: [],
  })
  expect([...world.setups.values()]).toEqual([1, 1])
  expect(world.reloads).toBe(0)
})

it('a setup for the environment that is active keeps its links', async () => {
  openUrl('evenfire://app/ns/of-one')
  setup('late-2')
  await letAll()
  expect(activeEnvironment()).toBe('https://api.example.test')
  expect(doc()!.offered).toEqual(['ns/of-one'])
})

it('a setup that the window asked for just before a logout is dropped, and the next window shows what is active', async () => {
  setup(forTwo)
  await let_(/asks auth:completeDesktopSetup/)
  await letAll(/^setup /)
  openUrl('evenfire://logout')
  // The logout moved the generation, so main refuses the answer when it comes.
  await letAll(/^setup /)
  const next = doc()
  await letAll()
  expect(activeEnvironment()).not.toContain('two')
  expect(doc()!.shows).toBe(activeEnvironment())
  // Nothing changed, and somebody may be typing there.
  expect(doc()).toBe(next)
})

it('a window whose first load falls is given up, as in Electron, and the next one starts well', async () => {
  world.windows[0]!.destroy()
  activate()
  await letAll(/^load 1 stops/)
  doc()!.window.webContents.crash()
  await settle()
  expect(world.windows).toHaveLength(0)
  await letAll()
  activate()
  await letAll()
  expect(doc()!.readyAnswered).toBe(true)
})

it('an environment saved with Ana inside reloads the window once, however long main goes on learning about it', async () => {
  await inside('ana')
  ask('auth:saveRuntimeConfig', {
    externalRestApiBaseUrl: 'https://api-two.example.test',
    rpcProxyBaseUrl: '',
    appName: 'two',
  })
  await letAll(/says of itself/)
  const next = doc()!
  await letAll()
  expect(doc()).toBe(next)
  expect({ reloads: world.reloads, shows: next.shows }).toEqual({
    reloads: 1,
    shows: activeEnvironment(),
  })
})

it('left: a setup link in the middle of a login frees the form, and a second login takes the place of the first', async () => {
  const d = doc()!
  d.signingIn = true
  void signIn('ana')
  await letAll(/^save the token|^auth:passwordLogin answers/)
  await let_(/^save the token/)
  setup(forTwo)
  await letAll(/^auth:passwordLogin answers/)
  // Main refuses the setup, with Ana inside, and the window has not heard of her yet.
  expect({ busy: d.busy, screen: d.screen, who: currentSession()?.slice(0, 3) }).toEqual({
    busy: false,
    screen: 'login',
    who: 'ana',
  })
  void signIn('bea')
  await letAll()
  expect(currentSession()).toMatch(/^bea/)
  expect(world.exits).toEqual([])
  expect(world.excused['login again in a form that a setup freed']).toBe(1)
})

it('a restore that did try keeps its five seconds, whoever asks next', async () => {
  world.service.savedSessionRestoreAttemptedAtMs = -Infinity
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll()
  const read = vi.spyOn(world.service.tokenStore, 'getSessionToken')
  onTestFinished(() => read.mockRestore())
  // The server says nothing about whoever is saved, so they are not in and stay saved.
  world.noVerdict = true
  doc()!.window.webContents.crash()
  await letAll()
  expect({ screen: doc()!.screen, reads: read.mock.calls.length }).toEqual({
    screen: 'login',
    reads: 1,
  })
  world.noVerdict = false
  doc()!.window.webContents.crash()
  await letAll()
  expect({ screen: doc()!.screen, reads: read.mock.calls.length }).toEqual({
    screen: 'login',
    reads: 1,
  })
  await newWindow()
  expect(currentSession()).toMatch(/^dan/)
  expect(read).toHaveBeenCalledTimes(2)
})

it.each([
  ['a setup link', () => setup(forTwo)],
  [
    'a choice',
    () =>
      void doc()!.changeEnvironment('auth:selectRuntimeConfig', { optionId: otherEnvironment() }),
  ],
])(
  '%s to an environment where somebody is saved leaves main as the window shows it: signed out',
  async (_, change) => {
    change()
    await letAll()
    expect(activeEnvironment()).toContain('two')
    expect({ session: currentSession(), screen: doc()!.screen, shows: doc()!.shows }).toEqual({
      session: null,
      screen: 'login',
      shows: activeEnvironment(),
    })
    expect(doc()!.links.isUp).toBe(false)
    // Whoever is saved comes back when a window starts.
    await newWindow()
    expect({ session: currentSession()?.slice(0, 3), screen: doc()!.screen }).toEqual({
      session: 'dan',
      screen: 'shell',
    })
  }
)

it('links that come while the barrier waits for main are offered once, and the ones before it are not', async () => {
  world.saved.clear()
  openUrl('evenfire://app/ns/before')
  setup(forTwo)
  await letAll(/asks auth:getSession|asks auth:getRuntimeConfigState/)
  expect(doc()!.links.isUp).toBe(true)
  const drive = `gfs://main/${'d'.repeat(32)}`
  openUrl('evenfire://app/ns/after')
  openUrl(`evenfire://files?uri=${encodeURIComponent(drive)}`)
  expect(doc()!.offered).toEqual([])
  await letAll()
  // The EvenDrive link waits in main for whoever signs in.
  expect(doc()!.offered).toEqual(['ns/after'])
  await inside('bea')
  expect(doc()!.offered).toEqual(['ns/after', drive])
  expect(world.broken).toEqual([])
})

it('an environment chosen with Ana inside reloads the window once', async () => {
  await inside('ana')
  world.saved.clear()
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll()
  expect({ reloads: world.reloads, exits: world.exits, orphans: world.orphanChanges.size }).toEqual(
    {
      reloads: 1,
      exits: ['environment_switch'],
      orphans: 0,
    }
  )
  expect(doc()!.shows).toBe(activeEnvironment())
})

it('a window that falls while main asks who is saved leaves that question to the next one', async () => {
  void doc()!.changeEnvironment('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll()
  const read = vi.spyOn(world.service.tokenStore, 'getSessionToken')
  onTestFinished(() => read.mockRestore())
  world.service.savedSessionRestoreAttemptedAtMs = -Infinity
  doc()!.window.webContents.crash()
  await letAll(/^[/]me of/)
  doc()!.window.webContents.crash()
  world.service.savedSessionRestoreAttemptedAtMs = -Infinity
  await letAll(/^[/]me of/)
  await letAll()
  expect({ reads: read.mock.calls.length, screen: doc()!.screen, broken: world.broken }).toEqual({
    reads: 1,
    screen: 'shell',
    broken: [],
  })
})

it('left: a change that does not happen, with somebody who has just come in, keeps the links that wait from opening', async () => {
  world.saved.clear()
  void doc()!.changeEnvironment('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll(/asks auth:getSessionGeneration/)
  openUrl('evenfire://app/ns/waits')
  void signIn('ana').then(() => doc()!.loadSession())
  await letAll(/asks auth:getSessionGeneration/)
  expect({ screen: doc()!.screen, up: doc()!.links.isUp }).toEqual({ screen: 'shell', up: true })
  world.uploadsFail = true
  void doc()!.changeEnvironment('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await let_(/asks auth:selectRuntimeConfig/)
  await letAll()
  expect({ up: doc()!.links.isUp, offered: doc()!.offered }).toEqual({ up: true, offered: [] })
  // Main still has the link: the next window offers it.
  await newWindow()
  expect(doc()!.offered).toEqual(['ns/waits'])
})

it('the answer that main denies to a window that fell does not serve the next one, which tries once for itself', async () => {
  void doc()!.changeEnvironment('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll()
  // Something else takes the turn behind the question, so that its answer is still to come.
  let goOn = () => {}
  onTestFinished(() => goOn())
  const reads = beforeItsTurn(() => {
    doc()!.window.webContents.crash()
    goOn = turnTaken()
  })
  ask('auth:getSessionState')
  await letAll()
  expect(doc()!.screen).toBe('boot')
  goOn()
  await letAll()
  expect({
    screen: doc()!.screen,
    session: currentSession()?.slice(0, 3),
    reads: reads(),
  }).toEqual({ screen: 'shell', session: 'dan', reads: 1 })
  expect(world.broken).toEqual([])
})

it('the environment that Ana accepted is the one offered, although a link to another comes meanwhile', async () => {
  await inside('ana')
  const accepted = 'https://accepted.example.test'
  const offered: string[] = []
  const said: string[] = []
  // What the renderer does with each link, in the order in which main gives them to the next window.
  const offer = createDesktopEnvironmentSetupHandler({
    getAuthState: () => ({
      booting: false,
      busy: false,
      authTransitioning: false,
      isAuthenticated: false,
    }),
    getSessionGeneration: async () => world.service.getSessionGeneration(),
    refreshRuntimeConfigState: async () => getDesktopRuntimeConfigState(),
    handleSelectRuntimeConfig: async () => null,
    onSessionNeedsLoad: async () => undefined,
    requestEnvironmentSwitchConfirmation: async () => true,
    logoutForEnvironmentMismatch: async () => undefined,
    setPendingDesktopEnvironmentSetup: config =>
      void (config && offered.push(config.externalRestApiBaseUrl)),
    setStatus: message => void said.push(message),
  })
  const receive = Doc.prototype.receive
  const received = vi.spyOn(Doc.prototype, 'receive').mockImplementation(function (
    this: Doc,
    channel: string,
    payload: any
  ) {
    receive.call(this, channel, payload)
    if (channel === 'auth:desktopEnvironmentSetup') void offer(payload)
  })
  onTestFinished(() => received.mockRestore())

  ask('auth:logout', {
    nextEnvironment: { externalRestApiBaseUrl: accepted, appName: 'Accepted' },
  })
  await let_(/asks auth:logout/)
  openEnvironmentLink('https://another.example.test')
  await letAll()
  expect({ screen: doc()!.screen, offered, said }).toEqual({
    screen: 'login',
    offered: [accepted],
    said: ['Another desktop environment link is already being processed.'],
  })
  expect(world.broken).toEqual([])
})

it('a window with unsaved text closes while it says that it is signing out', async () => {
  await inside('ana')
  doc()!.unsavedText = true
  world.windows[0]!.close()
  expect(world.windows).toHaveLength(1)

  ask('auth:logout')
  await let_(/asks auth:logout/)
  expect(doc()!.signingOut).toBe(true)
  world.windows[0]!.close()
  expect(world.windows).toHaveLength(0)
  await letAll()
  expect(currentSession()).toBeNull()
})

it('a second logout, with nobody inside, still tells where the token of Ana stayed', async () => {
  await inside('ana')
  world.removalFails = true
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll(/^the uploads stop/)
  openUrl('evenfire://logout')
  await letAll(/^remove the token/)
  await let_(/^remove the token/)
  world.removalFails = false
  await letAll()
  expect(world.exits).toEqual(['environment_switch', 'password_updated'])
  expect(doc()!.said).toEqual([
    'Signed out after password update.',
    expect.stringMatching(/^Signed out, but .* in “one”\./),
  ])
})

it('an environment that changes although its choice could not be saved ends the session of the one before', async () => {
  await inside('ana')
  const old = doc()!
  world.choiceUnsaved = true
  ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
  await letAll()
  expect(activeEnvironment()).toBe('https://api-two.example.test')
  expect({
    alive: old.alive,
    shows: doc()!.shows,
    ana: doc()!.saw.size && currentSession(),
  }).toEqual({
    alive: false,
    shows: 'https://api-two.example.test',
    ana: expect.stringMatching(/^dan/),
  })
})

it('the renderer falls during a login, and the document that replaces it ends up in the session', async () => {
  void signIn('ana')
  await let_(/asks auth:passwordLogin/)
  doc()!.window.webContents.crash()
  await letAll(/^login of/)
  expect(doc()!.screen).toBe('login')
  await letAll()
  expect(currentSession()).toMatch(/^ana/)
  expect(doc()!.screen).toBe('shell')
  expect(world.reloads).toBe(2)
})

it('a login that fails for a window that fell leaves the next one as it is', async () => {
  void doc()!
    .invoke('auth:passwordLogin', { email: 'ana@example.test', password: 'bad' })
    .catch(() => undefined)
  await let_(/asks auth:passwordLogin/)
  doc()!.window.webContents.crash()
  await letAll(/^login of/)
  const next = doc()
  await letAll()
  expect(doc()).toBe(next)
  expect(world.reloads).toBe(1)
})

it.each([
  ['selected', 'auth:selectRuntimeConfig', () => ({ optionId: otherEnvironment() })],
  [
    'selected from a link',
    'auth:selectRuntimeConfigForHandoff',
    () => ({
      optionId: otherEnvironment(),
      expectedSessionGeneration: world.service.getSessionGeneration(),
    }),
  ],
  [
    'saved',
    'auth:saveRuntimeConfig',
    () => ({
      externalRestApiBaseUrl: 'https://api-two.example.test',
      rpcProxyBaseUrl: '',
      appName: 'two',
    }),
  ],
  ['cleared', 'auth:clearRuntimeConfigSelection', () => undefined],
  [
    'deleted',
    'auth:deleteRuntimeConfig',
    () => ({ optionId: getDesktopRuntimeConfigState().activeOptionId }),
  ],
])(
  'an environment %s by a window that falls is the one that the next window shows',
  async (_, channel, payload) => {
    const goOn = turnTaken()
    ask(channel, payload())
    await let_(new RegExp(`asks ${channel}$`))
    doc()!.window.webContents.crash()
    await letAll()
    const next = doc()!
    expect(next.shows).toBe('https://api.example.test')
    goOn()
    // Its file goes in a real disk.
    await vi.waitFor(() => expect(activeEnvironment()).not.toBe('https://api.example.test'))
    // At once: what the service goes on to ask the server may take long.
    await letAll(/says of itself/)
    expect(next.alive).toBe(false)
    expect(doc()!.shows).toBe(activeEnvironment())
    expect(activeEnvironment()).not.toBe('https://api.example.test')
    await letAll()
    expect(world.reloads).toBe(2)
  }
)

it('a setup that outlives its window is shown by the next one, before its server answers', async () => {
  world.saved.clear()
  setup(forTwo)
  await let_(/asks auth:completeDesktopSetup/)
  doc()!.window.webContents.crash()
  await letAll(/^setup /)
  const next = doc()!
  expect(next.shows).toBe('https://api.example.test')
  await letAll(/says of itself/)
  expect({ alive: next.alive, shows: doc()!.shows }).toEqual({
    alive: false,
    shows: 'https://api-two.example.test',
  })
})

it('a window with unsaved text stays when a login outlives the one before it, and receives links', async () => {
  void signIn('ana')
  await let_(/asks auth:passwordLogin/)
  doc()!.window.webContents.crash()
  await letAll(/^login of/)
  // Somebody gets in there meanwhile, and writes.
  const d = doc()!
  d.screen = 'shell'
  d.unsavedText = true
  await letAll(/^load \d+ commits/)
  expect(world.reloads).toBe(2)
  setup(forTwo)
  expect(world.setups.get(forTwo)).toBe(0)
  const asked = vi.spyOn(d, 'receive')
  await letAll()
  expect({ alive: d.alive, kept: d.kept, same: doc() === d }).toEqual({
    alive: true,
    kept: true,
    same: true,
  })
  expect(world.setups.get(forTwo)).toBe(1)
  // The user is asked about the text only for a close of their own.
  const closesRefused = () =>
    asked.mock.calls.filter(([channel]) => channel === 'editor:closeRefused').length
  expect(closesRefused()).toBe(0)
  world.windows[0]!.close()
  expect({ closesRefused: closesRefused(), windows: world.windows.length }).toEqual({
    closesRefused: 1,
    windows: 1,
  })

  // An exit does not ask.
  ask('auth:logout')
  await letAll()
  expect({ alive: d.alive, screen: doc()!.screen }).toEqual({ alive: false, screen: 'login' })
  expect(world.broken).toEqual([])
})

it('an exit that comes while a window may still stay takes it all the same', async () => {
  void signIn('ana')
  await let_(/asks auth:passwordLogin/)
  doc()!.window.webContents.crash()
  await letAll(/^login of/)
  const d = doc()!
  d.screen = 'shell'
  d.unsavedText = true
  await letAll(/^load \d+ commits/)
  openUrl('evenfire://logout')
  // The exit is over when the document is asked.
  await letAll(/^load \d+ commits/)
  expect({ alive: d.alive, exits: world.exits }).toEqual({
    alive: true,
    exits: ['password_updated'],
  })
  await letAll()
  expect({ alive: d.alive, session: currentSession(), screen: doc()!.screen }).toEqual({
    alive: false,
    session: null,
    screen: 'login',
  })
})

it('a click on a notification of Ana, on its way while she leaves, does nothing for Bea', async () => {
  await inside('ana')
  ask('notifications:show', { id: 'n', title: 't', actions: [{ action: 'approve', title: 'Yes' }] })
  void pluginNotifies()
  await letAll()
  expect(world.notifications.map(({ shown }) => shown)).toEqual([true, true])
  ask('auth:logout')
  await letAll()
  expect(world.notifications.map(({ shown }) => shown)).toEqual([false, false])
  await inside('bea')
  const received = vi.spyOn(doc()!, 'receive')
  for (const notification of world.notifications) {
    notification.click('click')
    notification.click('action')
  }
  expect(received).not.toHaveBeenCalled()
})

it('a window that stays after an exit was called off neither says that it is signing out nor takes the focus', async () => {
  void signIn('ana')
  await let_(/asks auth:passwordLogin/)
  doc()!.window.webContents.crash()
  await letAll(/^login of/)
  const d = doc()!
  d.screen = 'shell'
  d.unsavedText = true
  const exit = world.service.beginSessionExit()
  expect(d.signingOut).toBe(true)
  await letAll(/^load \d+ commits/)
  exit.calledOff()
  const focus = vi.spyOn(world.windows[0]!, 'focus')
  await letAll()
  expect({ kept: d.kept, signingOut: d.signingOut, same: doc() === d }).toEqual({
    kept: true,
    signingOut: false,
    same: true,
  })
  expect(focus).not.toHaveBeenCalled()
})

const sharedFile = { contextId: 'team', sfsName: 'docs', path: '/salaries.txt' }
/** The save dialogs that main has opened, and whether each left a file. */
const saveDialogs = () => world.savedArchives.map(({ path }) => fs.existsSync(path))
/** These files go to the real disk, outside the steps of this world: by now, one that was coming is there. */
const diskSettles = async () => {
  await new Promise(resolve => setTimeout(resolve, 50))
  await letAll()
}
/** What Ana asked for, still to come. */
const onItsWay = /^file of|^bytes of|^the save dialog/
/** What can happen to Ana, and to the window where she asked, before what she asked for is there. */
const departures: Array<[string, () => Promise<void>]> = [
  [
    'Bea is inside',
    async () => {
      openUrl('evenfire://logout')
      await letAll(onItsWay)
      void signIn('bea').then(() => doc()!.loadSession())
      await letAll(onItsWay)
      expect(currentSession()).toMatch(/^bea/)
    },
  ],
  [
    'Ana has left and her window is about to go',
    async () => {
      const old = doc()!
      openUrl('evenfire://logout')
      await letAll(new RegExp(`${onItsWay.source}|commits$`))
      expect({ session: currentSession(), alive: old.alive }).toEqual({
        session: null,
        alive: true,
      })
    },
  ],
  [
    'the window of Ana has fallen',
    async () => {
      doc()!.window.webContents.crash()
      await letAll(onItsWay)
      expect(currentSession()).toMatch(/^ana/)
    },
  ],
]

it('a shared file goes where the user says', async () => {
  await inside('ana')
  const answered = vi.fn()
  void doc()!.invoke('sharedFiles:download', sharedFile).then(answered)
  await letAll()
  const { path: filePath } = world.savedArchives[0]!
  await vi.waitFor(async () => {
    await letAll()
    expect(answered).toHaveBeenCalledWith({ saved: true, filePath })
  })
  expect(fs.readFileSync(filePath, 'utf8')).toMatch(/^of ana/)
})

it.each(departures)('a shared file that arrives when %s opens no dialog', async (_, leave) => {
  await inside('ana')
  ask('sharedFiles:download', sharedFile)
  await letAll(/^file of/)
  await leave()
  await letAll()
  expect(saveDialogs()).toEqual([])
})

it.each(departures)('a save dialog accepted when %s writes no file', async (_, leave) => {
  await inside('ana')
  ask('sharedFiles:download', sharedFile)
  await letAll(/^the save dialog/)
  await leave()
  await let_(/^the save dialog/)
  await diskSettles()
  expect(saveDialogs()).toEqual([false])
})

/** Ana exports a folder whose bytes are still to come. Returns how her window asks for the archive. */
async function exportBegins() {
  const d = doc()!
  const started = d.invoke('gfs:zipStream:start')
  await letAll()
  const { jobId } = await started
  const uri = `gfs://main/${'b'.repeat(32)}`
  ask('gfs:zipStream:appendFromUri', { jobId, name: 'a.txt', uri, maxBytes: 99 })
  await letAll(/^bytes of/)
  return () =>
    void d
      .invoke('gfs:zipStream:finish', { jobId, suggestedName: 'folder.zip' })
      .catch(() => undefined)
}
/** The save dialogs, each with whether it left a file, and what is left of the exports. */
const exportsNow = () => [saveDialogs(), temporaryFiles().length, openExports()]

it('an export goes where the user says', async () => {
  await inside('ana')
  const finish = await exportBegins()
  finish()
  await letAll()
  expect(exportsNow()).toEqual([[true], 0, 0])
})

it.each(departures)('an export that is ready when %s opens no dialog', async (_, leave) => {
  await inside('ana')
  const finish = await exportBegins()
  finish()
  await letAll(/^bytes of/)
  await leave()
  await letAll(/commits$/)
  expect(exportsNow()).toEqual([[], 0, 0])
})

it('an export asked for once Ana has left, in the window that is about to go, opens no dialog', async () => {
  await inside('ana')
  const finish = await exportBegins()
  await letAll()
  openUrl('evenfire://logout')
  await letAll(/commits$/)
  expect({ session: currentSession(), alive: doc()!.alive }).toEqual({ session: null, alive: true })
  finish()
  await letAll(/commits$/)
  expect(exportsNow()).toEqual([[], 0, 0])
})

it.each(departures)('the dialog of an export accepted when %s leaves no file', async (_, leave) => {
  await inside('ana')
  const finish = await exportBegins()
  finish()
  await letAll(/^the save dialog/)
  await leave()
  await let_(/^the save dialog/)
  expect(exportsNow()).toEqual([[false], 0, 0])
})

/** Ana asks for the result of a workflow, something happens before it comes, and then it does. */
async function resultComesAfter(happens: () => Promise<void>) {
  const { app } = await import('electron')
  const saved = path.join(app.getPath('downloads'), 'run1-report.md')
  onTestFinished(() => fs.rmSync(saved, { force: true }))
  await inside('ana')
  const artifact = { ns: 'ns', name: 'flow', runId: 'run1', artifactName: 'report.md' }
  ask('workflows:downloadRunArtifact', artifact)
  await letAll(/^file of/)
  await happens()
  await letAll()
  await diskSettles()
  return fs.existsSync(saved) ? fs.readFileSync(saved, 'utf8').slice(0, 6) : null
}

it.each(departures.slice(0, 2))(
  'the result of a workflow that arrives when %s is not saved',
  async (_, leave) => {
    expect(await resultComesAfter(leave)).toBeNull()
  }
)

it('nor is it when Ana herself is inside, in another environment', async () => {
  const result = await resultComesAfter(async () => {
    // Two names of one server: she is saved in the second too.
    for (const [env, token] of world.saved)
      if (token !== currentToken()) world.saved.set(env, world.server.issue(currentSession()!))
    const ana = world.service.getCachedUserId()
    ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
    await letAll(/^file of/)
    expect(activeEnvironment()).toContain('two')
    expect(world.service.getCachedUserId()).toBe(ana)
  })
  expect(result).toBeNull()
})

it.each<[string, () => void]>([
  ['falls', () => doc()!.window.webContents.crash()],
  ['closes', () => world.windows[0]!.close()],
  ['starts again', () => doc()!.window.webContents.reload()],
])('the result of a workflow arrives although the window of Ana %s', async (_, goes) => {
  const result = await resultComesAfter(async () => {
    const old = doc()!
    goes()
    await letAll(/^file of/)
    expect(old.alive).toBe(false)
  })
  expect(result).toBe('of ana')
})

it('a token renewed meanwhile takes no download away from Ana', async () => {
  const renewed = async () => {
    const before = currentToken()
    sleep()
    await letAll(onItsWay)
    expect(currentToken()).not.toBe(before)
  }
  expect(await resultComesAfter(renewed)).toBe('of ana')

  ask('sharedFiles:download', sharedFile)
  await letAll(/^file of/)
  await renewed()
  await letAll(/^the save dialog/)
  await renewed()
  await letAll()
  await diskSettles()
  expect(saveDialogs()).toEqual([true])
})

const toTheOther = () =>
  void doc()!.changeEnvironment('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
const comesIn = (user: string) => void signIn(user).then(() => doc()!.loadSession())
/** A change of environment has raised the barrier over the links, and its question is on its way. */
async function barrierAsks() {
  world.saved.clear()
  toTheOther()
  await letAll(/asks auth:getSessionGeneration/)
  expect(doc()!.links.isUp).toBe(true)
}
/** Somebody comes in through the browser, and their window has not loaded them yet. */
async function evaComesIn(but: RegExp) {
  ask('auth:startBrowserSignIn')
  await letAll(but)
  browserReturns(true)
  await letAll(new RegExp(`${but.source}|asks auth:getSessionState`))
  expect({ session: currentSession()?.slice(0, 3), screen: doc()!.screen }).toEqual({
    session: 'eva',
    screen: 'login',
  })
}
/** Ana is inside, and asks for a change of environment that fails once her window has fallen. */
async function changeFailsForAWindowThatFell() {
  await inside('ana')
  world.uploadsFail = true
  toTheOther()
  await letAll(/^the uploads stop/)
  doc()!.window.webContents.crash()
  await letAll(/^the uploads stop/)
  expect(doc()!.screen).toBe('shell')
}

/** What the model lets pass, each reached on purpose: its runs come to most of them once in thousands. */
const excuses: Record<keyof typeof world.excused, () => Promise<void>> = {
  'login over a live session': async () => {
    await evaComesIn(/^$/)
    comesIn('ana')
  },
  'login over the one of a window that fell': async () => {
    comesIn('ana')
    await letAll(/^login of/)
    doc()!.window.webContents.crash()
    await letAll(/^login of/)
    await let_(/^login of/)
    // Main is letting Ana in, and the window that took the place of hers does not know.
    comesIn('bea')
    await let_(/asks auth:passwordLogin/)
  },
  'login again in a form that a setup freed': async () => {
    const d = doc()!
    d.signingIn = true
    comesIn('ana')
    await letAll(/^save the token/)
    setup(forTwo)
    await letAll(/^auth:passwordLogin answers/)
    expect({ busy: d.busy, screen: d.screen }).toEqual({ busy: false, screen: 'login' })
    comesIn('bea')
  },
  'saved session skipped during a login': async () => {
    ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
    await letAll()
    ask('auth:startBrowserSignIn')
    await letAll()
    browserReturns(false)
    await settle()
    doc()!.window.webContents.crash()
    await letAll(/^redeem/)
  },
  'saved session within five seconds': async () => {
    ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
    await letAll()
    world.service.savedSessionRestoreAttemptedAtMs = -Infinity
    world.meDown = true
    doc()!.window.webContents.crash()
  },
  'barrier up until somebody signs in': async () => {
    await barrierAsks()
    void doc()!
      .invoke('auth:passwordLogin', { email: 'ana@example.test', password: 'bad' })
      .catch(() => undefined)
    await letAll(/asks auth:getSessionGeneration/)
  },
  'saved session after a crossed restore': async () => {
    ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
    await letAll()
    // A setup of this same environment, asked for by a window that falls, ends while main asks who is saved.
    setup(forTwo)
    await let_(/asks auth:completeDesktopSetup/)
    await letAll(/^setup /)
    world.service.savedSessionRestoreAttemptedAtMs = -Infinity
    doc()!.window.webContents.crash()
    await letAll(/^setup |^[/]me of/)
    await let_(/^setup /)
  },
  'barrier up after a change that did not happen': async () => {
    await barrierAsks()
    comesIn('ana')
    await letAll(/asks auth:getSessionGeneration/)
    world.uploadsFail = true
    toTheOther()
    await let_(/asks auth:selectRuntimeConfig/)
  },
  'barrier up after a login crossed in vain': async () => {
    await barrierAsks()
    await evaComesIn(/asks auth:getSessionGeneration/)
    void doc()!
      .invoke('auth:passwordLogin', { email: 'ana@example.test', password: 'bad' })
      .catch(() => undefined)
    await letAll(/asks auth:getSessionGeneration/)
  },
  'reload after a change that did not happen': changeFailsForAWindowThatFell,
  'window lost in its first load': async () => {
    world.windows[0]!.destroy()
    activate()
    await letAll(/^load 1 stops/)
    doc()!.window.webContents.crash()
  },
  'warning of a token that a change of environment removed': async () => {
    world.saved.clear()
    await inside('ana')
    world.removalFails = true
    ask('auth:logout')
    await letAll()
    world.removalFails = false
    ask('auth:selectRuntimeConfig', { optionId: otherEnvironment() })
    await letAll()
    expect(world.saved.size).toBe(0)
    await newWindow()
  },
}
it.each(Object.entries(excuses))('left, and nothing else is wrong: %s', async (excuse, reach) => {
  world.look = always
  await reach()
  await letAll()
  world.s = inOrder
  expect(await atRest()).toEqual([])
  expect(Object.entries(world.excused).filter(([, times]) => times)).toContainEqual([excuse, 1])
})

it('a window that unsaved text keeps after that change knows all that another would', async () => {
  world.look = always
  await changeFailsForAWindowThatFell()
  const d = doc()!
  d.unsavedText = true
  await letAll()
  expect({ kept: d.kept, same: doc() === d }).toEqual({ kept: true, same: true })
  world.s = inOrder
  expect(await atRest()).toEqual([])
})
