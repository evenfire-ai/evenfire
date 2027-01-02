import type { MainWindowDocument } from './mainWindowDocument.js'

export type SessionExitReason = 'logout' | 'password_updated' | 'environment_switch' | 'expired'

export type SessionExit = Readonly<{
  reason: SessionExitReason
  /** Fills the sign-in form of the next document. */
  email: string | null
  /** What to call the environment of the session: another one may be active by now. */
  environment: string
  /** The saved token may still be there, and then a later start signs the user in again. */
  savedTokenLeft: boolean
}>

/** An exit that was asked for. It ends in one of the two, and what is said after that is ignored. */
export interface SessionExitInProgress {
  /** `envKeys`: every name of the environment that its token may be saved under. */
  ended(exit: SessionExit, envKeys: readonly string[]): void
  /** The session goes on after all. */
  calledOff(): void
}

/**
 * The exits from a session: every one ends here, whoever asked for it, and it takes the document of
 * the main window with it. Nothing that the user saw or asked for outlives that document, so nobody
 * has to clean it up.
 */
export class SessionExits {
  private last: SessionExit | null = null
  /** Where the token that `last` tells of may be. They stay in main. */
  private tokenKeys: readonly string[] = []

  constructor(
    private readonly deps: {
      document: Pick<MainWindowDocument, 'beginExit'>
      /** The window waits for an exit, or no longer does and stays as it was. */
      onLeaving: (leaving: boolean) => void
      /** Takes away what main itself shows of the user who left. */
      retire: () => void
    }
  ) {}

  begin(): SessionExitInProgress {
    const exit = this.deps.document.beginExit()
    this.deps.onLeaving(true)
    return {
      ended: (details, envKeys) => {
        if (!exit.isOpen()) return
        this.tell(details, envKeys)
        this.deps.retire()
        exit.done()
      },
      calledOff: () => {
        if (!exit.isOpen()) return
        if (exit.calledOff()) this.deps.onLeaving(false)
      },
    }
  }

  /**
   * With nobody signed in, as in a second logout, the address of the exit before it stays. So does the
   * saved token that it told of, unless this one had a go at every key that it may be under. What the user
   * calls the environment would not do: one that is set up again keeps its name under another key.
   */
  private tell(exit: SessionExit, envKeys: readonly string[]): void {
    const before = exit.email === null ? this.last : null
    const tokenStays =
      before?.savedTokenLeft && !this.tokenKeys.every(envKey => envKeys.includes(envKey))
    this.last = {
      ...exit,
      email: exit.email ?? before?.email ?? null,
      ...(tokenStays && { savedTokenLeft: true, environment: before.environment }),
    }
    if (!tokenStays) this.tokenKeys = envKeys
  }

  /** For the sign-in screen, so never while somebody is signed in. The next exit overwrites it. */
  lastFor(signedInUserId: string | null): SessionExit | null {
    return signedInUserId === null ? this.last : null
  }
}
