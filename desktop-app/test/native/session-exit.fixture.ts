/**
 * What a window does when a session ends, in the built app: real main process, preload, renderer and
 * saved session over fake servers. Run with `npm run test:native:session-exit`, and with part of a
 * title after `--` to run only those checks (bundled by scripts/run-native-session-exit.mjs).
 *
 * Covers what only Electron can tell: that a reload takes the document away although it vetoes, that
 * a crash or a close in the middle leaves a window that works, and that main lets go of what a
 * document held. The orders in time are in main.sessionExit.model.test.ts.
 */
import electron, { type BrowserWindow as Window, app } from 'electron'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import Module, { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { buildDesktopEnvironmentDeepLink } from '@clerum/desktop-app-links'
import type { AppService } from '../../src/appService.js'
import { testSessionToken } from '../../testSupport/sessionTokens.js'

const { BrowserWindow } = electron
const dist = path.join(__dirname, '..')
const load = createRequire(__filename)
const REST = process.env.EXTERNAL_REST_API_BASE_URL!
const RPC = process.env.RPC_PROXY_BASE_URL!
/** The same servers by another name are another environment. */
const elsewhere = (url: string) => url.replace('127.0.0.1', 'localhost')
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

// Nothing of this shows on the screen of whoever uses the machine, nor takes the focus from them.
app.setActivationPolicy?.('accessory')
Object.assign(BrowserWindow.prototype, {
  focus() {},
  maximize() {},
  show(this: Window) {
    this.setOpacity(0)
    this.setIgnoreMouseEvents(true)
    this.showInactive()
  },
})

// Nothing of this leaves the machine: neither main, nor the pages, nor the browser of the system.
const wentOut: string[] = []
const isLocal = (host: string) => /^(localhost|127(\.\d+){3}|::1)$/.test(host)
const connect = net.Socket.prototype.connect as (...args: unknown[]) => net.Socket
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const [first] = (Array.isArray(args[0]) ? args[0] : args) as Array<{ host?: string }>
  const host = typeof first === 'object' ? first?.host : args[1]
  if (typeof host === 'string' && !isLocal(host)) {
    wentOut.push(`main: ${host}`)
    throw new Error(`no internet here: ${host}`)
  }
  return connect.apply(this, args)
} as never
app.commandLine.appendSwitch(
  'host-resolver-rules',
  'MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
)

// ── The servers ──

type Request = { user: string; path: string }
const requests: Request[] = []
const ended = new Set<string>()
const holds = new Map<RegExp, Promise<void>>()
/** The answers to these requests wait until the returned function is called. */
function hold(pattern: RegExp): () => void {
  let release = () => {}
  holds.set(pattern, new Promise(resolve => (release = resolve)))
  return () => {
    holds.delete(pattern)
    release()
  }
}
const streams = new Map<http.ServerResponse, string>()
let holdStreams = false

const idOf = (name: string) => {
  const hex = createHash('sha256').update(name).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
let sessions = 0
const tokenOf = (user: string) =>
  testSessionToken('native', {
    userId: idOf(user),
    email: `${user}@example.test`,
    sid: idOf(`session ${(sessions += 1)}`),
  })
const meOf = (user: string) => ({
  id: idOf(user),
  email: `${user}@example.test`,
  name: user,
  picture: null,
  teamId: null,
  teamName: null,
  role: null,
})
function userOf(authorization: string | undefined): string {
  try {
    const payload = (authorization ?? '').replace('Bearer ', '').split('.')[1] ?? ''
    return JSON.parse(Buffer.from(payload, 'base64url').toString()).email.split('@')[0]
  } catch {
    return ''
  }
}
const rid = 'a'.repeat(32)
const file = {
  resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  rid,
  gfsUri: `gfs://main/${rid}`,
  drive: 'main',
  parentResourceId: null,
  name: 'notes.md',
  kind: 'file',
  path: '/notes.md',
  version: 2,
  bytes: 12,
  updatedAt: '2026-01-01T00:00:00.000Z',
}
function answer(url: string, user: string, body: Record<string, any>): [number, unknown] {
  const route = url.split('?')[0]!
  if (route.endsWith('/health')) return [200, { status: 'ok' }]
  if (route === '/api/v1/auth/methods') return [200, { methods: ['password'] }]
  if (route === '/api/v1/auth/password-login') {
    if (body.password === 'wrong') return [401, { error: 'invalid_credentials' }]
    const who = body.email.split('@')[0]
    return [200, { token: tokenOf(who), me: meOf(who) }]
  }
  if (route === '/api/v1/invitations-flow/desktop-setup/complete')
    return [
      200,
      { email: body.email, externalRestApiBaseUrl: elsewhere(REST), appName: 'Elsewhere' },
    ]
  if (!user) return [404, { error: 'not here' }]
  if (route === '/api/v1/auth/logout') return [200, { ok: true, sessionPresented: true }]
  if (ended.has(user)) return [401, { error: { code: 'invalid_session' } }]
  if (route === '/api/v1/auth/session/renew')
    return [200, { token: tokenOf(user), expiresInSeconds: 3600 }]
  if (route === '/api/v1/me') return [200, meOf(user)]
  if (route === '/api/v1/rpc/token') {
    const access = { accessScope: 'user', teamId: null, expiresInSeconds: 300 }
    return [200, { token: tokenOf(user), scopes: body.scopes, hostRefs: body.hostRefs, ...access }]
  }
  if (route === '/api/v1/me/teams') return [200, { currentTeamId: '', items: [] }]
  if (route === '/api/v1/me/contexts') return [200, { userId: idOf(user), contextIds: [] }]
  if (route === '/api/v1/me/agents') {
    const name = `agent-of-${user}`
    const agents = [{ name, contextRef: null, mcpServers: [] }]
    return [200, { userId: idOf(user), agentNames: [name], agents }]
  }
  if (route === '/api/v1/me/gfs/resources') {
    const item = { ...file, sources: ['user'], permissions: ['read', 'write'] }
    return [200, { ok: true, data: { items: [item], nextCursor: null } }]
  }
  if (route === '/api/v1/me/gfs/resolve') return [200, { ok: true, data: file }]
  if (route.endsWith('/affordances')) return [200, { held: ['read', 'write'], isOperator: false }]
  if (route.startsWith('/api/v1/me/gfs/proxy/')) return [200, Buffer.from('# saved text')]
  if (route.startsWith('/api/v1/workflow-approvals/'))
    return [200, { ok: true, run: { id: 'run-1' } }]
  return [404, { error: 'not here' }]
}
async function serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString()
  const url = req.url!
  const user = userOf(req.headers.authorization)
  requests.push({ user, path: url })
  const kind = /\/(status|activity|progress|notifications)\/stream$/.exec(url)?.[1]
  if (holdStreams && kind) {
    streams.set(res, kind)
    res.on('close', () => streams.delete(res))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('\n')
    return
  }
  const [status, body] = answer(url, user, text.startsWith('{') ? JSON.parse(text) : {})
  for (const [pattern, held] of holds) if (pattern.test(url)) await held
  if (Buffer.isBuffer(body)) {
    res.writeHead(status, {
      'content-type': 'application/octet-stream',
      'content-length': body.length,
      'x-gfs-uri': file.gfsUri,
      'x-gfs-version': String(file.version),
    })
    res.end(body)
    return
  }
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

// ── The app ──

class FakeNotification extends EventEmitter {
  static readonly all: FakeNotification[] = []
  static isSupported = () => true
  shown = false
  /** On macOS, it empties the Notification Center. */
  static readonly removeAll = () => void (FakeNotification.removals += 1)
  static removals = 0
  constructor(readonly options: { title: string }) {
    super()
    FakeNotification.all.push(this)
  }
  show() {
    this.shown = true
    this.emit('show')
  }
  close() {
    this.shown = false
    this.emit('close', {})
  }
}
let service!: AppService
/** What main asked the user in a dialog of the system. */
const nativeDialogs: string[] = []
/** What the app says on the console: only a failure shows it. */
const logged: string[] = []
const report = { ok: console.log.bind(console), failed: console.error.bind(console) }
for (const level of ['debug', 'log', 'info', 'warn', 'error'] as const)
  console[level] = (...all: unknown[]) =>
    void logged.push(all.map(one => (one instanceof Error ? one.message : String(one))).join(' '))

async function startApp(): Promise<void> {
  for (const url of [REST, RPC]) {
    // `localhost` may be of either family. Nobody else on the network can ask.
    for (const host of ['127.0.0.1', '::1']) {
      const server = http.createServer((req, res) => void serve(req, res))
      await new Promise<void>((resolve, reject) => {
        server.once('error', (error: NodeJS.ErrnoException) =>
          host === '::1' && error.code !== 'EADDRINUSE' ? resolve() : reject(error)
        )
        server.listen(Number(new URL(url).port), host, resolve)
      })
    }
  }
  const stand = Object.create(electron, {
    Notification: { value: FakeNotification },
    dialog: {
      value: {
        ...electron.dialog,
        showMessageBox: async (...all: Array<{ message?: string }>) => {
          nativeDialogs.push(all.at(-1)?.message ?? '')
          return { response: 1 }
        },
      },
    },
    shell: {
      value: {
        ...electron.shell,
        openExternal: async (url: string) => void wentOut.push(`browser: ${new URL(url).hostname}`),
      },
    },
  })
  const loader = Module as unknown as { _load: (id: string, ...rest: unknown[]) => unknown }
  const original = loader._load
  loader._load = (id, ...rest) => (id === 'electron' ? stand : original(id, ...rest))
  // An isolated app receives no links, and these checks need them.
  const isolation = load(path.join(dist, 'devIsolation.js'))
  const policyOf = isolation.devIsolationRuntimePolicy
  isolation.devIsolationRuntimePolicy = (plan: unknown) => ({
    ...policyOf(plan),
    acceptDeepLinks: true,
  })
  const services = load(path.join(dist, 'appService.js'))
  const Real = services.AppService
  services.AppService = class extends Real {
    constructor(...args: unknown[]) {
      super(...args)
      service = this as unknown as AppService
    }
  }
  load(path.join(dist, 'main.js'))
  await until('the first window', () => win()?.isVisible())
}

// ── The window ──

const windows = () => BrowserWindow.getAllWindows()
const win = () => windows()[0]
const js = async <T>(code: string): Promise<T> => win()!.webContents.executeJavaScript(code, true)

/** Asks until the answer is good. A document that goes meanwhile answers nothing. */
async function until<T>(
  what: string,
  ask: () => T | Promise<T>,
  ms = 10_000
): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  for (;;) {
    const found = await Promise.race([
      Promise.resolve()
        .then(ask)
        .catch(() => null),
      sleep(1_000).then(() => null),
    ])
    if (found) return found as NonNullable<T>
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}
const page = () => js<string>('document.body.innerText')
const sees = (text: string) => until(`"${text}"`, async () => (await page()).includes(text))
const documentId = () => js<string>('(window.__document ??= String(Math.random()))')
const dialogs = () =>
  js<string[]>(
    `[...document.querySelectorAll('[role=dialog],[role=alertdialog]')].map(d => d.innerText)`
  )
const link = (url: string) => void app.emit('open-url', { preventDefault() {} }, url)
const emailShown = () => js<string>(`document.querySelector('#email-input')?.value`)
/** The form is there before main has told it who left. */
const showsEmail = (email: string) =>
  until(`the address ${email}`, async () => (await emailShown()) === email)
const atLogin = () =>
  until('the sign-in screen', () =>
    js(`Boolean(document.querySelector('#email-input:not([disabled])'))`)
  )
const click = (selector: string) =>
  until(`a click on ${selector}`, () =>
    js(`(() => {
      const e = document.querySelector(${JSON.stringify(selector)})
      if (!e || e.disabled) return false
      e.click()
      return true
    })()`)
  )
const clickText = (text: string, among = 'button') =>
  until(`a click on "${text}"`, () =>
    js(`(() => {
      const e = [...document.querySelectorAll(${JSON.stringify(among)})].find(
        e => e.textContent.trim() === ${JSON.stringify(text)} && !e.disabled
      )
      e?.click()
      return Boolean(e)
    })()`)
  )
const type = (selector: string, value: string) =>
  js(`(() => {
    const e = document.querySelector(${JSON.stringify(selector)})
    const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
    set.call(e, ${JSON.stringify(value)})
    e.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
async function submit(user: string, password = 'x'): Promise<void> {
  await atLogin()
  await type('#email-input', `${user}@example.test`)
  await type('#password-input', password)
  await click('form button[type=submit]')
}
const isInside = (user: string) => sees(`agent-of-${user}`)
async function signIn(user: string): Promise<void> {
  await submit(user)
  await isInside(user)
}
const logoutByMenu = async () => {
  await click('[data-testid=nav-settings-menu]')
  await click('[data-testid=logout-btn]')
}
const logoutByLink = () => link('evenfire://logout')
const endByServer = async (user: string) => {
  ended.add(user)
  const { sessionCore } = service as unknown as { sessionCore: { checkSession(): Promise<void> } }
  await sessionCore.checkSession()
}
const saveEnvironment = (url: (base: string) => string, appName: string) =>
  js(
    `void window.clerum.auth.saveRuntimeConfig(${JSON.stringify({
      externalRestApiBaseUrl: url(REST),
      rpcProxyBaseUrl: url(RPC),
      appName,
    })}).catch(() => {}); void 0`
  )
/** Something else is at main's queue: a change of environment waits until the returned function is called. */
function turnTaken(): () => void {
  let goOn = () => {}
  const turn = new Promise<void>(resolve => (goOn = resolve))
  void (
    service as unknown as {
      withNativeAuthEnvironmentCommit(run: () => Promise<void>): Promise<void>
    }
  ).withNativeAuthEnvironmentCommit(() => turn)
  return goOn
}
/** Runs what ends the document, and waits for the next one. */
async function replaced(act: () => unknown): Promise<void> {
  const old = await documentId()
  await act()
  await until('another document', async () => (await documentId()) !== old)
}
const asked = (route: string) => requests.filter(({ path: url }) => url.endsWith(route)).length
const isSignedIn = () => service.getSessionPresence().hasToken
/** Text that is not saved, in the real editor, which refuses to unload. */
async function writeInEditor(): Promise<void> {
  link(`evenfire://files?uri=${encodeURIComponent(file.gfsUri)}`)
  await clickText('Open')
  await click('[aria-label="Options for notes.md"]')
  await clickText('Edit', '[role=menuitem]')
  await until('the editor', () =>
    js(`Boolean(document.querySelector('.editor-workspace-page textarea'))`)
  )
  await js(`document.querySelector('.editor-workspace-page textarea').focus()`)
  const contents = win()!.webContents
  // Chromium asks a document only if the user has touched it.
  contents.sendInputEvent({ type: 'keyDown', keyCode: 'A' })
  contents.sendInputEvent({ type: 'keyUp', keyCode: 'A' })
  await contents.insertText('unsaved words ')
  await until('the text', async () => (await editorText())?.includes('unsaved words'))
}
const editorText = () =>
  js<string | null>(`document.querySelector('.editor-workspace-page textarea')?.value ?? null`)
const exportsLeft = () =>
  fs.readdirSync(os.tmpdir()).filter(name => /^evenfire-zip-.*\.part$/.test(name))

// ── The checks ──

const checks: Array<[title: string, check: () => Promise<void>]> = []
const check = (title: string, run: () => Promise<void>) => void checks.push([title, run])

check('each exit ends at the sign-in screen, with its reason and the address', async () => {
  const exits: Array<[string, () => unknown, string]> = [
    ['menu', logoutByMenu, 'Logged out.'],
    ['link', logoutByLink, 'Signed out after password update.'],
    ['server', () => endByServer('ana'), 'Your session ended. Sign in again.'],
  ]
  for (const [, exit, reason] of exits) {
    await signIn('ana')
    await replaced(exit)
    await atLogin()
    await sees(reason)
    await showsEmail('ana@example.test')
    assert.equal(isSignedIn(), false)
    ended.clear()
  }
  await signIn('ana')
  await replaced(() => saveEnvironment(elsewhere, 'Elsewhere'))
  await atLogin()
  await showsEmail('ana@example.test')
  assert.equal(isSignedIn(), false)
  assert.equal(service.getRuntimeConfigState().currentConfig?.appName, 'Elsewhere')
})

check('a sign-in that fails keeps the document and says why', async () => {
  await atLogin()
  const old = await documentId()
  await submit('ana', 'wrong')
  await sees('Email or password is incorrect.')
  assert.equal(await documentId(), old)
  assert.equal(await emailShown(), 'ana@example.test')
})

check('one user after another: nobody sees the other, and nothing piles up', async () => {
  for (let i = 0; i < 12; i += 1) {
    const [user, other] = i % 2 ? ['bea', 'ana'] : ['ana', 'bea']
    await signIn(user!)
    assert.ok(!(await page()).includes(`agent-of-${other}`))
    await replaced([logoutByMenu, logoutByLink, () => endByServer(user!)][i % 3]!)
    await atLogin()
    ended.clear()
  }
  assert.equal(windows().length, 1)
  assert.equal(win()!.webContents.listenerCount('did-stop-loading'), 1)
})

check(
  'the environment that the user accepted is offered next, before one that comes later',
  async () => {
    const to = (port: number, tenantName: string) =>
      link(
        buildDesktopEnvironmentDeepLink({
          externalRestApiBaseUrl: `http://127.0.0.1:${port}`,
          tenantName,
        })
      )
    await signIn('ana')
    const release = hold(/\/auth\/logout$/)
    await replaced(async () => {
      to(9, 'Accepted')
      await until('the question', async () => (await dialogs()).some(d => d.includes('Accepted')))
      await clickText('Sign out and switch')
      await sees('Signing out…')
      to(10, 'Another')
      release()
    })
    await until('the offer', async () => (await dialogs()).some(d => d.includes('Accepted')))
    await sees('Another desktop environment link is already being processed.')
    assert.equal(isSignedIn(), false)
    await clickText('Cancel')
  }
)

check('a setup link during a slow logout is for the next window, and only once', async () => {
  await signIn('ana')
  const setups = () => asked('/desktop-setup/complete')
  const before = setups()
  const release = hold(/\/auth\/logout$/)
  const old = await documentId()
  await logoutByMenu()
  await until('the request', () => holds.size && asked('/auth/logout'))
  link('evenfire://desktop-setup?email=new%40example.test&authorizationToken=late')
  await sleep(300)
  assert.deepEqual([await documentId(), setups()], [old, before])
  release()
  await until('the setup', () => setups() > before)
  await showsEmail('new@example.test')
  assert.notEqual(await documentId(), old)
  assert.equal(setups(), before + 1)
  assert.equal(service.getRuntimeConfigState().currentConfig?.appName, 'Elsewhere')
})

check('a token that cannot be removed is told, with where it is', async () => {
  const disk = load('node:fs/promises') as typeof import('node:fs/promises')
  const { open, unlink } = disk
  const refuse = (target: unknown) => {
    if (String(target).includes('session-token-') && fs.existsSync(String(target)))
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
  }
  await signIn('ana')
  try {
    Object.assign(disk, {
      unlink: async (target: string) => (refuse(target), unlink(target)),
      open: async (target: string, flags: unknown, ...rest: unknown[]) => {
        if (typeof flags === 'number' && flags & fs.constants.O_WRONLY) refuse(target)
        return (open as (...args: unknown[]) => unknown)(target, flags, ...rest)
      },
    })
    await replaced(logoutByLink)
    await sees('Signed out, but some local cleanup failed')
    assert.ok((await page()).includes('in “Here”.'))
    assert.equal(isSignedIn(), false)
  } finally {
    Object.assign(disk, { open, unlink })
  }
})

for (const [how, act] of [
  ['an exit', logoutByMenu],
  ['a crash', () => win()!.webContents.forcefullyCrashRenderer()],
] as const)
  check(`${how} closes the exports and the streams of its document`, async () => {
    await signIn('ana')
    holdStreams = true
    const release = hold(/\/gfs\/proxy\//)
    await js(`(async () => {
      const { gfs, notifications, rpc } = window.clerum
      const nothing = () => {}
      await Promise.all([
        rpc.subscribeHostStatus('agent-of-ana', undefined, nothing),
        rpc.subscribeHostActivity('agent-of-ana', undefined, nothing),
        rpc.subscribeTaskProgress('agent-of-ana', 'task', nothing),
        notifications.subscribe(nothing),
      ])
      for (let i = 0; i < 2; i += 1) {
        const { jobId } = await gfs.zipStream.start()
        await gfs.zipStream.append(jobId, 'a.txt', new TextEncoder().encode('of ana').buffer)
        const held = { maxBytes: 99 }
        gfs.zipStream.appendFromUri(jobId, 'notes.md', ${JSON.stringify(file.gfsUri)}, held).catch(nothing)
      }
    })()`)
    await until('four kinds of stream', () => new Set(streams.values()).size === 4)
    const open = [...streams.keys()]
    assert.equal(exportsLeft().length, 2)
    holdStreams = false

    await replaced(act)
    await until('the streams to close', () => !open.some(stream => streams.has(stream)))
    assert.deepEqual(exportsLeft(), [])
    release()
    if (!isSignedIn()) await signIn('bea')
    const next = `window.clerum.gfs.zipStream.start().then(({ jobId }) => window.clerum.gfs.zipStream.abort(jobId))`
    await js(`${next}.then(() => ${next}).then(() => true)`)
    await sleep(100)
    assert.deepEqual(exportsLeft(), [])
  })

check('unsaved text does not keep the window of a session that ended', async () => {
  for (const exit of [logoutByMenu, () => endByServer('ana')]) {
    await signIn('ana')
    await writeInEditor()
    // The editor lets go if it hears in time that the session ended, so this does not depend on it.
    await js(`addEventListener('beforeunload', event => event.preventDefault())`)
    let vetoes = 0
    win()!.webContents.on('will-prevent-unload', () => (vetoes += 1))
    await replaced(exit)
    await atLogin()
    assert.equal(vetoes, 1)
    ended.clear()
    await signIn('bea')
    assert.equal(await editorText(), null)
    await replaced(logoutByLink)
  }
})

check(
  'unsaved text keeps a window that only had to start again, and links still reach it',
  async () => {
    // A change of environment that a window asked for before it fell, and whose turn comes once somebody
    // is at work in the next one. The turn is held outside main's queue, which the work needs.
    const select = service.selectRuntimeConfig
    let release = () => {}
    let taken = false
    const turn = new Promise<void>(resolve => (release = resolve))
    service.selectRuntimeConfig = async optionId => {
      taken = true
      await turn
      return select.call(service, optionId)
    }
    await atLogin()
    await js(`void window.clerum.auth.selectRuntimeConfig('not there').catch(() => {}); void 0`)
    await until('the request', () => taken)
    service.selectRuntimeConfig = select
    await replaced(() => win()!.webContents.forcefullyCrashRenderer())
    await signIn('ana')
    await writeInEditor()
    const same = await documentId()
    const order: string[] = []
    const contents = win()!.webContents
    contents.once('will-prevent-unload', () => order.push('veto'))
    const reload = contents.reload.bind(contents)
    contents.reload = () => {
      reload()
      // Main has asked for the reload, and the document has not answered yet: main keeps the link.
      link(
        buildDesktopEnvironmentDeepLink({
          externalRestApiBaseUrl: 'http://127.0.0.1:9',
          tenantName: 'Meanwhile',
        })
      )
      order.push('link')
    }
    nativeDialogs.length = 0
    release()
    await until('the question', async () => (await dialogs()).some(d => d.includes('Meanwhile')))
    contents.reload = reload
    assert.deepEqual(order, ['link', 'veto'])
    await sleep(300)
    assert.equal(await documentId(), same)
    assert.match((await editorText())!, /unsaved words/)
    assert.deepEqual(nativeDialogs, [])
    await clickText('Stay signed in')

    await replaced(logoutByLink)
    await atLogin()
  }
)

check('a window with unsaved text closes only once it says that it is signing out', async () => {
  await signIn('ana')
  await writeInEditor()
  nativeDialogs.length = 0
  win()!.close()
  await until('the question', () => nativeDialogs.length > 0)
  assert.deepEqual(nativeDialogs, ['Resolve editor work before closing Evenfire.'])
  assert.equal(windows().length, 1)

  const release = hold(/\/auth\/logout$/)
  logoutByLink()
  await sees('Signing out…')
  win()!.close()
  await until('no window', () => windows().length === 0)
  release()
  await until('the end of the session', () => !isSignedIn())
  app.emit('activate')
  await atLogin()
  await sees('Signed out after password update.')
})

check('a window that falls during a sign-in comes back with the session', async () => {
  const release = hold(/\/auth\/password-login$/)
  const before = asked('/auth/password-login')
  await submit('ana')
  await until('the request', () => asked('/auth/password-login') > before)
  await replaced(() => win()!.webContents.forcefullyCrashRenderer())
  await atLogin()
  release()
  await isInside('ana')
})

check(
  'a window that falls while the environment changes shows the one that is active',
  async () => {
    await atLogin()
    const goOn = turnTaken()
    await saveEnvironment(elsewhere, 'Elsewhere')
    await replaced(() => win()!.webContents.forcefullyCrashRenderer())
    // It asks for the ways to sign in, and that question waits behind the change.
    await sees('Loading sign-in options')
    await replaced(goOn)
    await atLogin()
    assert.equal(service.getRuntimeConfigState().currentConfig?.appName, 'Elsewhere')
  }
)

check(
  'the notifications of a user go with the session, and a late click does nothing',
  async () => {
    await signIn('ana')
    const show = (id: string) =>
      js(
        `window.clerum.notifications.show(${JSON.stringify({
          id,
          title: id,
          actions: [{ action: 'approve', title: 'Approve' }],
        })})`
      )
    await show('of ana')
    const ofAna = FakeNotification.all.at(-1)!
    assert.deepEqual([ofAna.options.title, ofAna.shown], ['of ana', true])
    const { removals } = FakeNotification
    await replaced(logoutByMenu)
    assert.equal(ofAna.shown, false)
    if (process.platform === 'darwin') assert.equal(FakeNotification.removals, removals + 1)

    await atLogin()
    const shown = FakeNotification.all.length
    await show('of nobody')
    assert.equal(FakeNotification.all.length, shown)

    await signIn('bea')
    await js(`void (window.__clicks = 0,
    window.clerum.notifications.onAction(() => (window.__clicks += 1)),
    window.clerum.notifications.onClick(() => (window.__clicks += 1)))`)
    ofAna.emit('click', {})
    ofAna.emit('action', { actionIndex: 0 }, 0)
    await sleep(200)
    assert.equal(await js('window.__clicks'), 0)
  }
)

/** Nobody inside, in the first environment, with a window that is ready. */
async function startOver(): Promise<void> {
  holds.clear()
  ended.clear()
  holdStreams = false
  if (!win()) app.emit('activate')
  await until('a window', () => win()?.isVisible())
  if (isSignedIn()) await replaced(logoutByLink)
  await atLogin()
  const active = () => service.getRuntimeConfigState().currentConfig
  if (active()?.externalRestApiBaseUrl !== REST || active()?.appName !== 'Here') {
    await saveEnvironment(url => url, 'Here')
    await until('the first environment', () => active()?.externalRestApiBaseUrl === REST)
    await sleep(200)
  }
}

async function main(): Promise<number> {
  await startApp()
  const only = process.env.SESSION_EXIT_ONLY ?? ''
  let failed = 0
  for (const [title, run] of checks.filter(([title]) => title.includes(only))) {
    const start = performance.now()
    logged.length = 0
    try {
      await startOver()
      await run()
      report.ok(`ok   ${title} (${Math.round(performance.now() - start)} ms)`)
    } catch (error) {
      failed += 1
      report.failed(`FAIL ${title}\n`, error)
      report.failed('  the page:', await Promise.race([page().catch(String), sleep(1_000)]))
      report.failed('  the app:', logged.slice(-12))
    }
  }
  if (wentOut.length) report.failed('FAIL it asked for the internet:', wentOut)
  return failed || wentOut.length ? 1 : 0
}
void main().then(
  code => app.exit(code),
  error => {
    report.failed(error)
    app.exit(1)
  }
)
