import { afterEach, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  clearComposerDraft,
  completeComposerDraftHandoff,
  finishComposerDraftSend,
  getComposerDraft,
  getComposerDraftRevision,
  isComposerDraftOwnerRetired,
  moveComposerDraftOwnerToSaved,
  resetComposerDraftStore,
  setComposerDraft,
  syncComposerDraftOwners,
} from '../composerDraftStore'

type Operation = {
  kind: 'write' | 'clear' | 'read' | 'retarget'
  tabId: 'tab-a' | 'tab-b'
  agentRef: 'agent-a' | 'agent-b'
  value?: string
}

const operationArbitrary: fc.Arbitrary<Operation> = fc.oneof(
  fc.record({
    kind: fc.constant<'write' | 'clear' | 'read' | 'retarget'>('write'),
    tabId: fc.constantFrom<'tab-a' | 'tab-b'>('tab-a', 'tab-b'),
    agentRef: fc.constantFrom<'agent-a' | 'agent-b'>('agent-a', 'agent-b'),
    value: fc.string({ minLength: 1, maxLength: 24 }),
  }),
  fc.record({
    kind: fc.constant<'write' | 'clear' | 'read' | 'retarget'>('clear'),
    tabId: fc.constantFrom<'tab-a' | 'tab-b'>('tab-a', 'tab-b'),
    agentRef: fc.constantFrom<'agent-a' | 'agent-b'>('agent-a', 'agent-b'),
  }),
  fc.record({
    kind: fc.constant<'write' | 'clear' | 'read' | 'retarget'>('read'),
    tabId: fc.constantFrom<'tab-a' | 'tab-b'>('tab-a', 'tab-b'),
    agentRef: fc.constantFrom<'agent-a' | 'agent-b'>('agent-a', 'agent-b'),
  }),
  fc.record({
    kind: fc.constant<'write' | 'clear' | 'read' | 'retarget'>('retarget'),
    tabId: fc.constantFrom<'tab-a' | 'tab-b'>('tab-a', 'tab-b'),
    agentRef: fc.constantFrom<'agent-a' | 'agent-b'>('agent-a', 'agent-b'),
  })
)

describe('New Chat draft tab ownership against the owner-directed reference model', () => {
  afterEach(() => resetComposerDraftStore())

  it('keeps each blank-chat tab independently writable, readable, and clearable', () => {
    fc.assert(
      fc.property(fc.array(operationArbitrary, { minLength: 1, maxLength: 40 }), operations => {
        resetComposerDraftStore()
        const reference = new Map<'tab-a' | 'tab-b', string>()
        const revisions = new Map<'tab-a' | 'tab-b', number>()
        const acceptedAgents = new Map<'tab-a' | 'tab-b', 'agent-a' | 'agent-b'>([
          ['tab-a', 'agent-a'],
          ['tab-b', 'agent-a'],
        ])
        let nextRevision = 0
        const ownerIds = ['tab-a', 'tab-b'] as const
        const registerOwners = () =>
          syncComposerDraftOwners(
            ownerIds,
            [],
            new Map(ownerIds.map(ownerId => [ownerId, acceptedAgents.get(ownerId)!]))
          )
        registerOwners()
        for (const operation of operations) {
          if (operation.kind === 'retarget') {
            acceptedAgents.set(operation.tabId, operation.agentRef)
            registerOwners()
          } else if (operation.kind === 'write') {
            // Each blank birth keeps one cell through agent retargets; another
            // tab cannot acquire that cell merely because it selects the same agent.
            const accepted = acceptedAgents.get(operation.tabId) === operation.agentRef
            const changed = setComposerDraft(
              null,
              operation.value!,
              operation.agentRef,
              operation.tabId
            )
            expect(changed).toBe(accepted)
            if (accepted && reference.get(operation.tabId) !== operation.value) {
              revisions.set(operation.tabId, ++nextRevision)
              reference.set(operation.tabId, operation.value!)
            }
          } else if (operation.kind === 'clear') {
            const accepted = acceptedAgents.get(operation.tabId) === operation.agentRef
            const tabHadDraft = reference.has(operation.tabId)
            const cleared = clearComposerDraft(null, operation.agentRef, operation.tabId)
            expect(cleared).toBe(accepted)
            if (accepted && tabHadDraft) {
              revisions.set(operation.tabId, ++nextRevision)
              reference.delete(operation.tabId)
            }
          } else {
            const accepted = acceptedAgents.get(operation.tabId) === operation.agentRef
            expect(getComposerDraft(null, operation.agentRef, operation.tabId)).toBe(
              accepted ? (reference.get(operation.tabId) ?? '') : ''
            )
          }
          registerOwners()
          for (const tabId of ownerIds) {
            const agentRef = acceptedAgents.get(tabId)!
            expect(getComposerDraft(null, agentRef, tabId)).toBe(reference.get(tabId) ?? '')
            expect(getComposerDraftRevision(null, agentRef, tabId)).toBe(revisions.get(tabId) ?? 0)
          }
        }
      }),
      { numRuns: 100 }
    )
  })

  it('moves a registered blank into its accepted saved binding and retires the owner on finish', () => {
    resetComposerDraftStore()
    const ownerId = 'registered-blank-owner'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(setComposerDraft(null, 'first send', 'agent-a', ownerId)).toBe(true)
    const revision = getComposerDraftRevision(null, 'agent-a', ownerId)
    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-1', revision)).toBe(true)
    completeComposerDraftHandoff(ownerId, 'chat-1', 'agent-a')
    finishComposerDraftSend('chat-1', 'agent-a', ownerId)
    syncComposerDraftOwners([], [{ ownerId, chatId: 'chat-1' }])
    expect(isComposerDraftOwnerRetired(ownerId)).toBe(true)
    expect(getComposerDraft('chat-1', 'agent-a')).toBe('first send')
    expect(setComposerDraft(null, 'stale write', 'agent-a', ownerId)).toBe(false)
    expect(getComposerDraft('chat-1', 'agent-a')).toBe('first send')
  })

  it('isolates the legacy tab-less slot from workspace-tab drafts', () => {
    resetComposerDraftStore()
    expect(setComposerDraft(null, 'legacy', 'agent-same')).toBe(true)
    expect(getComposerDraft(null, 'agent-same')).toBe('legacy')
    expect(getComposerDraft(null, 'agent-same', 'tab-a')).toBe('')
    expect(setComposerDraft(null, 'tab draft', 'agent-same', 'tab-a')).toBe(true)
    expect(getComposerDraft(null, 'agent-same')).toBe('legacy')
    expect(getComposerDraft(null, 'agent-same', 'tab-a')).toBe('tab draft')
    expect(clearComposerDraft(null, 'agent-same', 'tab-a')).toBe(true)
    expect(getComposerDraft(null, 'agent-same')).toBe('legacy')
  })
})
