import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { ShownNotifications } from '../shownNotifications.js'

const removeAll = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ Notification: { removeAll } }))

class FakeNotification extends EventEmitter {
  readonly close = vi.fn()
}
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const on = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value })

beforeEach(() => {
  removeAll.mockReset()
  on('darwin')
})
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  vi.restoreAllMocks()
})

function shown(count: number) {
  const notifications = new ShownNotifications()
  const all = Array.from({ length: count }, () => new FakeNotification())
  const goesOn = all.map(one => notifications.add(one as never))
  return { notifications, all, goesOn }
}

describe('ShownNotifications', () => {
  it('closes what is still there, and says that its session is over', () => {
    const { notifications, all, goesOn } = shown(4)
    const [there, closed, failed, inTheActionCenter] = all
    closed!.emit('close', { reason: 'userCanceled' })
    failed!.emit('failed')
    // On Windows, only the banner is gone.
    inTheActionCenter!.emit('close', { reason: 'timedOut' })
    expect(goesOn.map(ask => ask())).toEqual([true, true, true, true])

    notifications.closeAll()
    expect(all.map(({ close }) => close.mock.calls.length)).toEqual([1, 0, 0, 1])
    expect(there!.close).toHaveBeenCalledOnce()
    expect(goesOn.map(ask => ask())).toEqual([false, false, false, false])

    const next = notifications.add(new FakeNotification() as never)
    expect(next()).toBe(true)
  })

  it('closes the rest when one cannot be closed, and that one only once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { notifications, all } = shown(2)
    all[0]!.close.mockImplementation(() => {
      throw new Error('gone')
    })
    notifications.closeAll()
    notifications.closeAll()
    expect(all.map(({ close }) => close.mock.calls.length)).toEqual([1, 1])
    expect(warn).toHaveBeenCalledOnce()
  })

  it('takes away those of an earlier run, where the system can', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { notifications } = shown(0)
    notifications.closeAll()
    expect(removeAll).toHaveBeenCalledOnce()
    removeAll.mockImplementation(() => {
      throw new Error('not now')
    })
    expect(() => notifications.closeAll()).not.toThrow()

    removeAll.mockReset()
    on('win32')
    notifications.closeAll()
    expect(removeAll).not.toHaveBeenCalled()
  })
})
