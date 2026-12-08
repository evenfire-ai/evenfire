// @vitest-environment jsdom
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { setImmediate as nodeSetImmediate } from 'node:timers'

/**
 * Guards DESKTOP_TEST_SCHEDULER_STALL_MS (testSupport/schedulerStall.ts).
 *
 * With the stall on, a wait for the DOM must return before the effect of the
 * render that changed it, every time: that is what makes a test that reads an
 * effect too early fail. An upgrade of React or Testing Library could change
 * that order, or rename the Scheduler task the stall looks for. The stall run
 * would then pass without checking anything; the first test fails it instead.
 */
const stallMs = Number(process.env.DESKTOP_TEST_SCHEDULER_STALL_MS || 0)

let effectRan = false

function Panel() {
  useEffect(() => {
    effectRan = true
  }, [])
  return <div role="dialog" aria-label="Panel" />
}

function Opener() {
  const [open, setOpen] = useState(false)
  const openAfterAwait = async () => {
    // Like a confirmation that opens once a request settles: the update lands
    // after the click, outside act().
    await Promise.resolve()
    setOpen(true)
  }
  return (
    <>
      <button type="button" onClick={() => void openAfterAwait()}>
        Open
      </button>
      {open && <Panel />}
    </>
  )
}

describe('the scheduler stall', () => {
  afterEach(() => {
    cleanup()
    effectRan = false
  })

  it.runIf(stallMs > 0)(
    'returns a wait for the DOM before the effect of that render runs',
    async () => {
      render(<Opener />)
      fireEvent.click(screen.getByRole('button', { name: 'Open' }))

      await screen.findByRole('dialog', { name: 'Panel' })
      expect(effectRan).toBe(false)

      await waitFor(() => expect(effectRan).toBe(true))
    }
  )

  // Runs in both modes, so with the stall on every test in this file passes and
  // none is skipped. The stall workflow pins this file and fails on a skip, which
  // is what catches a run where the stall was never switched on.
  it('wraps setImmediate only when the stall is on', () => {
    expect(globalThis.setImmediate === nodeSetImmediate).toBe(!(stallMs > 0))
  })
})
