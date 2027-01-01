// @vitest-environment jsdom
/** How a window begins after an exit, and what it shows while one is under way. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { MainWindowDocument } from '../../../../../src/mainWindowDocument'
import { type SessionExit, SessionExits } from '../../../../../src/sessionExit'
import { useAuthController } from '../useAuthController'

const nothing = () => () => undefined
let signingOutListener: (signingOut: boolean) => void
let signedInUserId: string | null
/** Main's answer to a window that asks whether an exit is under way. */
let leaving: boolean | Error
const main = vi.fn()
const logout = vi.fn()

beforeEach(() => {
  signedInUserId = null
  leaving = false
  logout.mockReset()
  main.mockReset().mockResolvedValue(null)
  window.clerum = {
    ...window.clerum,
    auth: {
      getRuntimeConfigState: async () => ({ options: [], selectedOptionId: null }),
      getSessionGeneration: async () => 1,
      getLoginMethods: async () => ({
        model: { kind: 'methods', provider: null, password: true },
        generation: 0,
      }),
      getBrowserSignInState: async () => ({ attemptId: null, phase: 'idle' }),
      onBrowserSignInChanged: nothing,
      onDesktopSetupToken: nothing,
      onDesktopEnvironmentSetup: nothing,
      onSessionRenewalChanged: nothing,
      onSigningOut: (listener: typeof signingOutListener) => {
        signingOutListener = listener
        return () => undefined
      },
      isSigningOut: async () => {
        if (leaving instanceof Error) throw leaving
        return leaving
      },
      getLastSessionExit: main,
      logout,
    },
  } as never
})
afterEach(cleanup)

/** Main's own answer to the window that follows these exits. */
function mainAfter(...exits: SessionExit[]) {
  const sessionExits = new SessionExits({
    document: new MainWindowDocument(),
    onLeaving() {},
    retire() {},
  })
  exits.forEach(exit => sessionExits.begin().ended(exit, ['acme']))
  main.mockImplementation(async () => structuredClone(sessionExits.lastFor(signedInUserId)))
}

function boot(onSessionNeedsLoad = vi.fn(async () => undefined)) {
  const said: string[] = []
  const setStatus = vi.fn((message: string, tone?: string) => void said.push(`${tone}: ${message}`))
  const hook = renderHook(() => useAuthController({ setStatus, onSessionNeedsLoad }))
  return { hook, said, setStatus }
}
const exitOf = (details: Partial<SessionExit>): SessionExit => ({
  reason: 'logout',
  email: 'ana@example.test',
  environment: 'Acme',
  savedTokenLeft: false,
  ...details,
})
const tokenLeft =
  'warn: Signed out, but some local cleanup failed: the saved sign-in could not be removed, so Evenfire may sign you in again on this computer. To check, quit and reopen it while online and in “Acme”. If it signs you in, log out again.'

describe('the window that follows an exit', () => {
  it.each([
    ['logout', false, ['success: Logged out.']],
    ['logout', true, [tokenLeft]],
    ['expired', false, ['info: Your session ended. Sign in again.']],
    ['expired', true, ['info: Your session ended. Sign in again.', tokenLeft]],
    ['password_updated', false, ['info: Signed out after password update.']],
    ['password_updated', true, ['info: Signed out after password update.', tokenLeft]],
    ['environment_switch', false, []],
    ['environment_switch', true, [tokenLeft]],
  ] as const)('says why: %s, with a token left: %s', async (reason, savedTokenLeft, expected) => {
    mainAfter(exitOf({ reason, savedTokenLeft }))
    const { hook, said } = boot()
    await waitFor(() => expect(hook.result.current.booting).toBe(false))
    expect(said).toEqual(expected)
    expect(hook.result.current.email).toBe('ana@example.test')
  })

  it('leaves time to read what to do about a token that stayed', async () => {
    mainAfter(exitOf({ savedTokenLeft: true }))
    const { hook, setStatus } = boot()
    await waitFor(() => expect(hook.result.current.booting).toBe(false))
    expect(setStatus.mock.calls[0]).toEqual([
      expect.any(String),
      'warn',
      undefined,
      { toastDurationMs: 10_000 },
    ])
  })

  it('says nothing with somebody signed in, nor when no session has ended', async () => {
    mainAfter(exitOf({}))
    signedInUserId = 'bea'
    const signedIn = boot()
    await waitFor(() => expect(signedIn.hook.result.current.booting).toBe(false))
    signedInUserId = null
    mainAfter()
    const first = boot()
    await waitFor(() => expect(first.hook.result.current.booting).toBe(false))
    expect([...signedIn.said, ...first.said]).toEqual([])
    expect(first.hook.result.current.email).toBe('')
  })

  it('has not started until it has said it, so nothing that main held arrives before', async () => {
    let answer!: (exit: SessionExit) => void
    main.mockReturnValue(new Promise(resolve => (answer = resolve)))
    const { hook, said } = boot()
    await waitFor(() => expect(main).toHaveBeenCalled())
    expect(hook.result.current.booting).toBe(true)
    await act(async () => answer(exitOf({})))
    expect(said).toEqual(['success: Logged out.'])
    expect(hook.result.current.booting).toBe(false)
  })

  it('starts all the same when the session or the reason cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    main.mockRejectedValue(new Error('no answer'))
    const failed = vi.fn(async () => {
      throw new Error('no network')
    })
    const { hook, said } = boot(failed)
    await waitFor(() => expect(hook.result.current.booting).toBe(false))
    expect(said).toEqual(['error: Startup failed: no network'])
  })
})

describe('the window that an exit takes away', () => {
  it('says that it is signing out as main does, whoever asked for it', async () => {
    const { hook } = boot()
    await waitFor(() => expect(hook.result.current.booting).toBe(false))
    act(() => signingOutListener(true))
    expect(hook.result.current.signingOut).toBe(true)
    // A change of environment that did not happen after all.
    act(() => signingOutListener(false))
    expect(hook.result.current.signingOut).toBe(false)
  })

  it('says it from the click on, and says nothing else when main is done', async () => {
    let done!: () => void
    logout.mockReturnValue(new Promise<void>(resolve => (done = resolve)))
    const { hook, said } = boot()
    await waitFor(() => expect(hook.result.current.booting).toBe(false))
    act(() => void hook.result.current.handleLogout())
    expect(hook.result.current.signingOut).toBe(true)
    await act(async () => done())
    expect(hook.result.current.signingOut).toBe(true)
    expect(said).toEqual([])
    expect(logout).toHaveBeenCalledWith(undefined)
  })

  it('goes on when the logout could not be asked for', async () => {
    logout.mockRejectedValue(new Error('no answer'))
    const { hook, said } = boot()
    await waitFor(() => expect(hook.result.current.booting).toBe(false))
    await act(async () => hook.result.current.handleLogout())
    expect(hook.result.current.signingOut).toBe(false)
    expect(said).toEqual(['error: Logout failed: no answer'])
  })

  it('goes on too when main does not even say whether another exit is under way', async () => {
    logout.mockRejectedValue(new Error('no answer'))
    leaving = new Error('no answer either')
    const { hook, said } = boot()
    await waitFor(() => expect(hook.result.current.booting).toBe(false))
    await act(async () => hook.result.current.handleLogout())
    expect(hook.result.current.signingOut).toBe(false)
    expect(said).toEqual(['error: Logout failed: no answer'])
  })

  it('keeps saying it when the logout fails with another exit under way', async () => {
    logout.mockRejectedValue(new Error('no answer'))
    const { hook } = boot()
    await waitFor(() => expect(hook.result.current.booting).toBe(false))
    act(() => signingOutListener(true))
    leaving = true
    await act(async () => hook.result.current.handleLogout())
    expect(hook.result.current.signingOut).toBe(true)
    // Until main says that the other one does not happen either.
    act(() => signingOutListener(false))
    expect(hook.result.current.signingOut).toBe(false)
  })
})
