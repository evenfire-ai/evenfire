import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useRef,
} from 'react'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import type { ChatMetadata } from '../../../../src/types'

export interface SidebarChatEntry extends ChatMetadata {
  remote?: boolean
}

/** Cross-agent sidebar entry: a chat plus its owning agent. */
export interface LatestSidebarChatEntry extends SidebarChatEntry {
  agentRef: string
}

export type LatestProjectionReceipt = {
  acknowledgmentId: number
  key: string
  agentRef: string
  chatId: string
  ownerScope: string
  ownerGeneration: number
  hostEpoch: number
  issueOrder: number
  unreadTerminal: true
  projectionPosition: number
}

export type LatestChatState = {
  rows: LatestSidebarChatEntry[]
  committedPosition: number
  /** Accepted successor samples that can still supersede an open acknowledgment. */
  successorSamplesByAcknowledgment: ReadonlyMap<number, number>
  /** Same-cell pre-projection provenance, populated by the approved R32 correction. */
  pendingProjectionReceipts: readonly LatestProjectionReceipt[]
}

export type LatestAcknowledgment = {
  id: number
  key: string
  agentRef: string
  chatId: string
  ownerScope: string
  ownerGeneration: number
  hostEpoch: number
  issueOrder: number
  pendingClearCount: number
  registrationClosed: boolean
  pendingProjectionPosition?: number
  firstClearFulfilledOrder?: number
  firstClearObserved: boolean
}

export type LatestBatchAcknowledgment = {
  id: number
  key: string
  issueOrder: number
  markOrderAtStart?: number
  clearFulfilledOrder?: number
}

export type LatestPublicationWindow = {
  id: number
  ownerScope: string
  ownerGeneration: number
  startOrder: number
  hostEpochByAgent: Map<string, number>
  active: boolean
  asyncSettled: boolean
  lastPosition: number
  localMembershipKnown: boolean
  localRows: Set<string>
  sampledUnreadByKey: Map<string, boolean | undefined>
  markOrderByKey: Map<string, number>
  acknowledgments: Map<number, LatestBatchAcknowledgment>
}

export type ObserveUnreadClear = (operation: Promise<void>) => void

export type LatestRowWriteKind =
  | 'local-index'
  | 'catalog'
  | 'upsert'
  | 'agent-removal'
  | 'row-removal'
  | 'tombstone-filter'
  | 'title'
  | 'activity'
  | 'reset'
  | 'acknowledgment'
  | 'terminal-mark'

type Options = {
  setLatestChatState: Dispatch<SetStateAction<LatestChatState>>
  latestChatStateRef: MutableRefObject<LatestChatState>
  currentAuthorityScopeRef: MutableRefObject<string>
  authorityScopeGenerationRef: MutableRefObject<number>
  deletedChatIdsByAgentRef: MutableRefObject<Map<string, Set<string>>>
  getHostAuthorityEpoch: (agentRef: string) => number
  isHostAccessBlocked: (agentRef: string) => boolean
}

export function useLatestAcknowledgmentCoordinator({
  setLatestChatState,
  latestChatStateRef,
  currentAuthorityScopeRef,
  authorityScopeGenerationRef,
  deletedChatIdsByAgentRef,
  getHostAuthorityEpoch,
  isHostAccessBlocked,
}: Options) {
  const reduceRowWrite = useCallback(
    (
      previous: LatestChatState,
      kind: LatestRowWriteKind,
      update: (rows: LatestSidebarChatEntry[]) => LatestSidebarChatEntry[]
    ): LatestChatState => {
      // The immutable provenance tag is captured with the queued functional
      // updater. Later receipt handling can distinguish replacing writers from
      // title/activity-only writes without editing producer call sites.
      switch (kind) {
        case 'local-index':
        case 'catalog':
        case 'upsert':
        case 'agent-removal':
        case 'row-removal':
        case 'tombstone-filter':
        case 'title':
        case 'activity':
        case 'reset':
        case 'acknowledgment':
        case 'terminal-mark': {
          const rows = update(previous.rows)
          const pendingProjectionReceipts = previous.pendingProjectionReceipts.filter(receipt => {
            if (kind === 'reset') return false
            const oldRow = previous.rows.find(
              row => row.agentRef === receipt.agentRef && row.id === receipt.chatId
            )
            const newRow = rows.find(
              row => row.agentRef === receipt.agentRef && row.id === receipt.chatId
            )
            if (!newRow) return false
            if (kind === 'upsert' && oldRow !== newRow) return false
            return true
          })
          return rows === previous.rows &&
            pendingProjectionReceipts.length === previous.pendingProjectionReceipts.length
            ? previous
            : { ...previous, rows, pendingProjectionReceipts }
        }
        default: {
          const exhaustive: never = kind
          return exhaustive
        }
      }
    },
    []
  )

  const setRows = useCallback(
    (
      kind: LatestRowWriteKind,
      update:
        | LatestSidebarChatEntry[]
        | ((previous: LatestSidebarChatEntry[]) => LatestSidebarChatEntry[])
    ) => {
      setLatestChatState(previous => {
        const rows = typeof update === 'function' ? update(previous.rows) : update
        return reduceRowWrite(previous, kind, () => rows)
      })
    },
    [reduceRowWrite]
  )

  const latestPublicationPositionRef = useRef(0)
  const latestEventOrderRef = useRef(0)
  const latestWindowIdRef = useRef(0)
  const latestAcknowledgmentIdRef = useRef(0)
  const latestWindowsRef = useRef(new Map<number, LatestPublicationWindow>())
  const latestAcknowledgmentsByKeyRef = useRef(new Map<string, LatestAcknowledgment[]>())
  const latestMarkOrderByKeyRef = useRef(new Map<string, number>())

  const latestWindowIsCurrent = useCallback(
    (window: LatestPublicationWindow) =>
      window.active &&
      authorityScopeGenerationRef.current === window.ownerGeneration &&
      currentAuthorityScopeRef.current === window.ownerScope,
    []
  )

  const latestWindowAgentIsCurrent = useCallback(
    (window: LatestPublicationWindow, agentRef: string, chatId?: string) =>
      latestWindowIsCurrent(window) &&
      getHostAuthorityEpoch(agentRef) === window.hostEpochByAgent.get(agentRef) &&
      !isHostAccessBlocked(agentRef) &&
      (chatId === undefined || !deletedChatIdsByAgentRef.current.get(agentRef)?.has(chatId)),
    [getHostAuthorityEpoch, isHostAccessBlocked, latestWindowIsCurrent]
  )

  const reserveLatestPublicationPosition = useCallback((window: LatestPublicationWindow) => {
    const position = ++latestPublicationPositionRef.current
    window.lastPosition = position
    return position
  }, [])

  const reduceLatestPublication = useCallback(
    (
      previous: LatestChatState,
      writerKind: LatestRowWriteKind,
      window: LatestPublicationWindow,
      position: number,
      update: (previous: LatestSidebarChatEntry[]) => LatestSidebarChatEntry[],
      guardedAgent?: { agentRef: string; chatId?: string },
      successorAcknowledgmentIds: readonly number[] = []
    ): LatestChatState => {
      if (!latestWindowIsCurrent(window)) return previous
      if (
        guardedAgent !== undefined &&
        !latestWindowAgentIsCurrent(window, guardedAgent.agentRef, guardedAgent.chatId)
      ) {
        return { ...previous, committedPosition: position }
      }
      let successorSamplesByAcknowledgment = previous.successorSamplesByAcknowledgment
      if (successorAcknowledgmentIds.length) {
        const next = new Map(successorSamplesByAcknowledgment)
        for (const acknowledgmentId of successorAcknowledgmentIds) {
          next.set(acknowledgmentId, position)
        }
        successorSamplesByAcknowledgment = next
      }
      const reduced = reduceRowWrite(previous, writerKind, update)
      const pendingProjectionReceipts = reduced.pendingProjectionReceipts.filter(
        receipt =>
          writerKind !== 'local-index' ||
          !window.localRows.has(makeTaskKey(receipt.agentRef, receipt.chatId))
      )
      return {
        ...reduced,
        committedPosition: position,
        successorSamplesByAcknowledgment,
        pendingProjectionReceipts,
      }
    },
    [latestWindowAgentIsCurrent, latestWindowIsCurrent, reduceRowWrite]
  )

  const enqueueLatestPublication = useCallback(
    (
      writerKind: LatestRowWriteKind,
      window: LatestPublicationWindow,
      position: number,
      update: (previous: LatestSidebarChatEntry[]) => LatestSidebarChatEntry[],
      guardedAgent?: { agentRef: string; chatId?: string },
      successorAcknowledgmentIds: readonly number[] = []
    ) => {
      setLatestChatState(previous =>
        reduceLatestPublication(
          previous,
          writerKind,
          window,
          position,
          update,
          guardedAgent,
          successorAcknowledgmentIds
        )
      )
    },
    [reduceLatestPublication]
  )

  const cleanupLatestAcknowledgment = useCallback((acknowledgment: LatestAcknowledgment) => {
    const acknowledgments = latestAcknowledgmentsByKeyRef.current.get(acknowledgment.key)
    if (!acknowledgments) return
    const activeWindows = [...latestWindowsRef.current.values()].filter(window => window.active)
    const remaining = acknowledgments.filter(item => {
      if (!item.registrationClosed || item.pendingClearCount > 0) return true
      if (
        item.pendingProjectionPosition !== undefined &&
        item.pendingProjectionPosition > latestChatStateRef.current.committedPosition
      ) {
        return true
      }
      if (activeWindows.some(window => window.acknowledgments.has(item.id))) return true
      return (
        item.firstClearObserved &&
        acknowledgments.some(
          earlier =>
            earlier.issueOrder < item.issueOrder &&
            (!earlier.registrationClosed || earlier.pendingClearCount > 0)
        )
      )
    })
    if (remaining.length === acknowledgments.length) return
    if (remaining.length) {
      latestAcknowledgmentsByKeyRef.current.set(acknowledgment.key, remaining)
    } else {
      latestAcknowledgmentsByKeyRef.current.delete(acknowledgment.key)
      latestMarkOrderByKeyRef.current.delete(acknowledgment.key)
    }
    setLatestChatState(previous => {
      const retainedIds = new Set(remaining.map(item => item.id))
      const pendingProjectionReceipts = previous.pendingProjectionReceipts.filter(
        receipt =>
          retainedIds.has(receipt.acknowledgmentId) ||
          receipt.projectionPosition <= previous.committedPosition
      )
      const successorSamplesChanged = ![...previous.successorSamplesByAcknowledgment.keys()].some(
        id => acknowledgments.some(item => item.id === id) && !retainedIds.has(id)
      )
      const receiptsChanged =
        pendingProjectionReceipts.length !== previous.pendingProjectionReceipts.length
      if (!successorSamplesChanged && !receiptsChanged) {
        return previous
      }
      const successorSamplesByAcknowledgment = new Map(previous.successorSamplesByAcknowledgment)
      for (const item of acknowledgments) {
        if (!retainedIds.has(item.id)) successorSamplesByAcknowledgment.delete(item.id)
      }
      return { ...previous, successorSamplesByAcknowledgment, pendingProjectionReceipts }
    })
  }, [])

  const latestAcknowledgmentOwnerIsCurrent = useCallback(
    (acknowledgment: LatestAcknowledgment) =>
      currentAuthorityScopeRef.current === acknowledgment.ownerScope &&
      authorityScopeGenerationRef.current === acknowledgment.ownerGeneration &&
      getHostAuthorityEpoch(acknowledgment.agentRef) === acknowledgment.hostEpoch &&
      !isHostAccessBlocked(acknowledgment.agentRef) &&
      !deletedChatIdsByAgentRef.current.get(acknowledgment.agentRef)?.has(acknowledgment.chatId),
    [getHostAuthorityEpoch, isHostAccessBlocked]
  )

  const applyLatestAcknowledgment = useCallback(
    (acknowledgment: LatestAcknowledgment) => {
      const hasNewerSuccessfulAcknowledgment = (
        latestAcknowledgmentsByKeyRef.current.get(acknowledgment.key) ?? []
      ).some(
        candidate =>
          candidate.id !== acknowledgment.id &&
          candidate.issueOrder > acknowledgment.issueOrder &&
          candidate.firstClearObserved
      )
      const ownerIsCurrent = latestAcknowledgmentOwnerIsCurrent(acknowledgment)
      const markOrderAtApply = latestMarkOrderByKeyRef.current.get(acknowledgment.key) ?? 0
      const position = ++latestPublicationPositionRef.current
      if (
        ownerIsCurrent &&
        !hasNewerSuccessfulAcknowledgment &&
        markOrderAtApply <= acknowledgment.issueOrder
      ) {
        acknowledgment.pendingProjectionPosition = position
      }
      setLatestChatState(previous => {
        const successorSamplePosition = previous.successorSamplesByAcknowledgment.get(
          acknowledgment.id
        )
        const newerSampleAlreadyPublished =
          successorSamplePosition !== undefined &&
          previous.committedPosition >= successorSamplePosition
        const nextSuccessorSamples = new Map(previous.successorSamplesByAcknowledgment)
        nextSuccessorSamples.delete(acknowledgment.id)
        const targetRow = previous.rows.find(
          row => row.agentRef === acknowledgment.agentRef && row.id === acknowledgment.chatId
        )
        const committedReceipt = previous.pendingProjectionReceipts
          .filter(
            receipt =>
              receipt.key === acknowledgment.key &&
              receipt.projectionPosition <= previous.committedPosition &&
              receipt.ownerScope === acknowledgment.ownerScope &&
              receipt.ownerGeneration === acknowledgment.ownerGeneration &&
              receipt.hostEpoch === acknowledgment.hostEpoch
          )
          .sort((left, right) => right.projectionPosition - left.projectionPosition)[0]
        const canRefreshCommittedReceipt =
          targetRow?.unreadTerminal === false && committedReceipt?.unreadTerminal === true
        const shouldProject =
          ownerIsCurrent &&
          latestAcknowledgmentOwnerIsCurrent(acknowledgment) &&
          !hasNewerSuccessfulAcknowledgment &&
          markOrderAtApply <= acknowledgment.issueOrder &&
          !newerSampleAlreadyPublished &&
          (targetRow?.unreadTerminal === true || canRefreshCommittedReceipt)
        const nextCell = shouldProject
          ? reduceRowWrite(previous, 'acknowledgment', rows => {
              let changed = false
              const projected = rows.map(row => {
                if (
                  row.agentRef !== acknowledgment.agentRef ||
                  row.id !== acknowledgment.chatId ||
                  row.unreadTerminal !== true
                ) {
                  return row
                }
                changed = true
                return { ...row, unreadTerminal: false }
              })
              return changed ? projected : rows
            })
          : previous
        const pendingProjectionReceipts = shouldProject
          ? [
              ...previous.pendingProjectionReceipts.filter(
                receipt =>
                  receipt.key !== acknowledgment.key ||
                  receipt.projectionPosition > previous.committedPosition
              ),
              {
                acknowledgmentId: acknowledgment.id,
                key: acknowledgment.key,
                agentRef: acknowledgment.agentRef,
                chatId: acknowledgment.chatId,
                ownerScope: acknowledgment.ownerScope,
                ownerGeneration: acknowledgment.ownerGeneration,
                hostEpoch: acknowledgment.hostEpoch,
                issueOrder: acknowledgment.issueOrder,
                unreadTerminal: true as const,
                projectionPosition: position,
              },
            ]
          : previous.pendingProjectionReceipts
        return {
          ...nextCell,
          committedPosition: position,
          successorSamplesByAcknowledgment: nextSuccessorSamples,
          pendingProjectionReceipts,
        }
      })
    },
    [latestAcknowledgmentOwnerIsCurrent]
  )

  const attachLatestAcknowledgment = useCallback(
    (window: LatestPublicationWindow, acknowledgment: LatestAcknowledgment) => {
      if (
        !window.active ||
        window.acknowledgments.has(acknowledgment.id) ||
        window.ownerScope !== acknowledgment.ownerScope ||
        window.ownerGeneration !== acknowledgment.ownerGeneration ||
        window.hostEpochByAgent.get(acknowledgment.agentRef) !== acknowledgment.hostEpoch ||
        (acknowledgment.firstClearFulfilledOrder !== undefined &&
          window.startOrder >= acknowledgment.firstClearFulfilledOrder)
      ) {
        return
      }
      const markOrderAtStart =
        window.startOrder > acknowledgment.issueOrder
          ? latestMarkOrderByKeyRef.current.get(acknowledgment.key)
          : undefined
      window.acknowledgments.set(acknowledgment.id, {
        id: acknowledgment.id,
        key: acknowledgment.key,
        issueOrder: acknowledgment.issueOrder,
        markOrderAtStart,
        clearFulfilledOrder: acknowledgment.firstClearFulfilledOrder,
      })
    },
    []
  )

  const startLatestPublicationWindow = useCallback(
    (input: {
      ownerScope: string
      ownerGeneration: number
      hostEpochByAgent: Map<string, number>
      committedPosition: number
    }) => {
      const window: LatestPublicationWindow = {
        id: ++latestWindowIdRef.current,
        ownerScope: input.ownerScope,
        ownerGeneration: input.ownerGeneration,
        startOrder: ++latestEventOrderRef.current,
        hostEpochByAgent: input.hostEpochByAgent,
        active: true,
        asyncSettled: false,
        lastPosition: input.committedPosition,
        localMembershipKnown: false,
        localRows: new Set(),
        sampledUnreadByKey: new Map(),
        markOrderByKey: new Map(),
        acknowledgments: new Map(),
      }
      latestWindowsRef.current.set(window.id, window)
      for (const acknowledgments of latestAcknowledgmentsByKeyRef.current.values()) {
        for (const acknowledgment of acknowledgments) {
          attachLatestAcknowledgment(window, acknowledgment)
        }
      }
      return window
    },
    [attachLatestAcknowledgment]
  )

  const acceptLatestLocalSample = useCallback(
    (window: LatestPublicationWindow, localRows: LatestSidebarChatEntry[]) => {
      window.localMembershipKnown = true
      window.localRows = new Set(localRows.map(row => makeTaskKey(row.agentRef, row.id)))
      window.sampledUnreadByKey = new Map(
        localRows.map(row => [makeTaskKey(row.agentRef, row.id), row.unreadTerminal])
      )
      const successorAcknowledgmentIds = [...window.acknowledgments.values()]
        .filter(
          acknowledgment =>
            window.localRows.has(acknowledgment.key) &&
            acknowledgment.markOrderAtStart !== undefined &&
            acknowledgment.markOrderAtStart > acknowledgment.issueOrder &&
            acknowledgment.clearFulfilledOrder === undefined
        )
        .map(acknowledgment => acknowledgment.id)
      const adjustedLocalRows = localRows.map(row => {
        const key = makeTaskKey(row.agentRef, row.id)
        const acknowledgments = [...window.acknowledgments.values()].filter(
          acknowledgment =>
            acknowledgment.key === key &&
            acknowledgment.issueOrder > (acknowledgment.markOrderAtStart ?? 0)
        )
        const latestSuccessfulAcknowledgment = acknowledgments
          .filter(acknowledgment => acknowledgment.clearFulfilledOrder !== undefined)
          .sort((left, right) => right.issueOrder - left.issueOrder)[0]
        const latestInWindowMark = window.markOrderByKey.get(key) ?? 0
        let unreadTerminal = row.unreadTerminal
        if (
          latestSuccessfulAcknowledgment &&
          latestInWindowMark <= latestSuccessfulAcknowledgment.issueOrder &&
          unreadTerminal === true
        ) {
          unreadTerminal = false
        }
        if (
          latestInWindowMark > 0 &&
          latestInWindowMark > (latestSuccessfulAcknowledgment?.issueOrder ?? 0) &&
          acknowledgments.some(acknowledgment => acknowledgment.issueOrder < latestInWindowMark)
        ) {
          unreadTerminal = true
        }
        return unreadTerminal === row.unreadTerminal ? row : { ...row, unreadTerminal }
      })
      return { adjustedLocalRows, successorAcknowledgmentIds }
    },
    []
  )

  const retireLatestPublicationWindow = useCallback(
    (window: LatestPublicationWindow) => {
      if (!window.active) return
      window.active = false
      latestWindowsRef.current.delete(window.id)
      for (const acknowledgmentId of window.acknowledgments.keys()) {
        for (const acknowledgments of latestAcknowledgmentsByKeyRef.current.values()) {
          const acknowledgment = acknowledgments.find(item => item.id === acknowledgmentId)
          if (acknowledgment) cleanupLatestAcknowledgment(acknowledgment)
        }
      }
    },
    [cleanupLatestAcknowledgment]
  )

  const maybeRetireLatestPublicationWindow = useCallback(
    (window: LatestPublicationWindow) => {
      if (
        window.active &&
        window.asyncSettled &&
        latestChatStateRef.current.committedPosition >= window.lastPosition
      ) {
        retireLatestPublicationWindow(window)
      }
    },
    [retireLatestPublicationWindow]
  )

  const settleLatestPublicationWindow = useCallback(
    (window: LatestPublicationWindow) => {
      window.asyncSettled = true
      maybeRetireLatestPublicationWindow(window)
    },
    [maybeRetireLatestPublicationWindow]
  )

  const observeCommittedPosition = useCallback(() => {
    for (const window of latestWindowsRef.current.values()) {
      maybeRetireLatestPublicationWindow(window)
    }
    for (const acknowledgments of latestAcknowledgmentsByKeyRef.current.values()) {
      for (const acknowledgment of acknowledgments) {
        if (
          acknowledgment.pendingProjectionPosition !== undefined &&
          acknowledgment.pendingProjectionPosition <= latestChatStateRef.current.committedPosition
        ) {
          acknowledgment.pendingProjectionPosition = undefined
          cleanupLatestAcknowledgment(acknowledgment)
        }
      }
    }
  }, [cleanupLatestAcknowledgment, maybeRetireLatestPublicationWindow])

  const beginLatestUnreadAcknowledgment = useCallback(
    (agentRef: string, chatId: string) => {
      const key = makeTaskKey(agentRef, chatId)
      const acknowledgment: LatestAcknowledgment = {
        id: ++latestAcknowledgmentIdRef.current,
        key,
        agentRef,
        chatId,
        ownerScope: currentAuthorityScopeRef.current,
        ownerGeneration: authorityScopeGenerationRef.current,
        hostEpoch: getHostAuthorityEpoch(agentRef),
        issueOrder: ++latestEventOrderRef.current,
        pendingClearCount: 0,
        registrationClosed: false,
        firstClearObserved: false,
      }
      const acknowledgments = latestAcknowledgmentsByKeyRef.current.get(key) ?? []
      acknowledgments.push(acknowledgment)
      latestAcknowledgmentsByKeyRef.current.set(key, acknowledgments)
      for (const window of latestWindowsRef.current.values()) {
        attachLatestAcknowledgment(window, acknowledgment)
      }

      const observeUnreadClear: ObserveUnreadClear = operation => {
        acknowledgment.pendingClearCount += 1
        void operation.then(
          () => {
            if (!acknowledgment.firstClearObserved) {
              acknowledgment.firstClearObserved = true
              acknowledgment.firstClearFulfilledOrder = ++latestEventOrderRef.current
              for (const window of latestWindowsRef.current.values()) {
                const batchAcknowledgment = window.acknowledgments.get(acknowledgment.id)
                if (batchAcknowledgment) {
                  batchAcknowledgment.clearFulfilledOrder = acknowledgment.firstClearFulfilledOrder
                }
              }
              applyLatestAcknowledgment(acknowledgment)
            }
            acknowledgment.pendingClearCount -= 1
            cleanupLatestAcknowledgment(acknowledgment)
          },
          error => {
            acknowledgment.pendingClearCount -= 1
            cleanupLatestAcknowledgment(acknowledgment)
            throw error
          }
        )
      }
      const close = () => {
        acknowledgment.registrationClosed = true
        cleanupLatestAcknowledgment(acknowledgment)
      }
      return { observeUnreadClear, close }
    },
    [
      applyLatestAcknowledgment,
      attachLatestAcknowledgment,
      cleanupLatestAcknowledgment,
      getHostAuthorityEpoch,
    ]
  )

  const markUnreadInLatestWindow = useCallback(
    (agentRef: string, chatId: string) => {
      const key = makeTaskKey(agentRef, chatId)
      const order = ++latestEventOrderRef.current
      const acknowledgmentRecords = latestAcknowledgmentsByKeyRef.current.get(key) ?? []
      const committedAtMark = latestChatStateRef.current.committedPosition
      const pendingAcknowledgments = acknowledgmentRecords.filter(
        acknowledgment =>
          acknowledgment.issueOrder < order &&
          acknowledgment.pendingProjectionPosition !== undefined &&
          acknowledgment.pendingProjectionPosition > committedAtMark
      )
      if (acknowledgmentRecords.length) latestMarkOrderByKeyRef.current.set(key, order)
      if (pendingAcknowledgments.length) {
        const correctionPosition = ++latestPublicationPositionRef.current
        const eligibleAcknowledgmentIds = new Set(pendingAcknowledgments.map(item => item.id))
        setLatestChatState(previous => {
          const receipts = previous.pendingProjectionReceipts
            .filter(
              receipt =>
                receipt.key === key &&
                receipt.projectionPosition > committedAtMark &&
                receipt.issueOrder < order &&
                eligibleAcknowledgmentIds.has(receipt.acknowledgmentId) &&
                pendingAcknowledgments.some(
                  acknowledgment =>
                    acknowledgment.id === receipt.acknowledgmentId &&
                    latestAcknowledgmentOwnerIsCurrent(acknowledgment)
                )
            )
            .sort((left, right) => left.projectionPosition - right.projectionPosition)
          const receipt = receipts[0]
          if (!receipt) return previous
          let changed = false
          const rows = previous.rows.map(row => {
            if (
              row.agentRef !== receipt.agentRef ||
              row.id !== receipt.chatId ||
              row.unreadTerminal !== false
            ) {
              return row
            }
            changed = true
            return { ...row, unreadTerminal: receipt.unreadTerminal }
          })
          const supersededIds = new Set(receipts.map(item => item.acknowledgmentId))
          const pendingProjectionReceipts = previous.pendingProjectionReceipts.filter(
            item =>
              item.key !== key ||
              item.projectionPosition <= committedAtMark ||
              !supersededIds.has(item.acknowledgmentId)
          )
          return {
            ...previous,
            rows: changed ? rows : previous.rows,
            committedPosition: correctionPosition,
            pendingProjectionReceipts,
          }
        })
      }
      for (const window of latestWindowsRef.current.values()) {
        if (
          !window.active ||
          !latestWindowAgentIsCurrent(window, agentRef, chatId) ||
          ![...window.acknowledgments.values()].some(ack => ack.issueOrder < order)
        ) {
          continue
        }
        window.markOrderByKey.set(key, order)
        if (!window.localMembershipKnown || !window.localRows.has(key)) continue
        const position = reserveLatestPublicationPosition(window)
        enqueueLatestPublication(
          'terminal-mark',
          window,
          position,
          rows =>
            rows.map(row =>
              row.agentRef === agentRef && row.id === chatId && row.unreadTerminal !== true
                ? { ...row, unreadTerminal: true }
                : row
            ),
          { agentRef, chatId },
          [...window.acknowledgments.values()]
            .filter(
              acknowledgment => acknowledgment.issueOrder < order && acknowledgment.key === key
            )
            .map(acknowledgment => acknowledgment.id)
        )
      }
    },
    [
      enqueueLatestPublication,
      latestAcknowledgmentOwnerIsCurrent,
      latestWindowAgentIsCurrent,
      reserveLatestPublicationPosition,
    ]
  )

  return {
    setRows,
    reduceRowWrite,
    reduceLatestPublication,
    latestPublicationPositionRef,
    latestEventOrderRef,
    latestWindowIdRef,
    latestWindowsRef,
    latestAcknowledgmentsByKeyRef,
    latestMarkOrderByKeyRef,
    latestWindowIsCurrent,
    latestWindowAgentIsCurrent,
    reserveLatestPublicationPosition,
    startLatestPublicationWindow,
    acceptLatestLocalSample,
    enqueueLatestPublication,
    cleanupLatestAcknowledgment,
    latestAcknowledgmentOwnerIsCurrent,
    applyLatestAcknowledgment,
    attachLatestAcknowledgment,
    retireLatestPublicationWindow,
    maybeRetireLatestPublicationWindow,
    settleLatestPublicationWindow,
    observeCommittedPosition,
    beginLatestUnreadAcknowledgment,
    markUnreadInLatestWindow,
  }
}
