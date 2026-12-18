// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import {
  deferred,
  serverSessionMessages,
} from '@hooks/domain/__tests__/__fixtures__/catalogFixtures'
import type { MockClerum } from '@hooks/domain/__tests__/__fixtures__/mockClerum'
import type { SessionMessagesResult } from '../../../src/types'
import {
  A,
  X,
  Y,
  blankTabsCreatedSince,
  bootApp,
  installShellBridge,
  setUpShellEnvironment,
  settle,
  tearDownShellEnvironment,
} from './__fixtures__/appShellHarness'
import type { AppSnapshot } from './__fixtures__/appViewModelRecorder'

// Passthrough recorder over the REAL coordinator: every committed render's
// tabs / selectedAgent / activeChatId lands in `timeline`. No behavior change.
const recorder = vi.hoisted(() => ({
  timeline: [] as AppSnapshot[],
  step: 'boot',
}))

vi.mock('@hooks/useAppController', async importOriginal => {
  const mod = await importOriginal<typeof import('@hooks/useAppController')>()
  const { recordingUseAppController } = await import('./__fixtures__/appViewModelRecorder')
  return { ...mod, useAppController: recordingUseAppController(mod.useAppController, recorder) }
})

function mark(step: string) {
  recorder.step = step
}

type Order = 'catalog-immediate' | 'catalog-after-transcript' | 'catalog-before-transcript'

async function runScenario(order: Order, openTitle = 'Chat X', openId = X) {
  const bridge = installShellBridge()
  // Held catalog reads after the click (boot reads resolve immediately).
  const catalog = (bridge as unknown as MockClerum).catalogServer
  const releaseCatalog = () => catalog.pending().forEach(call => call.release())
  let holdTranscript = false
  const heldTranscript: Array<{ chatId: string; release: () => void }> = []
  bridge.rpc.loadSessionMessages = vi.fn((_hostRef: string, agent: string, chatId: string) => {
    const transcript = serverSessionMessages(agent, chatId)
    if (!holdTranscript) return transcript
    const d = deferred<SessionMessagesResult>()
    heldTranscript.push({ chatId, release: () => void transcript.then(d.resolve, d.reject) })
    return d.promise
  })

  await bootApp()

  // Open X of A explicitly through the sidebar "Latest sessions" row (real handler).
  mark('open-x')
  fireEvent.click(await screen.findByRole('button', { name: `Open ${openTitle}` }))
  await settle()
  await waitFor(() => {
    const s = recorder.timeline.at(-1)!
    expect([s.selectedAgent, s.activeChatId, s.navItem]).toEqual([A, openId, 'chat'])
  })
  const xTabId = recorder.timeline.at(-1)!.activeTabId
  const tabsBefore = recorder.timeline.at(-1)!.tabs

  // Past the feeds' 30 s head cooldown, so the click's facade sends a fresh,
  // controllable catalog request (the realistic case: the user clicks later).
  const realNow = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_000)

  if (order !== 'catalog-immediate') catalog.holdCalls(true)
  holdTranscript = order !== 'catalog-immediate'
  const clickIndex = recorder.timeline.length
  mark('click')
  fireEvent.click(screen.getByTestId('nav-chat'))
  mark('after-click')
  await settle(4)

  if (order === 'catalog-after-transcript') {
    mark('release-transcript')
    heldTranscript.splice(0).forEach(h => h.release())
    await settle(4)
    mark('release-catalog')
    releaseCatalog()
    await settle(4)
  } else if (order === 'catalog-before-transcript') {
    mark('release-catalog')
    releaseCatalog()
    await settle(4)
    mark('release-transcript')
    heldTranscript.splice(0).forEach(h => h.release())
    await settle(4)
  }
  catalog.holdCalls(false)
  holdTranscript = false
  mark('rest')
  releaseCatalog()
  heldTranscript.splice(0).forEach(h => h.release())
  await settle(8)

  const final = recorder.timeline.at(-1)!
  return { final, xTabId, tabsBefore, clickIndex }
}

describe('repro: sidebar Chats / "Show all" with a persisted chat tab active', () => {
  beforeEach(() => {
    setUpShellEnvironment(recorder)
  })

  afterEach(async () => {
    await tearDownShellEnvironment()
  })

  it('keeps an OLDER chat Y of the same agent focused, not the newer chat X (catalog-after-transcript)', async () => {
    const { final, xTabId, tabsBefore } = await runScenario('catalog-after-transcript', 'Chat Y', Y)
    expect({
      activeTabId: final.activeTabId,
      selectedAgent: final.selectedAgent,
      activeChatId: final.activeChatId,
      tabs: final.tabs,
    }).toEqual({
      activeTabId: xTabId,
      selectedAgent: A,
      activeChatId: Y,
      tabs: tabsBefore,
    })
  })

  it.each<Order>(['catalog-immediate', 'catalog-after-transcript', 'catalog-before-transcript'])(
    'keeps X focused and creates no blank tab (%s)',
    async order => {
      const { final, xTabId, tabsBefore, clickIndex } = await runScenario(order)
      expect({
        activeTabId: final.activeTabId,
        selectedAgent: final.selectedAgent,
        activeChatId: final.activeChatId,
        tabs: final.tabs,
        blankTabsCreatedAfterClick: blankTabsCreatedSince(recorder, clickIndex, tabsBefore),
      }).toEqual({
        activeTabId: xTabId,
        selectedAgent: A,
        activeChatId: X,
        tabs: tabsBefore,
        blankTabsCreatedAfterClick: [],
      })
    }
  )
})
