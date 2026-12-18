// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import type { WakeHostResult } from '../../../../src/types'
import { ipcWakeAnswer } from '../domain/__tests__/__fixtures__/ipcErrors'
import { useMountedHostWakeStore } from '../useMountedHostWakeStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HOST = 'agent-x'

describe('useMountedHostWakeStore', () => {
  let unmount: (() => void) | null = null

  afterEach(() => {
    unmount?.()
    unmount = null
  })

  it('under StrictMode the replayed effect replaces the disposed store, so a wake answer still arms the banner', async () => {
    const wakeRequested = await ipcWakeAnswer('wake-requested')
    const deps = {
      wakeHost: vi.fn(async (): Promise<WakeHostResult> => wakeRequested),
      getHostStatus: vi.fn(async () => {
        throw new Error('not probed in this test')
      }),
      isHostAccessBlocked: () => false,
    }
    const seen: unknown[] = []
    const hook = renderHook(
      () => {
        const store = useMountedHostWakeStore(deps)
        if (!seen.includes(store)) seen.push(store)
        return store
      },
      { reactStrictMode: true }
    )
    unmount = hook.unmount
    await act(async () => {})

    await act(async () => {
      await hook.result.current.requestWake(HOST, { reason: 'intent' })
    })
    expect(deps.wakeHost).toHaveBeenCalledWith(HOST, { fresh: false })
    expect(hook.result.current.hostWakePhase(HOST)).toBe('waking')
    // StrictMode disposed the first store on its replayed unmount; the hook
    // handed out a fresh one.
    expect(seen).toHaveLength(2)
  })

  it('unmounting disposes the store: a late answer arms nothing', async () => {
    let answer!: (value: WakeHostResult) => void
    const deps = {
      wakeHost: vi.fn(
        () =>
          new Promise<WakeHostResult>(resolve => {
            answer = resolve
          })
      ),
      getHostStatus: vi.fn(async () => {
        throw new Error('not probed in this test')
      }),
      isHostAccessBlocked: () => false,
    }
    const hook = renderHook(() => useMountedHostWakeStore(deps))
    const store = hook.result.current
    const pending = store.requestWake(HOST, { reason: 'intent' })
    hook.unmount()
    answer(await ipcWakeAnswer('wake-requested'))
    await pending
    expect(store.hostWakePhase(HOST)).toBe('idle')
  })
})
