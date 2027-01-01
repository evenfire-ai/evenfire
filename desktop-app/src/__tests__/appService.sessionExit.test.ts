/**
 * The exits from a session as the service tells them: what each one says, when it is announced, and
 * what keeps the user who left from coming back. The window is in main.sessionExit.model.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import { cleanupNativeCommitTestHarness } from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  type AppSessionOptions,
  LOGIN,
  LOGOUT,
  createAppSession,
  outcomeOf,
  settledOutcome,
} from '../../testSupport/session/appServiceSession.js'

beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => undefined))
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await cleanupNativeCommitTestHarness()
})

/** User A signed in, on a disk that keeps one token for each name of an environment. */
async function signedIn(appService?: AppSessionOptions['appService']) {
  const session = await createAppSession({ appService })
  const saved = new Map<string, string>()
  const disk = { refuses: false, rejects: false }
  const { tokenStore } = session
  tokenStore.setSessionToken.mockImplementation(async (token: string, envKey: string) => {
    saved.set(envKey, token)
  })
  tokenStore.getSessionToken.mockImplementation(
    async (envKey: string, { legacyEnvKeys = [] }: { legacyEnvKeys?: string[] } = {}) =>
      [envKey, ...legacyEnvKeys].map(key => saved.get(key)).find(Boolean) ?? null
  )
  tokenStore.clearSessionToken.mockImplementation(
    async (envKey: string, { legacyEnvKeys = [] }: { legacyEnvKeys?: string[] } = {}) => {
      if (disk.rejects) throw new Error('the keychain is locked')
      const keys = [envKey, ...legacyEnvKeys]
      if (!disk.refuses) keys.forEach(key => saved.delete(key))
      return { tokenLeft: keys.some(key => saved.has(key)) }
    }
  )
  await session.signIn()
  const exits = () => session.sessionEnded.mock.calls.map(([exit]) => exit)
  return { ...session, saved, disk, exits }
}
const ana = { email: 'user-a@example.test', environment: 'Environment A', savedTokenLeft: false }
const signedOut = { authenticated: false, me: null }

describe('what an exit tells', () => {
  it('of a logout, by what asked for it', async () => {
    const session = await signedIn()
    await session.app.logout()
    await session.app.logout('password_updated')
    expect(session.exits()).toEqual([
      { ...ana, reason: 'logout' },
      { ...ana, reason: 'password_updated', email: null },
    ])
  })

  it('of a session that the server ended', async () => {
    const session = await signedIn()
    session.disk.refuses = true
    session.server.endElsewhere(session.sid())
    await outcomeOf(session.app.listAccessibleGfsResources('main'))
    await vi.waitFor(() => expect(session.exits()).toHaveLength(1))
    expect(session.exits()).toEqual([{ ...ana, reason: 'expired', savedTokenLeft: true }])
  })

  it('of a change of environment: the one that was left, not the one that is active', async () => {
    const session = await signedIn()
    await session.app.selectRuntimeConfig(session.optionB.id)
    expect(session.exits()).toEqual([{ ...ana, reason: 'environment_switch' }])
  })

  it('of a change of environment whose save fails once the environment is another', async () => {
    const session = await signedIn()
    const write = fs.writeFile
    vi.spyOn(fs, 'writeFile').mockImplementation(async (...args: Parameters<typeof write>) => {
      if (/index[^/]*$/.test(String(args[0]))) throw new Error('the disk is full')
      return write(...args)
    })
    expect(await outcomeOf(session.app.selectRuntimeConfig(session.optionB.id))).toBe(
      'the disk is full'
    )
    expect(session.runtimeConfig.getDesktopRuntimeConfigState().activeOptionId).toBe(
      session.optionB.id
    )
    expect(session.exits()).toEqual([{ ...ana, reason: 'environment_switch' }])
    expect(session.saved.size).toBe(0)
    expect(await session.app.getSessionState()).toMatchObject(signedOut)
  })

  it('that the saved token may still be there, when the keychain rejects its removal', async () => {
    const ended = await signedIn()
    ended.disk.rejects = true
    ended.server.endElsewhere(ended.sid())
    await outcomeOf(ended.app.listAccessibleGfsResources('main'))
    await vi.waitFor(() => expect(ended.exits()).toHaveLength(1))
    expect(ended.exits()).toEqual([{ ...ana, reason: 'expired', savedTokenLeft: true }])

    const changed = await signedIn()
    changed.disk.rejects = true
    await outcomeOf(changed.app.selectRuntimeConfig(changed.optionB.id))
    expect(changed.exits()).toEqual([
      { ...ana, reason: 'environment_switch', savedTokenLeft: true },
    ])
  })

  it('nothing of a change with nobody signed in, nor of a sign-in that fails', async () => {
    const session = await signedIn()
    await session.app.logout()
    await session.app.selectRuntimeConfig(session.optionB.id)
    session.overrides.set(LOGIN, { status: 401, body: { error: 'invalid_credentials' } })
    await outcomeOf(session.signIn())
    expect(session.exits()).toHaveLength(1)
  })
})

describe('when an exit is announced', () => {
  const window = () => {
    const events: string[] = []
    let count = 0
    const beginSessionExit = () => {
      const name = `exit ${(count += 1)}`
      events.push(`${name} begins`)
      let open = true
      const say = (what: string) => {
        if (open) events.push(`${name} ${what}`)
        open = false
      }
      return { ended: () => say('ends'), calledOff: () => say('is called off') }
    }
    return { events, beginSessionExit }
  }

  it('a logout, before it gets its turn', async () => {
    const { events, beginSessionExit } = window()
    const session = await signedIn({ beginSessionExit })
    const turn = session.holdCommits()
    const leaving = session.app.logout()
    expect(events).toEqual(['exit 1 begins'])
    turn.release()
    await leaving
    expect(events).toEqual(['exit 1 begins', 'exit 1 ends'])
  })

  it('a change of environment that fails takes back its own and leaves the logout behind it', async () => {
    const { events, beginSessionExit } = window()
    const session = await signedIn({ beginSessionExit })
    const turn = session.holdCommits()
    const changing = outcomeOf(session.app.selectRuntimeConfig('no such environment'))
    const leaving = session.app.logout()
    turn.release()
    await Promise.all([changing, leaving])
    expect(events).toEqual([
      'exit 1 begins',
      'exit 2 begins',
      'exit 2 is called off',
      'exit 1 ends',
    ])
  })
})

describe('a token that could not be removed', () => {
  it('does not sign its user in again, whoever asks and however often the app starts again', async () => {
    const session = await signedIn()
    session.disk.refuses = true
    await session.app.logout()
    expect(session.saved.size).toBe(1)
    session.clock.sleep(60_000)
    expect(await session.app.getSessionState()).toMatchObject(signedOut)
    // As when the first window could not start, and the user opens another.
    expect(await session.app.initialize()).toMatchObject(signedOut)
    expect(session.count('GET /api/v1/me')).toBe(0)
  })

  it('nor under the older name of its environment, which has no RPC address', async () => {
    const session = await signedIn()
    session.disk.refuses = true
    // Nor does the server end it: otherwise its token would be good for nothing.
    session.overrides.set(LOGOUT, { status: 500 })
    await session.app.logout()
    const [token] = session.saved.values()
    await session.app.saveRuntimeConfig({
      externalRestApiBaseUrl: session.restA,
      rpcProxyBaseUrl: '',
      appName: 'Environment A',
    })
    const olderName = session.runtimeConfig.getActiveEnvKey()
    expect([...session.saved.keys()]).not.toContain(olderName)
    session.saved.set(olderName, token!)
    session.clock.sleep(60_000)
    expect(await session.app.getSessionState()).toMatchObject(signedOut)
  })

  it('does not bar another environment, and a sign-in lifts the mark of its own', async () => {
    const session = await signedIn()
    session.disk.refuses = true
    await session.app.logout()
    await session.app.selectRuntimeConfig(session.optionB.id)
    session.saved.set(session.runtimeConfig.getActiveEnvKey(), session.serverB.issue('user-b'))
    expect(await session.app.getSessionState()).toMatchObject({ authenticated: true })

    const again = await signedIn()
    await again.app.logout()
    await again.signIn()
    const { exitedEnvKeys } = again.internals as unknown as { exitedEnvKeys: Set<string> }
    expect([...exitedEnvKeys]).toEqual([])
  })
})

describe('a document that is about to be replaced', () => {
  it('gets no sign-in: main refuses at once, before anything ahead in the queue', async () => {
    const window = { going: false }
    const session = await signedIn({ isWindowBeingReplaced: () => window.going })
    await session.app.logout()
    window.going = true
    const turn = session.holdCommits()
    expect(await settledOutcome(session, session.signIn())).toBe('document_replaced')
    expect(await settledOutcome(session, session.app.startBrowserSignIn())).toBe(
      'document_replaced'
    )
    turn.release()
  })
})
