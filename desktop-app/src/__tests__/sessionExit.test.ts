import { describe, expect, it, vi } from 'vitest'
import { MainWindowDocument } from '../mainWindowDocument.js'
import { type SessionExit, SessionExits } from '../sessionExit.js'

const exit = (details: Partial<SessionExit> = {}): SessionExit => ({
  reason: 'logout',
  email: 'ana@example.test',
  environment: 'Acme',
  savedTokenLeft: false,
  ...details,
})

function mainWindow() {
  const reload = vi.fn()
  const document = new MainWindowDocument()
  document.attach({ isLoading: () => false, reload, documentToken: () => 'document' })
  document.onReady('document')
  const onLeaving = vi.fn()
  const retire = vi.fn()
  const exits = new SessionExits({ document, onLeaving, retire })
  /** The document that the reload brings, once it has booted. */
  const nextDocument = () => {
    document.onCommitted()
    document.onLoadStopped()
    return document.onReady('document')
  }
  return { document, exits, reload, onLeaving, retire, nextDocument }
}

describe('SessionExits', () => {
  it('takes the window from the moment an exit is asked for until its next document is ready', () => {
    const { document, exits, reload, nextDocument } = mainWindow()
    const leaving = exits.begin()
    expect([document.isReady(), document.isBeingReplaced(), document.isLeaving()]).toEqual([
      false,
      true,
      true,
    ])
    expect(reload).not.toHaveBeenCalled()

    leaving.ended(exit(), ['acme'])
    expect(reload).toHaveBeenCalledOnce()
    expect([document.isReady(), document.isBeingReplaced(), document.isLeaving()]).toEqual([
      false,
      true,
      false,
    ])
    expect(nextDocument()).toBe(true)
    expect([document.isReady(), document.isBeingReplaced()]).toEqual([true, false])
  })

  it('gives the window back when the exit does not happen', () => {
    const { document, exits, reload, onLeaving } = mainWindow()
    const change = exits.begin()
    change.calledOff()
    // Whatever it says after that is ignored.
    change.ended(exit(), ['acme'])
    change.calledOff()
    expect(document.isReady()).toBe(true)
    expect(onLeaving.mock.calls).toEqual([[true], [false]])
    expect(reload).not.toHaveBeenCalled()
    expect(exits.lastFor(null)).toBeNull()
  })

  it('keeps the window waiting for another exit behind the one that does not happen', () => {
    const { document, exits, reload, onLeaving } = mainWindow()
    const change = exits.begin()
    const logout = exits.begin()
    change.calledOff()
    expect(document.isLeaving()).toBe(true)
    expect(onLeaving).not.toHaveBeenCalledWith(false)
    logout.ended(exit(), ['acme'])
    expect(reload).toHaveBeenCalledOnce()
  })

  it('replaces again a document that booted while a second exit was still under way', () => {
    const { document, exits, reload, nextDocument } = mainWindow()
    const first = exits.begin()
    const second = exits.begin()
    first.ended(exit(), ['acme'])
    nextDocument()
    expect(document.isReady()).toBe(false)
    second.ended(exit({ reason: 'password_updated' }), ['acme'])
    expect(reload).toHaveBeenCalledTimes(2)
    expect(exits.lastFor(null)?.reason).toBe('password_updated')
  })

  it('shares one reload between the exits that end before it arrives', () => {
    const { exits, reload } = mainWindow()
    const both = [exits.begin(), exits.begin()]
    both.forEach(leaving => leaving.ended(exit(), ['acme']))
    expect(reload).toHaveBeenCalledOnce()
  })

  it('waits with the next window for an exit that was asked for before it opened', () => {
    const { document, exits } = mainWindow()
    const leaving = exits.begin()
    const reload = vi.fn()
    document.attach({ isLoading: () => false, reload, documentToken: () => 'next' })
    expect(document.onReady('next')).toBe(true)
    expect(document.isReady()).toBe(false)
    leaving.ended(exit(), ['acme'])
    expect(reload).toHaveBeenCalledOnce()
  })

  it('keeps the address of the last user through an exit with nobody signed in', () => {
    const { exits } = mainWindow()
    exits.begin().ended(exit(), ['acme'])
    exits.begin().ended(exit({ email: null, reason: 'password_updated' }), ['acme'])
    expect(exits.lastFor(null)).toEqual(exit({ reason: 'password_updated' }))
  })

  it('keeps telling of a saved token through an exit with nobody signed in, but not once it is gone', () => {
    const { exits } = mainWindow()
    const nobody = { email: null, reason: 'password_updated' } as const
    exits.begin().ended(exit({ savedTokenLeft: true }), ['acme'])
    exits.begin().ended(exit({ ...nobody, environment: 'Other' }), ['other'])
    expect(exits.lastFor(null)).toEqual(
      exit({ reason: 'password_updated', savedTokenLeft: true, environment: 'Acme' })
    )
    // The same environment, set up again: its token is under another key.
    exits.begin().ended(exit(nobody), ['acme set up again'])
    expect(exits.lastFor(null)?.savedTokenLeft).toBe(true)
    // Again in its own environment, where it is removed.
    exits.begin().ended(exit(nobody), ['acme'])
    expect(exits.lastFor(null)).toEqual(exit({ reason: 'password_updated' }))

    exits.begin().ended(exit({ savedTokenLeft: true }), ['acme'])
    exits.begin().ended(exit({ email: 'bea@example.test', environment: 'Other' }), ['other'])
    expect(exits.lastFor(null)).toEqual(exit({ email: 'bea@example.test', environment: 'Other' }))
  })

  it('keeps telling of a token that may be under a key that the next exit did not try', () => {
    const { exits } = mainWindow()
    exits.begin().ended(exit({ savedTokenLeft: true }), ['acme', 'acme before'])
    exits.begin().ended(exit({ email: null }), ['acme'])
    expect(exits.lastFor(null)?.savedTokenLeft).toBe(true)
    exits.begin().ended(exit({ email: null }), ['acme', 'acme before'])
    expect(exits.lastFor(null)?.savedTokenLeft).toBe(false)
  })

  it('tells nobody about the last exit while somebody is signed in', () => {
    const { exits } = mainWindow()
    exits.begin().ended(exit(), ['acme'])
    expect(exits.lastFor('bea')).toBeNull()
    expect(exits.lastFor(null)).toEqual(exit())
  })
})
