// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import type { SessionsListResult } from '../../../src/types'
import {
  A,
  X,
  Y,
  bootApp,
  deferred,
  formatTimeline,
  installShellBridge,
  sessionsFor,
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

function printTimeline(label: string) {
  console.log(formatTimeline(recorder, label))
}

type Order = 'catalog-immediate' | 'catalog-after-transcript' | 'catalog-before-transcript'

async function runScenario(order: Order, openTitle = 'Chat X', openId = X) {
  const bridge = installShellBridge()
  // Held catalog reads after the click (boot reads resolve immediately).
  let holdCatalog = false
  const heldCatalog: Array<{ agentRef: string; release: () => void }> = []
  bridge.rpc.listSessions = vi.fn((agentRef: string) => {
    const page = sessionsFor(agentRef)
    if (!holdCatalog) return Promise.resolve(page)
    const d = deferred<SessionsListResult>()
    heldCatalog.push({ agentRef, release: () => d.resolve(page) })
    return d.promise
  })
  let holdTranscript = false
  const heldTranscript: Array<{ chatId: string; release: () => void }> = []
  bridge.rpc.loadSessionMessages = vi.fn((_hostRef: string, agent: string, chatId: string) => {
    const value = { agent, chatId, state: 'idle', turns: [] }
    if (!holdTranscript) return Promise.resolve(value)
    const d = deferred<typeof value>()
    heldTranscript.push({ chatId, release: () => d.resolve(value) })
    return d.promise
  })

  await bootApp()

  // Open X of A explicitly through the sidebar "Latest sessions" row (real handler).
  mark('open-x')
  fireEvent.click(await screen.findByRole('button', { name: `Open ${openTitle}` }))
  await settle()
  const before = recorder.timeline.at(-1)!
  if (!(before.selectedAgent === A && before.activeChatId === X && before.navItem === 'chat')) {
    printTimeline(`${order} — did not land on A/X`)
  }
  await waitFor(() => {
    const s = recorder.timeline.at(-1)!
    expect([s.selectedAgent, s.activeChatId, s.navItem]).toEqual([A, openId, 'chat'])
  })
  const xTabId = recorder.timeline.at(-1)!.activeTabId
  const tabsBefore = recorder.timeline.at(-1)!.tabs

  // Expire the 5s session-catalog cache so the click's catalog read is a fresh,
  // controllable request (the realistic case: the user clicks later).
  const realNow = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_000)

  if (order !== 'catalog-immediate') holdCatalog = true
  holdTranscript = order !== 'catalog-immediate'
  mark('click')
  fireEvent.click(screen.getByTestId('nav-chat'))
  mark('after-click')
  await settle(4)

  if (order === 'catalog-after-transcript') {
    mark('release-transcript')
    heldTranscript.splice(0).forEach(h => h.release())
    await settle(4)
    mark('release-catalog')
    heldCatalog.splice(0).forEach(h => h.release())
    await settle(4)
  } else if (order === 'catalog-before-transcript') {
    mark('release-catalog')
    heldCatalog.splice(0).forEach(h => h.release())
    await settle(4)
    mark('release-transcript')
    heldTranscript.splice(0).forEach(h => h.release())
    await settle(4)
  }
  holdCatalog = false
  holdTranscript = false
  mark('rest')
  heldCatalog.splice(0).forEach(h => h.release())
  heldTranscript.splice(0).forEach(h => h.release())
  await settle(8)

  const final = recorder.timeline.at(-1)!
  return { final, xTabId, tabsBefore }
}

describe('repro: sidebar Chats / "Show all" with a persisted chat tab active', () => {
  beforeEach(() => {
    setUpShellEnvironment(recorder)
  })

  afterEach(async () => {
    await tearDownShellEnvironment()
  })

  it('keeps an OLDER chat Y focused (focus-back target is the local latest, not the prior chat)', async () => {
    const { final, xTabId, tabsBefore } = await runScenario('catalog-after-transcript', 'Chat Y', Y)
    expect({
      activeTabId: final.activeTabId,
      activeChatId: final.activeChatId,
      tabs: final.tabs,
    }).toEqual({
      activeTabId: xTabId,
      activeChatId: Y,
      tabs: tabsBefore,
    })
  })

  it.each<Order>(['catalog-immediate', 'catalog-after-transcript', 'catalog-before-transcript'])(
    'keeps X focused and creates no blank tab (%s)',
    async order => {
      const { final, xTabId, tabsBefore } = await runScenario(order)
      const everBlankAfterClick = recorder.timeline.some(
        s => s.step !== 'boot' && /BLANK/.test(s.tabs) && !/BLANK/.test(tabsBefore)
      )
      expect({
        activeTabId: final.activeTabId,
        selectedAgent: final.selectedAgent,
        activeChatId: final.activeChatId,
        tabs: final.tabs,
        blankTabCreatedAfterClick: everBlankAfterClick,
      }).toEqual({
        activeTabId: xTabId,
        selectedAgent: A,
        activeChatId: X,
        tabs: tabsBefore,
        blankTabCreatedAfterClick: false,
      })
    }
  )
})
