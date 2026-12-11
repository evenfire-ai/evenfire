// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useSessionInvalidationSubscription } from '../useSessionInvalidationSubscription'

it('delivers the existing invalidation generation to the editor owner before resetting link state', () => {
  let receive:
    | ((event: {
        sessionGeneration: number
        appDeepLinkMinimumId: number
        gfsDeepLinkMinimumId: number
      }) => void)
    | undefined
  const subscribe = vi.fn((fn: typeof receive) => {
    receive = fn
    return () => undefined
  })
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: { sandboxUi: { onSessionInvalidated: subscribe } },
  })
  const events: string[] = []
  const ref = <T,>(current: T) => ({ current })
  const invalidate = vi.fn((generation: number) => events.push(`editor:${generation}`))
  const reset = vi.fn(() => events.push('links'))
  const refs = {
    sessionInvalidationRef: ref(null),
    sandboxUiDeepLinkMinimumIdRef: ref(0),
    gfsDeepLinkMinimumIdRef: ref(0),
    gfsDeepLinkGenerationRef: ref(0),
    gfsDeepLinkAcceptingRef: ref(true),
    pendingGfsDeepLinksRef: ref([]),
    processingGfsDeepLinkIdRef: ref(null),
    activeGfsDeepLinkRef: ref(null),
  }
  const { unmount } = renderHook(() =>
    useSessionInvalidationSubscription({
      vm: { sessionGeneration: 3, invalidateEditorWorkspace: invalidate },
      refs,
      setSessionInvalidation: vi.fn(),
      setSessionInvalidationReadFailed: vi.fn(),
      setActiveGfsDeepLink: vi.fn(),
      resetSandboxUiDeepLinkSession: reset,
      setPendingGfsDeepLinkState: vi.fn(),
    } as never)
  )
  expect(receive).toBeDefined()
  act(() => receive!({ sessionGeneration: 4, appDeepLinkMinimumId: 1, gfsDeepLinkMinimumId: 1 }))
  expect(events).toEqual(['editor:4', 'links'])
  act(() => receive!({ sessionGeneration: 3, appDeepLinkMinimumId: 1, gfsDeepLinkMinimumId: 1 }))
  expect(events).toEqual(['editor:4', 'links'])
  unmount()
})

afterEach(() => {
  delete (window as unknown as { clerum?: unknown }).clerum
})
