/**
 * How a session ends when the user leaves it, here and on the server, and what becomes of the
 * session of a sign-in that the app did not take. The TokenStore is the real one, over a keychain
 * that can refuse and take its time; what each case reads is the row of the server, the disk and
 * what the caller was told.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  type Deferred,
  cleanupNativeCommitTestHarness,
  deferred,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  type AppSession,
  type AppSessionOptions,
  LOGIN,
  LOGOUT,
  RENEW,
  RENEWAL_AT_MS,
  TOKEN_LIFE_MS,
  createAppSession,
  outcomeOf,
  settledOutcome,
} from '../../testSupport/session/appServiceSession.js'
import { sessionUuid } from '../../testSupport/sessionTokens.js'
import { SESSION_UNCONFIRMED_TEXT } from '../sessionUnconfirmed.js'
import type { TokenStore } from '../tokenStore.js'

const SIGNED_OUT = { sessionGeneration: expect.any(Number), savedTokenLeft: false }
const TOKEN_LEFT = { ...SIGNED_OUT, savedTokenLeft: true }
const FILES = 'GET /api/v1/me/gfs/resources'
const RID = 'b'.repeat(32)
const UPLOAD_ID = 'cccccccc-0000-4000-8000-000000000001'
const PART = `PUT /api/v1/me/gfs/uploads/${UPLOAD_ID}/parts/0`

const keychain = {
  entries: new Map<string, string>(),
  refuses: { get: false, set: false, delete: false },
  /** Every call waits for it. */
  gate: null as Deferred<void> | null,
}
async function inKeychain<T>(call: 'get' | 'set' | 'delete', operation: () => T): Promise<T> {
  await keychain.gate?.promise
  if (keychain.refuses[call]) throw new Error(`synthetic keychain ${call} failure`)
  return operation()
}
const { platform } = process

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  keychain.entries.clear()
  Object.assign(keychain.refuses, { get: false, set: false, delete: false })
  keychain.gate = null
  vi.doMock('keytar', () => ({
    getPassword: (_service: string, account: string) =>
      inKeychain('get', () => keychain.entries.get(account) ?? null),
    setPassword: (_service: string, account: string, password: string) =>
      inKeychain('set', () => void keychain.entries.set(account, password)),
    deletePassword: (_service: string, account: string) =>
      inKeychain('delete', () => keychain.entries.delete(account)),
  }))
})

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: platform })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.doUnmock('keytar')
  await cleanupNativeCommitTestHarness()
})

type Internals = {
  tokenStore: TokenStore
  updateDesktopGfsUploadState(update: unknown): Promise<void>
}
const internalsOf = (session: AppSession) => session.app as unknown as Internals

async function openApp(options?: AppSessionOptions) {
  const session = await createAppSession(options)
  const { TokenStore: RealTokenStore } = await import('../tokenStore.js')
  internalsOf(session).tokenStore = new RealTokenStore()
  return session
}
async function signedIn(options?: AppSessionOptions) {
  const session = await openApp(options)
  await session.signIn()
  return session
}

const savedTokens = () => [...keychain.entries.values()].filter(value => value.startsWith('eyJ'))
const listFiles = (session: AppSession) => session.app.listAccessibleGfsResources('main')
const presented = (session: AppSession) =>
  session.requests().filter(({ route }) => route === LOGOUT)

/** Another process of the app, over the same disk. */
async function startAgain({ sessionClock }: AppSession) {
  vi.resetModules()
  const { AppService } = await import('../appService.js')
  return new AppService({ sessionClock }).getSessionState()
}

/** What a quit waits for on macOS. The rest of what the app was doing dies with it. */
async function quit() {
  const store = await import('../tokenStore.js')
  store.closeTokenStoreAdmission()
  await store.waitForTokenStoreOperations()
}

describe('a logout ends the session on the server', () => {
  it('with the token in use, once, and leaves nothing on the disk', async () => {
    const session = await signedIn()
    const token = session.internals.sessionToken
    expect(savedTokens()).toEqual([token])

    expect(await session.app.logout()).toEqual(SIGNED_OUT)

    expect(session.ends()).toEqual(['logout'])
    expect(presented(session)).toMatchObject([{ token, status: 200 }])
    expect(savedTokens()).toEqual([])
    expect(session.app.getCachedUserId()).toBeNull()
  })

  it.each<[string, (session: AppSession) => Promise<unknown>]>([
    ['nobody renewed yet', async () => undefined],
    [
      'the server does not renew',
      async session => {
        session.overrides.set(RENEW, { status: 429 })
        expect(await outcomeOf(listFiles(session))).toContain(SESSION_UNCONFIRMED_TEXT)
      },
    ],
  ])('with a token that expired and that %s, without renewing it', async (_why, before) => {
    const session = await signedIn()
    session.clock.sleep(TOKEN_LIFE_MS + 60_000)
    await before(session)
    const token = session.internals.sessionToken
    const renewals = session.renewals()

    expect(await session.app.logout()).toEqual(SIGNED_OUT)

    expect(session.ends()).toEqual(['logout'])
    expect(presented(session)).toMatchObject([{ token }])
    expect(session.renewals()).toBe(renewals)
  })

  it('with the token that a renewal on its way brings', async () => {
    const session = await signedIn()
    const before = session.internals.sessionToken
    const renewal = session.hold(RENEW)
    const renewing = session.advance(RENEWAL_AT_MS)
    await renewal.reached
    const leaving = session.app.logout()
    await renewing
    expect(presented(session)).toEqual([])
    renewal.release()

    expect(await leaving).toEqual(SIGNED_OUT)
    expect(session.renewals()).toBe(1)
    expect(presented(session)).toHaveLength(1)
    expect(presented(session)[0]!.token).not.toBe(before)
    expect(session.ends()).toEqual(['logout'])
  })

  it('and only empties the disk when nobody restored the saved session', async () => {
    const first = await signedIn()
    first.setOffline(true)
    vi.resetModules()
    const { AppService } = await import('../appService.js')
    const app = new AppService({ sessionClock: first.sessionClock })
    expect(await app.getSessionState()).toMatchObject({ authenticated: false })
    expect(savedTokens()).toHaveLength(1)
    first.setOffline(false)
    const from = first.requests().length

    expect(await app.logout()).toEqual(SIGNED_OUT)
    expect(savedTokens()).toEqual([])
    expect(first.requests().slice(from)).toEqual([])
  })
})

describe('a logout ends the session here', () => {
  it.each<[string, (session: AppSession) => void]>([
    ['there is no network', session => session.setOffline(true)],
    ['control-api is down', session => (session.server.faults.controlApiDown = true)],
    ['its database is down', session => (session.server.faults.databaseDown = true)],
  ])('although %s', async (_why, fail) => {
    const session = await signedIn()
    fail(session)
    expect(await session.app.logout()).toEqual(SIGNED_OUT)
    expect(session.app.getCachedUserId()).toBeNull()
    expect(savedTokens()).toEqual([])
    expect(session.ends()).toEqual([null])
    expect(presented(session)).toHaveLength(1)
  })

  it('although the server never answers, in four seconds', async () => {
    const session = await signedIn()
    const request = session.hold(LOGOUT)
    const leaving = session.app.logout()
    await request.reached
    await session.advance(3_900)
    expect(await settledOutcome(session, leaving)).toBe('blocked')
    await session.advance(200)
    expect(await settledOutcome(session, leaving)).toEqual(SIGNED_OUT)
    expect(session.app.getCachedUserId()).toBeNull()
    expect(presented(session)).toHaveLength(1)
  })

  it('although the uploads could not be suspended', async () => {
    const session = await signedIn()
    vi.spyOn(internalsOf(session), 'updateDesktopGfsUploadState').mockRejectedValueOnce(
      new Error('disk full')
    )
    expect(await session.app.logout()).toEqual(SIGNED_OUT)
    expect(session.app.getCachedUserId()).toBeNull()
    expect(savedTokens()).toEqual([])
    expect(session.ends()).toEqual(['logout'])
  })

  it('although the keychain keeps the token, which is worth nothing by then', async () => {
    const session = await signedIn()
    Object.assign(keychain.refuses, { set: true, delete: true })
    expect(await session.app.logout()).toEqual(TOKEN_LEFT)
    expect(session.app.getCachedUserId()).toBeNull()
    expect(session.ends()).toEqual(['logout'])

    expect(savedTokens()).toHaveLength(1)
    Object.assign(keychain.refuses, { set: false, delete: false })
    expect(await startAgain(session)).toMatchObject({ authenticated: false })
    expect(savedTokens()).toEqual([])
  })

  it('and says so when the token stays and the server did not hear of it', async () => {
    const session = await signedIn()
    Object.assign(keychain.refuses, { set: true, delete: true })
    session.setOffline(true)
    expect(await session.app.logout()).toEqual(TOKEN_LEFT)
    expect(session.app.getCachedUserId()).toBeNull()

    // Both failed, and the session is back. The notice is what the user has.
    session.setOffline(false)
    expect(await startAgain(session)).toMatchObject({ authenticated: true })
  })
})

describe('a logout resolves, although nobody can be told of it', () => {
  const broken = () => {
    throw new Error('the window is gone')
  }

  it('in the window', async () => {
    const session = await signedIn()
    Object.assign(session.app, { onSandboxUiSessionInvalidated: broken })
    const closing = vi.spyOn(session.app, 'closeSandboxUi')
    expect(await outcomeOf(session.app.logout())).toEqual(SIGNED_OUT)
    expect(session.app.getCachedUserId()).toBeNull()
    expect(closing).toHaveBeenCalledWith({ reason: 'session' })
  })

  it('among the plugins', async () => {
    const session = await signedIn()
    const { initPluginSdkRuntime } = await import('../pluginSdkRuntime.js')
    const runtime = initPluginSdkRuntime({} as never)
    vi.spyOn(runtime, 'notifySessionChanged').mockImplementation(broken)
    expect(await outcomeOf(session.app.logout())).toEqual(SIGNED_OUT)
    expect(runtime.notifySessionChanged).toHaveBeenCalledWith(false)
    expect(session.app.getCachedUserId()).toBeNull()
  })
})

describe('the app ends in the middle of a logout, and the next start stays signed out', () => {
  beforeEach(() => Object.defineProperty(process, 'platform', { value: 'darwin' }))

  it('while the server is asked', async () => {
    const session = await signedIn()
    const request = session.hold(LOGOUT)
    void session.app.logout()
    await request.reached
    // Without the wait of a quit: the disk was empty before the request left.
    expect(savedTokens()).toEqual([])
    expect(await startAgain(session)).toMatchObject({ authenticated: false })
  })

  it('while the uploads stop', async () => {
    const session = await signedIn()
    const stopping = deferred<void>()
    vi.spyOn(internalsOf(session), 'updateDesktopGfsUploadState').mockReturnValueOnce(
      stopping.promise
    )
    void session.app.logout()
    // The step after the click, before anything of the disk could be over.
    await Promise.resolve()
    await quit()
    expect(savedTokens()).toEqual([])
    expect(await startAgain(session)).toMatchObject({ authenticated: false })
  })
})

describe('a logout and the uploads', () => {
  const upload = (state: string) => ({
    ok: true,
    data: {
      uploadId: UPLOAD_ID,
      drive: 'main',
      operation: 'create',
      expectedBytes: 4,
      partBytes: 4,
      partCount: 1,
      state,
      contiguousBytes: 0,
      committedBytes: 0,
      committedPartCount: 0,
      activePartCount: 0,
      expiresAt: '2030-01-01T00:00:00.000Z',
    },
  })
  const routes: AppSessionOptions['routes'] = {
    'GET /api/v1/me/gfs/capabilities': () => ({
      status: 200,
      body: { upload: { resumableV2: { enabled: true, maxConcurrentPartsPerSession: 1 } } },
    }),
    'POST /api/v1/me/gfs/uploads': () => ({ status: 200, body: upload('uploading') }),
    [`POST /api/v1/me/gfs/uploads/${UPLOAD_ID}/complete`]: () => ({
      status: 200,
      body: upload('completed'),
    }),
  }
  const uploadsIn = (session: AppSession, from: number) =>
    session
      .requests()
      .slice(from)
      .filter(({ route }) => route.includes('/gfs/'))
  const send = async (session: AppSession) => {
    const filePath = path.join(session.userDataDir, 'source.txt')
    await fsp.writeFile(filePath, 'part')
    return outcomeOf(session.app.createGfsFileFromPath(RID, 'a.txt', filePath))
  }
  /** The upload was cut, and the note of it on the disk takes as long as the test wants. */
  async function leavingWithSlowUpload() {
    const session = await signedIn({ routes })
    const part = session.hold(PART)
    const running = send(session)
    await part.reached
    const stopped = deferred<void>()
    const internals = internalsOf(session)
    const update = internals.updateDesktopGfsUploadState.bind(internals)
    vi.spyOn(internals, 'updateDesktopGfsUploadState').mockImplementationOnce(async change => {
      await stopped.promise
      await update(change)
    })
    const leaving = session.app.logout()
    // Everything that a logout does before it waits for the uploads.
    await vi.waitFor(() => expect(session.ends()).toEqual(['logout']))
    await session.settle()
    return { ...session, leaving, running, stopped }
  }

  it('ends the session without waiting for an upload that takes long to stop', async () => {
    const session = await leavingWithSlowUpload()
    expect(await settledOutcome(session, session.running)).not.toBe('blocked')
    expect(savedTokens()).toEqual([])
    expect(await settledOutcome(session, session.leaving)).toBe('blocked')
    session.stopped.resolve()
    expect(await session.leaving).toEqual(SIGNED_OUT)
  })

  it('lets nobody sign in until that upload is over', async () => {
    const session = await leavingWithSlowUpload()
    const next = session.signIn('user-b')
    expect(await settledOutcome(session, next)).toBe('blocked')
    expect(session.app.getCachedUserId()).toBe(sessionUuid('user-a'))
    session.stopped.resolve()
    await next
    // A suspension that ended now would take this upload off the registry.
    const part = session.hold(PART)
    const running = send(session)
    await part.reached
    const { state } = (await session.app.getGfsUploadSnapshot(UPLOAD_ID))!
    expect(state).toBe('uploading')
    part.release()
    await running
  })

  it('sends no part once the logout began, however long the keychain takes', async () => {
    const session = await signedIn({ routes })
    keychain.gate = deferred()
    const from = session.requests().length
    const leaving = session.app.logout()
    await session.settle()
    expect(await settledOutcome(session, send(session))).toEqual(
      expect.stringMatching(/unavailable/)
    )
    keychain.gate.resolve()
    expect(await leaving).toEqual(SIGNED_OUT)
    expect(uploadsIn(session, from)).toEqual([])
  })

  it('refuses the others meanwhile, and tells them once it is over', async () => {
    const session = await leavingWithSlowUpload()
    const renewals = session.renewals()
    const listing = outcomeOf(listFiles(session))
    expect(await settledOutcome(session, listing)).toBe('blocked')
    expect(session.count(FILES)).toBe(1)
    session.stopped.resolve()
    expect(await session.leaving).toEqual(SIGNED_OUT)
    expect(await settledOutcome(session, listing)).not.toBe('blocked')
    expect(session.renewals()).toBe(renewals)
    expect(session.sessionEnded.mock.calls.map(([exit]) => exit.reason)).toEqual(['logout'])
    await session.signIn('user-b')
    expect(session.app.getCachedUserId()).toBe(sessionUuid('user-b'))
    expect(session.ends()).toEqual(['logout', null])
  })
})

describe('a sign-in that the app does not take', () => {
  /** `overtake` runs while the answer of the sign-in of `user-b` is on its way. */
  async function overtaken(session: AppSession, overtake: () => Promise<unknown>) {
    const login = session.hold(LOGIN)
    const signingIn = outcomeOf(session.signIn('user-b'))
    await login.reached
    await overtake()
    login.release()
    const outcome = await signingIn
    await session.settle()
    return outcome
  }

  it('has its session ended after a logout', async () => {
    const session = await openApp()
    expect(await overtaken(session, () => session.app.logout())).toBe('stale_session_generation')
    expect(session.ends()).toEqual(['logout'])
    expect(presented(session)).toHaveLength(1)
    expect(savedTokens()).toEqual([])
    expect(session.app.getCachedUserId()).toBeNull()
  })

  it('has its session ended after another sign-in, whose own goes on', async () => {
    const session = await openApp()
    await overtaken(session, () => session.signIn('user-a'))
    expect(session.app.getCachedUserId()).toBe(sessionUuid('user-a'))
    expect(savedTokens()).toEqual([session.internals.sessionToken])
    expect(presented(session)).toHaveLength(1)
    expect(session.server.alive(session.sid())).toBe(true)
    expect(session.ends().filter(reason => reason === null)).toHaveLength(1)
  })

  it('has it ended by the server that issued it, whichever environment is active', async () => {
    const session = await openApp()
    await overtaken(session, () => session.app.selectRuntimeConfig(session.optionB.id))
    expect(session.ends()).toEqual(['logout'])
    expect(presented(session)).toMatchObject([{ origin: new URL(session.restA).origin }])
  })

  it('has it ended when the uploads of the session in use do not stop, which goes on', async () => {
    const session = await signedIn()
    const token = session.internals.sessionToken
    vi.spyOn(internalsOf(session), 'updateDesktopGfsUploadState').mockRejectedValueOnce(
      new Error('disk full')
    )
    expect(await outcomeOf(session.signIn('user-b'))).toBe('disk full')
    await session.settle()
    expect(session.internals.sessionToken).toBe(token)
    expect(savedTokens()).toEqual([token])
    expect(session.ends()).toEqual([null, 'logout'])
  })

  it('never ends the session in use, whatever token of it the server answered with', async () => {
    const session = await signedIn()
    const replaced = session.internals.sessionToken!
    await session.advance(RENEWAL_AT_MS + 1_000)
    expect(session.internals.sessionToken).not.toBe(replaced)
    session.overrides.set(LOGIN, {
      status: 200,
      body: { token: replaced, me: session.internals.me },
    })
    vi.spyOn(internalsOf(session), 'updateDesktopGfsUploadState').mockRejectedValueOnce(
      new Error('disk full')
    )
    expect(await outcomeOf(session.signIn())).toBe('disk full')
    await session.settle()
    expect(presented(session)).toEqual([])
    expect(session.ends()).toEqual([null])
  })

  it('holds nobody while the server is asked', async () => {
    const session = await openApp()
    const login = session.hold(LOGIN)
    const signingIn = session.signIn('user-b')
    await login.reached
    await session.app.logout()
    const request = session.hold(LOGOUT)
    login.release()
    expect(await settledOutcome(session, signingIn)).toBe('stale_session_generation')
    await request.reached
    expect(await settledOutcome(session, session.signIn('user-a'))).toMatchObject({
      authenticated: true,
    })
    request.release()
  })

  it('keeps its session when it failed after taking it, and a logout ends it', async () => {
    const session = await openApp()
    const store = internalsOf(session).tokenStore
    vi.spyOn(store, 'setSessionToken').mockRejectedValueOnce(new Error('disk full'))
    expect(await outcomeOf(session.signIn('user-b'))).toBe('disk full')
    await session.settle()
    expect(session.app.getCachedUserId()).toBe(sessionUuid('user-b'))
    expect(presented(session)).toEqual([])
    expect(session.ends()).toEqual([null])

    expect(await session.app.logout()).toEqual(SIGNED_OUT)
    expect(session.ends()).toEqual(['logout'])
  })
})
