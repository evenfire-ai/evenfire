// @vitest-environment jsdom
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { GFS_WATCH_DEBOUNCE_MS } from '@constants/gfsWatch'
import { ForwardingOwner, gfsWatchBridgeFor } from '@/gfs/__fixtures__/gfsWatchBridge'
import { type WatchHarnessLike, newWatchHarness } from '@/gfs/__fixtures__/mainWatchHarness'
import type { GfsWatchEvent } from '../../../../../src/types'
import { USER_A, key } from '../../../../../testSupport/gfsWatch/sessionTokens'
import { useGfsWatchSubscription } from '../useGfsWatchSubscription'

type Props = {
  keys: string[]
  userId: string | null
  sessionKey: string
  onEvent: (event: GfsWatchEvent) => void
  onApplicableSessionExpired?: () => void
}

function Subscriber(props: Props) {
  useGfsWatchSubscription(props)
  return null
}

const wait = (ms: number) =>
  act(async () => {
    await new Promise(resolve => setTimeout(resolve, ms))
  })

let h: WatchHarnessLike
let owner: ForwardingOwner
let watch: ReturnType<typeof gfsWatchBridgeFor>

beforeEach(async () => {
  h = await (await newWatchHarness()).start()
  owner = new ForwardingOwner(1)
  h.owners.set(1, owner)
  watch = gfsWatchBridgeFor(h.client, owner)
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: { gfsWatch: watch.bridge },
  })
})

afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  delete (window as { clerum?: unknown }).clerum
  await h.stop()
})

const K1 = key('file', 1)
const K2 = key('dir', 2)
const K3 = key('dir', 3)

describe('useGfsWatchSubscription', () => {
  it('registers the window on mount with an empty list, without waiting for the debounce', async () => {
    await h.login(USER_A)
    render(<Subscriber keys={[]} userId={USER_A} sessionKey="s1" onEvent={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(watch.requests).toEqual([{ keys: [], userId: USER_A }])
    expect(h.client.hasOwner(owner.id)).toBe(true)
  })

  it('sends only the settled list once the debounce elapses, and never the same list twice', async () => {
    await h.login(USER_A)
    const onEvent = vi.fn()
    const view = render(<Subscriber keys={[]} userId={USER_A} sessionKey="s1" onEvent={onEvent} />)
    await wait(0)
    view.rerender(<Subscriber keys={[K1]} userId={USER_A} sessionKey="s1" onEvent={onEvent} />)
    view.rerender(<Subscriber keys={[K1, K2]} userId={USER_A} sessionKey="s1" onEvent={onEvent} />)
    await wait(GFS_WATCH_DEBOUNCE_MS / 2)
    view.rerender(
      <Subscriber keys={[K1, K2, K3]} userId={USER_A} sessionKey="s1" onEvent={onEvent} />
    )
    await wait(GFS_WATCH_DEBOUNCE_MS / 2)
    expect(watch.requests).toHaveLength(1)
    await wait(GFS_WATCH_DEBOUNCE_MS)
    expect(watch.requests.slice(1)).toEqual([{ keys: [K1, K2, K3], userId: USER_A }])

    view.rerender(
      <Subscriber keys={[K1, K2, K3]} userId={USER_A} sessionKey="s1" onEvent={onEvent} />
    )
    await wait(GFS_WATCH_DEBOUNCE_MS * 2)
    expect(watch.requests).toHaveLength(2)
    await act(() => h.settle())
    expect(h.server.current()?.keys).toEqual(new Set([K1, K2, K3]))
  })

  it('a list main did not take is sent again when the state settles back on it', async () => {
    await h.login(USER_A)
    // The IPC invoke fails once (main's handler threw, or the frame was torn
    // down mid-call); every later call reaches the real client.
    const open = watch.bridge.open
    let failNext = true
    watch.bridge.open = async (onEvent, initial) => {
      const handle = await open(onEvent, initial)
      const setSubscriptions = handle.setSubscriptions
      handle.setSubscriptions = request => {
        if (!failNext) return setSubscriptions(request)
        failNext = false
        return Promise.reject(new Error('ipc invoke failed'))
      }
      return handle
    }
    const onEvent = vi.fn()
    const view = render(
      <Subscriber keys={[K1]} userId={USER_A} sessionKey="s1" onEvent={onEvent} />
    )
    await wait(0)
    view.rerender(<Subscriber keys={[K2]} userId={USER_A} sessionKey="s1" onEvent={onEvent} />)
    await wait(GFS_WATCH_DEBOUNCE_MS * 2)
    expect(failNext).toBe(false)

    // Away and back within one debounce: the settled list equals the rejected one.
    view.rerender(<Subscriber keys={[K3]} userId={USER_A} sessionKey="s1" onEvent={onEvent} />)
    view.rerender(<Subscriber keys={[K2]} userId={USER_A} sessionKey="s1" onEvent={onEvent} />)
    await wait(GFS_WATCH_DEBOUNCE_MS * 2)
    expect(watch.requests.slice(1)).toEqual([{ keys: [K2], userId: USER_A }])
    await act(() => h.settle())
    expect(h.server.current()?.keys).toEqual(new Set([K2]))
  })

  it('H-B91: after a session change with the same list, main gets the list again and the stream carries it', async () => {
    await h.login(USER_A)
    const onEvent = vi.fn()
    const view = render(
      <Subscriber keys={[K1, K2]} userId={USER_A} sessionKey="s1" onEvent={onEvent} />
    )
    await wait(GFS_WATCH_DEBOUNCE_MS * 2)
    await act(() => h.settle())
    expect(h.server.current()?.keys).toEqual(new Set([K1, K2]))

    // Logout and login of the same user: main empties every window's list.
    await act(async () => {
      await h.publish(null)
      await h.login(USER_A)
    })
    expect(h.client.inspect().owners.get(1)?.keys).toEqual([])

    view.rerender(<Subscriber keys={[K1, K2]} userId={USER_A} sessionKey="s2" onEvent={onEvent} />)
    await wait(GFS_WATCH_DEBOUNCE_MS / 2)
    expect(watch.requests).toHaveLength(1)
    await wait(GFS_WATCH_DEBOUNCE_MS)
    expect(watch.requests.slice(1)).toEqual([{ keys: [K1, K2], userId: USER_A }])
    await act(() => h.settle())
    expect(h.server.current()?.keys).toEqual(new Set([K1, K2]))
  })

  it('under StrictMode, the discarded first registration does not leave main without the list', async () => {
    await h.login(USER_A)
    render(
      <StrictMode>
        <Subscriber keys={[K1, K2]} userId={USER_A} sessionKey="s1" onEvent={vi.fn()} />
      </StrictMode>
    )
    await wait(GFS_WATCH_DEBOUNCE_MS * 2)
    await act(() => h.settle())
    expect(h.client.inspect().owners.get(1)?.keys).toEqual([K1, K2])
    expect(h.server.current()?.keys).toEqual(new Set([K1, K2]))
  })

  it('learns from the registration answer that the session already expired', async () => {
    await h.login(USER_A)
    await h.subscribe([K1])
    h.verdict = 'ended'
    h.server.frame({ type: 'stream.closing', reason: 'session_expired' })
    await h.settle()
    expect(h.client.inspect().session).toBeNull()

    const onEvent = vi.fn()
    const late = new ForwardingOwner(2)
    h.owners.set(2, late)
    const lateWatch = gfsWatchBridgeFor(h.client, late)
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: { gfsWatch: lateWatch.bridge },
    })
    render(<Subscriber keys={[]} userId={USER_A} sessionKey="s1" onEvent={onEvent} />)
    await wait(0)
    expect(onEvent).toHaveBeenCalledWith({ type: 'sessionExpired' })
  })

  it('stops listening and empties its list on unmount', async () => {
    await h.login(USER_A)
    const onEvent = vi.fn()
    const view = render(
      <Subscriber keys={[K1]} userId={USER_A} sessionKey="s1" onEvent={onEvent} />
    )
    await wait(0)
    view.unmount()
    await wait(0)
    expect(watch.closes).toBe(1)
    expect(h.client.inspect().owners.get(1)?.keys).toEqual([])
  })
})

it('continues a changed subscription when an expired open reply encounters a throwing editor observer', async () => {
  await h.login(USER_A)
  let resolveOpen!: (value: any) => void
  watch.bridge.open = vi.fn(
    () =>
      ({
        then: (resolve: (value: any) => void) => {
          resolveOpen = resolve
          return { catch: () => undefined }
        },
      }) as never
  )
  const legacy = vi.fn()
  const error = new Error('fixture editor notification failure')
  const reportError = vi.fn()
  vi.stubGlobal('reportError', reportError)
  const editor = vi.fn(() => {
    throw error
  })
  const view = render(
    <Subscriber
      keys={[K1]}
      userId={USER_A}
      sessionKey="a"
      onEvent={legacy}
      onApplicableSessionExpired={editor}
    />
  )
  view.rerender(
    <Subscriber
      keys={[K2]}
      userId={USER_A}
      sessionKey="a"
      onEvent={legacy}
      onApplicableSessionExpired={editor}
    />
  )
  const setSubscriptions = vi.fn(async () => ({ sessionExpired: false }))
  act(() => resolveOpen({ sessionExpired: true, setSubscriptions, close: vi.fn(async () => {}) }))
  expect(reportError).toHaveBeenCalledWith(error)
  vi.unstubAllGlobals()
  expect(legacy).toHaveBeenCalledWith({ type: 'sessionExpired' })
  await wait(GFS_WATCH_DEBOUNCE_MS * 2)
  expect(setSubscriptions).toHaveBeenCalledWith({ keys: [K2], userId: USER_A })
})

it('reports editor observer failures on pushed and accepted subscription expiry without resending', async () => {
  await h.login(USER_A)
  const error = new Error('fixture observer failure')
  const reportError = vi.fn()
  vi.stubGlobal('reportError', reportError)
  const editor = vi.fn(() => {
    throw error
  })
  const legacy = vi.fn()
  const view = render(
    <Subscriber
      keys={[K1]}
      userId={USER_A}
      sessionKey="s1"
      onEvent={legacy}
      onApplicableSessionExpired={editor}
    />
  )
  await wait(0)
  h.verdict = 'ended'
  h.server.frame({ type: 'stream.closing', reason: 'session_expired' })
  await act(() => h.settle())
  expect(editor).toHaveBeenCalledTimes(1)
  expect(reportError).toHaveBeenCalledWith(error)
  expect(legacy).toHaveBeenCalledWith({ type: 'sessionExpired' })
  view.rerender(
    <Subscriber
      keys={[K2]}
      userId={USER_A}
      sessionKey="s1"
      onEvent={legacy}
      onApplicableSessionExpired={editor}
    />
  )
  await wait(GFS_WATCH_DEBOUNCE_MS * 2)
  expect(watch.requests.slice(1)).toEqual([{ keys: [K2], userId: USER_A }])
  expect(editor).toHaveBeenCalledTimes(2)
  expect(legacy.mock.calls.filter(([event]) => event.type === 'sessionExpired')).toHaveLength(2)
  expect(reportError).toHaveBeenCalledTimes(2)
  view.rerender(
    <Subscriber
      keys={[K2]}
      userId={USER_A}
      sessionKey="s1"
      onEvent={legacy}
      onApplicableSessionExpired={editor}
    />
  )
  await wait(GFS_WATCH_DEBOUNCE_MS * 2)
  expect(watch.requests).toHaveLength(2)
})

it('does not deliver an obsolete expired open reply to the editor after unmount', async () => {
  await h.login(USER_A)
  await h.subscribe([K1])
  h.verdict = 'ended'
  h.server.frame({ type: 'stream.closing', reason: 'session_expired' })
  await h.settle()
  expect(h.client.inspect().session).toBeNull()
  const open = watch.bridge.open
  let release!: () => void
  watch.bridge.open = async (listener, initial) => {
    const handle = await open(listener, initial)
    expect(handle.sessionExpired).toBe(true)
    await new Promise<void>(resolve => {
      release = resolve
    })
    return handle
  }
  const editor = vi.fn()
  const legacy = vi.fn()
  const view = render(
    <Subscriber
      keys={[K1]}
      userId={USER_A}
      sessionKey="s1"
      onEvent={legacy}
      onApplicableSessionExpired={editor}
    />
  )
  await wait(0)
  expect(release).toBeTypeOf('function')
  view.unmount()
  await act(async () => release())
  expect(editor).not.toHaveBeenCalled()
  expect(legacy).not.toHaveBeenCalledWith({ type: 'sessionExpired' })
  expect(watch.closes).toBe(1)
})

it('does not deliver an obsolete subscription expiry reply after unmount', async () => {
  await h.login(USER_A)
  const open = watch.bridge.open
  let release!: () => void
  watch.bridge.open = async (listener, initial) => {
    const handle = await open(listener, initial)
    const send = handle.setSubscriptions
    handle.setSubscriptions = async request => {
      const result = await send(request)
      if (result.sessionExpired)
        await new Promise<void>(resolve => {
          release = resolve
        })
      return result
    }
    return handle
  }
  const editor = vi.fn()
  const legacy = vi.fn()
  const view = render(
    <Subscriber
      keys={[K1]}
      userId={USER_A}
      sessionKey="s1"
      onEvent={legacy}
      onApplicableSessionExpired={editor}
    />
  )
  await wait(0)
  h.verdict = 'ended'
  h.server.frame({ type: 'stream.closing', reason: 'session_expired' })
  await act(() => h.settle())
  expect(editor).toHaveBeenCalledTimes(1)
  editor.mockClear()
  legacy.mockClear()
  view.rerender(
    <Subscriber
      keys={[K2]}
      userId={USER_A}
      sessionKey="s1"
      onEvent={legacy}
      onApplicableSessionExpired={editor}
    />
  )
  await wait(GFS_WATCH_DEBOUNCE_MS * 2)
  expect(release).toBeTypeOf('function')
  view.unmount()
  await act(async () => release())
  expect(editor).not.toHaveBeenCalled()
  expect(legacy).not.toHaveBeenCalledWith({ type: 'sessionExpired' })
})
