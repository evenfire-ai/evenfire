'use client'

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { HostApprovalSection } from '@components/HostApprovalSection'
import { useToast } from '@components/Toast'
import { Button } from '@components/ui'
import { type HostResource, getHostDetailBundle } from '@lib/api'
import { approvalBlockOf, effectiveApproval } from '@lib/approvalEffective'
import {
  type ApprovalLoadToken,
  type ApprovalTabState,
  type WriteGroup,
  createApprovalTabState,
  generationOf,
  notifyHostChanged,
  subscribeHostChanged,
} from '@lib/hostApprovalDisplay'
import {
  type OffSwitchOutcome,
  type SettingsSaveOutcome,
  type ToolsSaveOutcome,
  isSettingManual,
  offSwitchFallback,
  setManualNow,
} from '@lib/hostApprovalSave'
import { emitRootToast } from '@lib/rootToast'
import { messageOf } from '@lib/unknownValue'
import { ModesCard } from './ModesCard'
import { OffSwitch } from './OffSwitch'
import { InheritingBanner, ManifestBanner, manifestSignal, switchManifestWarning } from './banners'
import {
  LOADING_LABEL,
  MODES_SAVED_TOAST,
  NOT_THIS_AGENT_MESSAGE,
  PER_TOOL_SECTION_ID,
  RETRY_LABEL,
  TOOLS_SAVED_TOAST,
  cardContinuationToast,
  continuationToast,
  loadErrorText,
  offSwitchContinuationToast,
  offSwitchFailedToast,
} from './constants'
import type {
  ApprovalsTabView,
  HostApprovalsTabProps,
  LoadErrorBannerProps,
  LoadResult,
  ModesCardOwnWrite,
  ModesCardSettleInfo,
} from './types'

/** A new view of `host`: a new display state, loading its first load. */
function viewOf(host: string): ApprovalsTabView {
  return {
    host,
    state: createApprovalTabState(host),
    snapshot: null,
    settingsSource: null,
    loadPending: true,
    loadError: null,
    switchResult: null,
    switchEvent: null,
    ownToolsWrite: null,
  }
}

/**
 * What the display state shows now, from one `view()` call: the composed Host
 * and the settings group's source, so the two never come from different
 * compositions.
 */
function shownOf(state: ApprovalTabState): Pick<ApprovalsTabView, 'snapshot' | 'settingsSource'> {
  const shown = state.view()
  return { snapshot: shown?.host ?? null, settingsSource: shown?.settingsSource ?? null }
}

/** The namespace of the Host the tab shows, for the switch's fallback; undefined before a load. */
function namespaceOf(host: HostResource | null): string | undefined {
  const namespace = host?.metadata?.namespace
  return typeof namespace === 'string' && namespace.length > 0 ? namespace : undefined
}

/**
 * The newest load's failure, with Retry. While a load runs, the banner stays
 * and Retry is disabled with `aria-disabled`, not `disabled`: a disabled
 * element can lose the focus, and the admin who pressed Retry keeps it.
 */
function LoadErrorBanner({ message, pending, onRetry }: LoadErrorBannerProps) {
  return (
    <div className="cu-banner cu-banner--error cu-host-approvals-tab__error" role="alert">
      <span>{loadErrorText(message)}</span>
      <Button
        aria-disabled={pending || undefined}
        size="sm"
        variant="ghost"
        onClick={pending ? undefined : onRetry}
      >
        {RETRY_LABEL}
      </Button>
    </div>
  )
}

/** The Modes and channels card's place while the tab loads an agent with nothing to show yet. */
function ModesCardSkeleton() {
  return (
    <div aria-label={LOADING_LABEL} className="cu-host-approvals-tab__skeleton" role="status">
      <div className="cu-skeleton cu-skeleton--text" />
      <div className="cu-skeleton cu-skeleton--text-sm" />
      <div className="cu-skeleton cu-skeleton--text" />
    </div>
  )
}

/**
 * The Approvals tab of one agent. It owns its
 * loads, its error and loading state and its mounted flag, and reads nothing
 * of the page's. It shows "Set to Manual now", the Modes and channels card and
 * the per-tool section.
 *
 * **Loads.** Each load reads `/detail` with its own signal, so it never joins an
 * older read that could predate a write, and takes a new epoch in the agent's
 * display state
 * (lib/hostApprovalDisplay). A load applies to the display state the tab shows
 * when it lands, only if it is that state's newest load and holds that agent's
 * Host. The newest load's settling, applied or failed, releases Save; its
 * failure shows in the tab's banner with Retry, and stays there while a newer
 * load runs, so Retry keeps the focus. A first load that fails shows
 * no section, as there is no stored base to edit from; once the tab has shown
 * an agent, the section stays mounted, so a save in flight keeps its section.
 *
 * **Saves.** The per-tool section reports every save that ends through
 * `onSettled`, with the callback of the render where Save was pressed. While
 * the tab is mounted, shows that agent and still shows the section that ran
 * the save, a saved answer seeds the tools group of the display state it shows
 * now, and the settings group too for a first save, which writes the policy;
 * it reaches the Modes and channels card as `ownToolsWrite`, in the render of
 * that seed, and a first save counts as this tab's block-creating write
 * (`ownBlockCreations`, which the card and the per-tool section both take:
 * a block-creating write of the card or the switch ends the per-tool edit's
 * inheriting state); the tab shows the success toast; the section shows
 * the answer's approval warnings, and every other outcome. Otherwise the save writes
 * nothing to the tab and reports through the root toast, naming the agent,
 * with those warnings' sentences. That includes
 * a save whose section the tab dropped meanwhile (a kept page whose next
 * agent's first load failed): a section shown again is a new one, which knows
 * nothing of the save. Every save that ends fires the Host-changed notice,
 * which loads again every Approvals tab of that agent, this one included.
 *
 * The Modes and channels card reports its saves the same way, through its
 * own `onSettled`. A saved answer seeds the settings group, a first save
 * counts as this tab's block-creating write (`ownBlockCreations`), and the
 * tab shows the success toast; the card shows its notice and every other
 * outcome. A save no card on screen shows (the tab is gone, shows another
 * agent, dropped the card, or the card's raise-guard stop can no longer ask
 * again) writes nothing to the tab and goes to the root toast, naming the
 * agent, with the notice's sentences.
 *
 * **Set to Manual now.** The switch shows in every state of the tab, the
 * first load's skeleton and a failed first load included, always in one
 * place. Only the press that starts a run for the agent reports it. While the
 * tab is mounted and shows that agent, its outcome
 * shows in the tab, and the switch's own read or write seeds the settings
 * group of the display state it shows now; a failure also goes to the root
 * toast. Otherwise the outcome goes to the root toast, naming the agent.
 * Every run that ends fires the Host-changed notice. A run that stored Manual
 * or found it also reaches the Modes and channels card of this tab as a
 * switch event (`switchEvent`, spec section 6.3 B1), which the card applies
 * to an open edit; a run that created the block counts as this tab's
 * block-creating write. A failed run reaches the card as neither.
 *
 * **Another agent.** A kept instance given another agent starts a new view in
 * the same render, so nothing of the previous agent shows; the section ends its
 * edit session when its agent changes, and a save of the previous agent that
 * settles later closes only the edit session it started in.
 */
export function HostApprovalsTab({ host, onRetry }: HostApprovalsTabProps) {
  const { showToast } = useToast()
  const [view, setView] = useState(() => viewOf(host))
  // Whether this instance has shown an agent's settings. From then on the
  // per-tool section stays mounted, so a save in flight keeps its section.
  const [shownOnce, setShownOnce] = useState(false)
  // Block-creating writes of this tab instance: the card's first saves, the
  // per-tool first saves and the switch runs that created the block. The card
  // and the per-tool section each count from the value they mount with, so
  // the count never resets.
  const [ownBlockCreations, setOwnBlockCreations] = useState(0)
  // The number of the last own write sent to the card (`ApprovalsTabView`'s
  // `switchEvent` and `ownToolsWrite`): one count for the instance and both
  // kinds, so the card applies them in the order they settled.
  const ownWritesRef = useRef(0)
  if (view.host !== host) setView(viewOf(host))

  // The tab drops the section while the agent it shows has nothing to show and
  // its newest load failed. Each time it shows the section again, the
  // section is a new instance, with a new generation.
  const failedWithNothingShown = view.snapshot === null && view.loadError !== null
  const showSection = shownOnce && !failedWithNothingShown
  const [section, setSection] = useState({ shown: false, generation: 0 })
  if (section.shown !== showSection) {
    setSection({
      shown: showSection,
      generation: showSection ? section.generation + 1 : section.generation,
    })
  }

  const mountedRef = useRef(false)
  const controllersRef = useRef(new Set<AbortController>())
  // What continuations check: the view the tab shows, and the generation of
  // the section it shows (null while none). Written when a render commits, so
  // a render React never commits does not move them.
  const viewRef = useRef(view)
  const shownSectionRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    viewRef.current = view
    shownSectionRef.current = section.shown ? section.generation : null
  }, [view, section])

  useEffect(() => {
    mountedRef.current = true
    const controllers = controllersRef.current
    return () => {
      mountedRef.current = false
      // Nothing will show these reads' answers once the tab is gone.
      for (const controller of controllers) controller.abort()
      controllers.clear()
    }
  }, [])

  // A Retry whose load applies removes the banner, and with it the
  // Retry that had the focus. The focus then moves to the tab's first
  // heading, the Modes and channels card's, unless the admin has put it
  // somewhere else since. `retriedRef` holds the display state whose Retry
  // started the newest load.
  const retriedRef = useRef<ApprovalTabState | null>(null)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  useEffect(() => {
    const retried = retriedRef.current
    if (retried === null || view.loadPending) return
    retriedRef.current = null
    if (retried !== view.state || view.snapshot === null || view.loadError !== null) return
    const focused = document.activeElement
    if (focused === null || focused === document.body || !focused.isConnected) {
      headingRef.current?.focus()
    }
  }, [view])

  const settleLoad = useCallback((token: ApprovalLoadToken, result: LoadResult): void => {
    // The tab is gone, and it aborted its reads when it went: nothing shows an
    // answer or a failure now.
    if (!mountedRef.current) return
    const current = viewRef.current
    const applied =
      result.kind === 'answered' && current.state.applyLoad(token, result.host as HostResource)
    // A load that is not the newest of the display state the tab shows (an
    // older one, or one of an agent the tab no longer shows) decides nothing.
    if (!current.state.isNewestLoad(token)) return
    if (applied) {
      const shownNow = shownOf(current.state)
      setView(shown =>
        shown.state === current.state
          ? { ...shown, ...shownNow, loadPending: false, loadError: null }
          : shown
      )
      setShownOnce(true)
      return
    }
    // The newest load failed, or answered with no Host of this agent: the
    // banner says so, and Save is released all the same, so the admin can
    // save again once the newest load has settled.
    const message = result.kind === 'failed' ? messageOf(result.error) : NOT_THIS_AGENT_MESSAGE
    setView(shown =>
      shown.state === current.state ? { ...shown, loadPending: false, loadError: message } : shown
    )
  }, [])

  const load = useCallback(
    (target: ApprovalsTabView): void => {
      const token = target.state.startLoad()
      const controller = new AbortController()
      controllersRef.current.add(controller)
      // The last failure stays shown until this load settles, so Retry keeps the focus.
      setView(shown =>
        shown.state !== target.state || shown.loadPending ? shown : { ...shown, loadPending: true }
      )
      void (async () => {
        let result: LoadResult
        try {
          // Its own signal, so the read never joins an older one.
          const detail = await getHostDetailBundle(target.host, { signal: controller.signal })
          result = { kind: 'answered', host: detail?.host }
        } catch (error) {
          // Not dropped: settleLoad shows the newest load's failure in the
          // tab's banner, and says there why it drops any other.
          result = { kind: 'failed', error }
        } finally {
          controllersRef.current.delete(controller)
        }
        settleLoad(token, result)
      })()
    },
    [settleLoad]
  )

  useEffect(() => {
    // The view this render committed: its agent and display state never
    // change, so one first load and one subscription serve it.
    const target = view
    load(target)
    // An approval write for this agent that settles, in this document or
    // another, loads the tab again.
    return subscribeHostChanged(target.host, () => load(target))
    // The other fields of `view` change with every load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.state, load])

  const settleSave = useCallback(
    (
      savedHost: string,
      savedSection: number,
      outcome: ToolsSaveOutcome,
      { firstSave, createdHere }: { firstSave: boolean; createdHere: boolean }
    ): void => {
      try {
        const current = viewRef.current
        // A save whose tab is gone, or now shows another agent, writes
        // nothing to the tab and reports through the root toast, naming the
        // agent. So does a save whose section the tab dropped meanwhile: no
        // section on screen can show its outcome. A stop after this tab's own
        // block creation for that agent says so, as the section decided
        // (`createdHere`, B1 Ruling 45).
        if (
          !mountedRef.current ||
          current.host !== savedHost ||
          shownSectionRef.current !== savedSection
        ) {
          const toast = continuationToast(savedHost, outcome, { createdHere })
          emitRootToast(toast.message, toast.options)
          return
        }
        if (outcome.kind === 'saved') {
          // The stored Host seeds the tools group of the display state the
          // tab shows now, which a kept instance may have made since the save
          // started, and for a first save, which writes the policy, the
          // settings group too (spec §6.9). A stored Host of another name
          // seeds nothing: the load the notice starts shows what is stored.
          const groups: WriteGroup[] = firstSave ? ['tools', 'settings'] : ['tools']
          if (current.state.applyWrite(groups, outcome.stored)) {
            const shownNow = shownOf(current.state)
            // The save reaches the card in the render of its seed, so the
            // card takes the stored Host first (spec §6.9, card state; D3g).
            // Only an answer of this agent carries generations of it. A first
            // save created the block.
            ownWritesRef.current += 1
            const ownToolsWrite: ModesCardOwnWrite = {
              seq: ownWritesRef.current,
              origin: 'tools',
              kind: 'saved',
              stored: outcome.stored,
              created: firstSave,
              readGeneration: outcome.readGeneration,
            }
            setView(shown =>
              shown.state === current.state ? { ...shown, ...shownNow, ownToolsWrite } : shown
            )
          }
          // A first save created the block: the card's own-creation text and
          // the per-tool section count it.
          if (firstSave) setOwnBlockCreations(count => count + 1)
          showToast(TOOLS_SAVED_TOAST, { tone: 'success' })
        }
        // The section that ran the save shows every other outcome itself, and
        // a saved answer's approval warnings.
      } catch (error) {
        // Showing the outcome threw, a bug (a root-toast listener that
        // throws, say). It is reported with
        // console.warn, since control-ui has no client logger (lib/api.ts and
        // lib/hostApprovalSave.ts report caught errors so). It is not
        // rethrown: the section calls this from its own settle step, which
        // goes on to show the outcome it shows itself, and a rethrow would
        // leave an unhandled rejection in its runSave.
        console.warn('Per-tool save: showing its outcome threw.', error)
      } finally {
        // Every save that ends fires the Host-changed notice, even when
        // showing its outcome threw. The notice loads this tab again too, in
        // this same call, so Save waits for that load.
        notifyHostChanged(savedHost)
      }
    },
    [showToast]
  )

  const settleCard = useCallback(
    (savedHost: string, outcome: SettingsSaveOutcome, info: ModesCardSettleInfo): void => {
      try {
        const current = viewRef.current
        // A save whose tab is gone, or now shows another agent, writes
        // nothing to the tab and reports through the root toast, naming the
        // agent. So does a save no card on screen shows (`info.shown`): its
        // card is gone, or its raise-guard stop can no longer ask again.
        if (!mountedRef.current || current.host !== savedHost || !info.shown) {
          const toast = cardContinuationToast(savedHost, outcome, info)
          emitRootToast(toast.message, toast.options)
          return
        }
        if (outcome.kind === 'saved') {
          // The stored Host seeds the settings group of the display state the
          // tab shows now; an older answer than its source seeds nothing
          // there (lib/hostApprovalDisplay), and the notice's load shows
          // what is stored. A first save created the block, which the card's
          // own-creation text and the per-tool section count.
          if (current.state.applyWrite(['settings'], outcome.stored)) {
            const shownNow = shownOf(current.state)
            setView(shown => (shown.state === current.state ? { ...shown, ...shownNow } : shown))
          }
          if (info.firstSave) setOwnBlockCreations(count => count + 1)
          showToast(MODES_SAVED_TOAST, { tone: 'success' })
        }
        // The card that ran the save shows every other outcome itself, and a
        // saved answer's notice.
      } catch (error) {
        // Showing the outcome threw, a bug (a root-toast listener that throws,
        // say). It is reported with console.warn, since control-ui has no
        // client logger, and not rethrown: the card calls this from its own
        // settle step, which goes on to show the outcome itself.
        console.warn('Modes and channels save: showing its outcome threw.', error)
      } finally {
        // Every card save that ends fires the Host-changed notice, which loads
        // this tab again too, so the next Save waits for that load.
        notifyHostChanged(savedHost)
      }
    },
    [showToast]
  )

  const settleSwitch = useCallback(
    (ranHost: string, outcome: OffSwitchOutcome): void => {
      try {
        const current = viewRef.current
        // An outcome shows in the tab that ran the switch while it is mounted
        // and shows that agent. Otherwise it goes to the root toast, naming
        // the agent, and writes nothing to the tab, which shows something else
        // now.
        if (!mountedRef.current || current.host !== ranHost) {
          const toast = offSwitchContinuationToast(ranHost, outcome, switchManifestWarning(outcome))
          emitRootToast(toast.message, toast.options)
          return
        }
        // The switch's own read or write seeds the settings group of the
        // display state the tab shows now, which a kept instance
        // may have made since the run started; a load that started before it
        // does not undo it. Before any load has applied, the state records it
        // and the snapshot stays null.
        const seeded =
          outcome.kind !== 'failed' && current.state.applyWrite(['settings'], outcome.stored)
        const shownNow = shownOf(current.state)
        // A run that stored Manual or found it reaches this tab's card as a
        // switch event, in the same render as its seed (spec section 6.3 B1,
        // D5); a failed one does not. A run that created the block is this
        // tab's block-creating write (section 6.9).
        let switchEvent: ModesCardOwnWrite | null = null
        if (outcome.kind !== 'failed') {
          ownWritesRef.current += 1
          switchEvent = {
            seq: ownWritesRef.current,
            origin: 'switch',
            kind: outcome.kind,
            stored: outcome.stored,
            created: outcome.kind === 'saved' && outcome.created,
            // A run that found Manual wrote nothing: its read is `stored`.
            readGeneration:
              outcome.kind === 'saved' ? outcome.readGeneration : generationOf(outcome.stored),
          }
          if (switchEvent.created) setOwnBlockCreations(count => count + 1)
        }
        setView(shown =>
          shown.state === current.state
            ? {
                ...shown,
                ...(seeded ? shownNow : {}),
                switchResult: outcome,
                ...(switchEvent === null ? {} : { switchEvent }),
              }
            : shown
        )
        // A failure always also goes to the root toast. In this tab, which
        // shows the failure, the toast names no agent.
        if (outcome.kind === 'failed') {
          const toast = offSwitchFailedToast(outcome)
          showToast(toast.message, toast.options)
        }
      } finally {
        // Every settled switch loads every Approvals tab of the agent again,
        // this one included, even when showing its outcome threw: an extra
        // load is harmless, and it never misses a write that may have landed.
        // The caller reports that throw.
        notifyHostChanged(ranHost)
      }
    },
    [showToast]
  )

  const setManual = useCallback((): void => {
    const target = viewRef.current
    // Only the press that starts a run reports it. A press
    // while a run goes on for this agent, from this tab or another, is
    // ignored: the protocol would hand back the running promise.
    if (isSettingManual(target.host)) return
    // The decision is the switch's own fresh read's. Page data gives only the
    // namespace, which the fallback uses when no read of the run answers.
    const namespace = namespaceOf(target.snapshot)
    setView(shown => (shown.state === target.state ? { ...shown, switchResult: null } : shown))
    void setManualNow(target.host, { namespace })
      .then(
        outcome => settleSwitch(target.host, outcome),
        (error: unknown) => {
          // The protocol turns every request's failure into an outcome, so a
          // run that throws is a bug. It is shown as a failure, with the
          // fallback, and reported with console.warn: control-ui has no client
          // logger (lib/api.ts and lib/hostApprovalSave.ts report caught
          // errors so).
          console.warn('Set to Manual now: the run threw; it is shown as a failure.', error)
          settleSwitch(target.host, {
            kind: 'failed',
            message: messageOf(error),
            fallback: offSwitchFallback(target.host, namespace),
            // The tab cannot tell how far the run got: a PUT of it may have
            // been sent before the throw, so it never says Manual was not saved.
            mayHaveSaved: true,
          })
        }
      )
      .catch((error: unknown) => {
        // Showing the outcome threw, a bug (a root-toast
        // listener that throws, say). settleSwitch fired the notice all the
        // same. The error is reported with console.warn, as a run's own throw
        // is, rather than becoming an unhandled rejection.
        console.warn('Set to Manual now: showing its outcome threw.', error)
      })
  }, [settleSwitch])

  // The section calls the `onSettled` of the render where Save was pressed,
  // so `host` and `generation` here are the save's agent and section.
  const { generation } = section
  function handleSettled(
    outcome: ToolsSaveOutcome,
    info: { firstSave: boolean; createdHere: boolean }
  ): void {
    settleSave(host, generation, outcome, info)
  }
  // The card calls the `onSettled` of the render where Save was pressed, so
  // `host` here is the save's agent.
  function handleCardSettled(outcome: SettingsSaveOutcome, info: ModesCardSettleInfo): void {
    settleCard(host, outcome, info)
  }

  const block = approvalBlockOf(view.snapshot)
  // One value for the inheriting banner and the per-tool section, so the two
  // never disagree. A write of this tab that created the block shows in the
  // composed Host until a load that started after it lands, the shown load
  // still lacking the block meanwhile (lib/hostApprovalDisplay).
  const inheriting = block === undefined
  const manifest =
    view.snapshot === null ? { managed: false as const } : manifestSignal(view.snapshot)
  return (
    <div className="cu-host-approvals-tab">
      {view.loadError !== null ? (
        <LoadErrorBanner
          message={view.loadError}
          pending={view.loadPending}
          onRetry={() => {
            retriedRef.current = view.state
            load(view)
            onRetry?.()
          }}
        />
      ) : null}
      {view.snapshot !== null ? (
        <>
          {inheriting ? <InheritingBanner /> : null}
          {manifest.managed ? <ManifestBanner values={manifest.values} /> : null}
        </>
      ) : null}
      {/* In every state of the tab, and always in this place, so a
          load that lands keeps its result and its focus. */}
      <OffSwitch host={view.host} result={view.switchResult} onSetManual={setManual} />
      {view.snapshot !== null && view.settingsSource !== null ? (
        // The card's own first saves, the per-tool first saves and the switch
        // runs that created the block count as this tab's block-creating
        // writes, which the card's own-creation text reads. A switch outcome
        // reaches the card's state as `switchEvent`, and a per-tool save that
        // saved as `ownToolsWrite`.
        <ModesCard
          headingRef={headingRef}
          host={view.host}
          loadPending={view.loadPending}
          ownBlockCreations={ownBlockCreations}
          ownToolsWrite={view.ownToolsWrite}
          source={view.settingsSource}
          stored={view.snapshot}
          switchEvent={view.switchEvent}
          onSettled={handleCardSettled}
        />
      ) : view.loadPending ? (
        <ModesCardSkeleton />
      ) : null}
      {showSection ? (
        <div id={PER_TOOL_SECTION_ID}>
          {/* The section ends an edit's inheriting state when a write of this
              tab creates the block (spec section 6.9). */}
          <HostApprovalSection
            ceiling={effectiveApproval(block).modeCeiling}
            host={host}
            inherited={inheriting}
            loadPending={view.loadPending}
            ownBlockCreations={ownBlockCreations}
            stored={view.snapshot}
            onSettled={handleSettled}
          />
        </div>
      ) : null}
    </div>
  )
}
