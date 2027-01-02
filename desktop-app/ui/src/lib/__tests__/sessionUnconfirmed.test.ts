import { describe, expect, it, vi } from 'vitest'
import { gfsHttpStatusOf, isGfsNameConflict } from '@clerum/gfs-interaction-policy'
import { SessionUnconfirmedError } from '../../../../src/sessionUnconfirmed'
import type { MoveCommitDeps } from '../../gfs/moveCommit'
import { commitGfsMove, toastMoveOutcome } from '../../gfs/moveCommit'
import { classifyErrorKind, httpErrorStatus, isAuthorizationError } from '../format'
import {
  describeGfsGrantError,
  describeGfsReadError,
  isGfsSessionAuthorityFailure,
  isSessionUnconfirmed,
} from '../gfsGrantErrors'
import { userErrorMessage } from '../userErrorMessage'

/** Main's own error as Electron hands it to the window. */
const overIpc = (channel: string) =>
  new Error(`Error invoking remote method '${channel}': ${new SessionUnconfirmedError()}`)
const error = overIpc('gfs:listChildren')
const TEXT = 'Evenfire could not confirm your session. Try again in a moment.'

describe('a request that main could not send with a confirmed session', () => {
  it('has a text that says nothing of a refusal', () => {
    expect(new SessionUnconfirmedError().message).not.toMatch(
      /401|403|not authenticated|unauthenticated|unauthorized|forbidden/i
    )
    expect('status' in new SessionUnconfirmedError()).toBe(false)
  })

  it('is recognized with the IPC wrapper and without it, and nothing else is', () => {
    expect(isSessionUnconfirmed(error)).toBe(true)
    expect(isSessionUnconfirmed(new SessionUnconfirmedError())).toBe(true)
    expect(isSessionUnconfirmed(new Error(`500: ${new SessionUnconfirmedError().message}`))).toBe(
      false
    )
  })

  it('takes no files and no conversation away', () => {
    for (const surface of ['discovery', 'operation'] as const)
      expect(isGfsSessionAuthorityFailure(error.message, surface)).toBe(false)
    expect(isAuthorizationError(error)).toBe(false)
    expect(httpErrorStatus(error)).toBeUndefined()
    expect(gfsHttpStatusOf(error)).toBeNull()
    expect(isGfsNameConflict(error)).toBe(false)
  })

  it('is shown without its code', () => {
    expect(userErrorMessage(error)).toBe(TEXT)
    expect(userErrorMessage(new SessionUnconfirmedError().message)).toBe(TEXT)
    // A message made for the user is passed on, and read again further on.
    expect(isSessionUnconfirmed(userErrorMessage(error))).toBe(true)
    expect(userErrorMessage(new Error('500: down'))).toBe('500: down')
    expect(describeGfsReadError(error).message).toBe(TEXT)
    expect(describeGfsGrantError(error)).toEqual({ code: null, message: TEXT, severity: 'error' })
    expect(classifyErrorKind(error.message)).toBe('network')
  })
})

describe('a move that main could not send with a confirmed session', () => {
  const source = {
    resourceId: 'r-1',
    gfsUri: 'gfs://main/r1',
    kind: 'file' as const,
    name: 'report.md',
  }
  const resolved = { ...source, version: 7, parentResourceId: 'old-parent' }
  const move = (deps: Pick<MoveCommitDeps, 'resolveSource' | 'moveResource'>) =>
    commitGfsMove(
      { ...deps, isSessionAuthorityFailure: e => isGfsSessionAuthorityFailure(String(e)) },
      { source, destination: { resourceId: 'dest-1', name: 'Dest' } }
    )

  it('did not happen when the source could not be read', async () => {
    const moveResource = vi.fn()
    const resolveSource = vi.fn().mockRejectedValue(overIpc('gfs:resolve'))
    expect(await move({ resolveSource, moveResource })).toEqual({
      status: 'not-moved',
      message: TEXT,
    })
    expect(moveResource).not.toHaveBeenCalled()
  })

  it('did not happen when the move was refused, and nothing is looked up again', async () => {
    const resolveSource = vi.fn().mockResolvedValue(resolved)
    const moveResource = vi.fn().mockRejectedValue(overIpc('gfs:move'))
    const outcome = await move({ resolveSource, moveResource })
    expect(outcome).toEqual({ status: 'not-moved', message: TEXT })
    expect(resolveSource).toHaveBeenCalledTimes(1)
    const pushToast = vi.fn()
    toastMoveOutcome(pushToast, outcome, 'report.md', 'Dest', 'file')
    expect(pushToast.mock.calls).toEqual([[expect.stringContaining(TEXT), 'error']])
  })

  it('stays unconfirmed when it was sent, its answer was lost and the lookup is refused', async () => {
    const resolveSource = vi
      .fn()
      .mockResolvedValueOnce(resolved)
      .mockRejectedValueOnce(overIpc('gfs:resolve'))
    const moveResource = vi.fn().mockRejectedValue(new Error('fetch failed'))
    expect(await move({ resolveSource, moveResource })).toMatchObject({ status: 'unconfirmed' })
  })
})
