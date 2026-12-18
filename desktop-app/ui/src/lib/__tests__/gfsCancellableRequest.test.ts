import { describe, expect, it, vi } from 'vitest'
import { withGfsAbortSignal } from '../gfsCancellableRequest'

describe('withGfsAbortSignal', () => {
  it('rejects pre-aborted requests in the renderer realm without invoking the bridge', async () => {
    const controller = new AbortController()
    controller.abort()
    const invoke = vi.fn(async () => 'unexpected')

    const outcome = await withGfsAbortSignal(controller.signal, invoke).then(
      value => ({ status: 'resolved' as const, value }),
      error => ({ status: 'rejected' as const, error })
    )

    expect(outcome.status).toBe('rejected')
    if (outcome.status !== 'rejected') throw new Error('expected an abort rejection')
    expect(outcome.error).toBeInstanceOf(DOMException)
    expect(outcome.error).toMatchObject({ name: 'AbortError' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('does not invoke when cancellation wins during subscription and returns a renderer AbortError', async () => {
    const controller = new AbortController()
    const addEventListener = controller.signal.addEventListener.bind(controller.signal)
    vi.spyOn(controller.signal, 'addEventListener').mockImplementation(
      (type, listener, options) => {
        addEventListener(type, listener, options)
        controller.abort()
      }
    )
    const bridgeInvoke = vi.fn(
      async (subscribeAbort?: (onAbort: () => void) => (() => void) | null) => {
        const unsubscribe = subscribeAbort?.(() => undefined)
        if (!unsubscribe) throw new Error('GFS_ABORTED_BEFORE_INVOKE')
        return 'unexpected'
      }
    )

    const outcome = await withGfsAbortSignal(controller.signal, bridgeInvoke).then(
      value => ({ status: 'resolved' as const, value }),
      error => ({ status: 'rejected' as const, error })
    )

    expect(outcome.status).toBe('rejected')
    if (outcome.status !== 'rejected') throw new Error('expected an abort rejection')
    expect(outcome.error).toBeInstanceOf(DOMException)
    expect(outcome.error).toMatchObject({ name: 'AbortError' })
    expect(bridgeInvoke).toHaveBeenCalledTimes(1)
  })

  it('preserves a producer error that happens to use the registration marker text', async () => {
    const producerError = new Error('GFS_ABORTED_BEFORE_INVOKE')
    const invoke = vi.fn(async () => {
      throw producerError
    })

    await expect(withGfsAbortSignal(new AbortController().signal, invoke)).rejects.toBe(
      producerError
    )
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it('removes its listener when the bridge settles and suppresses later abort delivery', async () => {
    const controller = new AbortController()
    const notifyAbort = vi.fn()
    const unsubscribe = vi.fn()
    const invoke = vi.fn(async (subscribeAbort?: (onAbort: () => void) => (() => void) | null) => {
      const remove = subscribeAbort?.(notifyAbort)
      if (!remove) throw new Error('expected an active subscription')
      unsubscribe.mockImplementation(remove)
      unsubscribe()
      return 'completed'
    })

    await expect(withGfsAbortSignal(controller.signal, invoke)).resolves.toBe('completed')
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    controller.signal.dispatchEvent(new Event('abort'))
    expect(notifyAbort).not.toHaveBeenCalled()
  })
})
