import { useEffect } from 'react'
import type { useAppController as UseAppController } from '@hooks/useAppController'

/**
 * Passthrough recorder over the REAL `useAppController`: every committed render's
 * tabs / selectedAgent / activeChatId / navItem lands in `recorder.timeline`, with
 * consecutive duplicates collapsed. It changes no behavior.
 *
 * Kept apart from `appShellHarness` on purpose: a test wires it from inside its
 * `vi.mock('@hooks/useAppController')` factory, and importing the harness there
 * would pull `App` (and through it the module being mocked) into the factory.
 */
export type AppSnapshot = {
  step: string
  activeTabId: string | null
  tabs: string
  selectedAgent: string | null
  activeChatId: string | null
  navItem: string
}

export type AppRecorder = {
  timeline: AppSnapshot[]
  step: string
  /**
   * The view model of the last committed render, so a test can call a coordinator
   * handler (`handleNavSelect`, `handleOpenAgentWorkspace`) with the same closures
   * the UI holds at that moment. Read-only use: it changes no behavior.
   */
  vm?: ReturnType<typeof UseAppController> | null
}

export function recordingUseAppController(
  useAppController: typeof UseAppController,
  recorder: AppRecorder
): typeof UseAppController {
  return () => {
    const vm = useAppController()
    const tabs = vm.workspaceTabs.tabs
      .map(tab =>
        tab.kind === 'chat'
          ? `${tab.id}:chat(${tab.chat?.agentRef ?? '-'}/${tab.chat?.chatId ?? 'BLANK'})`
          : `${tab.id}:${tab.kind}`
      )
      .join(' ')
    const snapshot: AppSnapshot = {
      step: recorder.step,
      activeTabId: vm.workspaceTabs.activeTabId,
      tabs,
      selectedAgent: vm.selectedAgent,
      activeChatId: vm.activeChatId,
      navItem: vm.navItem,
    }
    const key = JSON.stringify({ ...snapshot, step: undefined })
    useEffect(() => {
      recorder.vm = vm
      const last = recorder.timeline.at(-1)
      if (last && JSON.stringify({ ...last, step: undefined }) === key) return
      recorder.timeline.push(snapshot)
    })
    return vm
  }
}
