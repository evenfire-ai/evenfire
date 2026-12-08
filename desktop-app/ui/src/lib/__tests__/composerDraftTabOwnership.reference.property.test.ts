import { afterEach, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  clearComposerDraft,
  getComposerDraft,
  getComposerDraftRevision,
  resetComposerDraftStore,
  setComposerDraft,
} from '../composerDraftStore'

type Operation =
  | { kind: 'write'; tabId: 'tab-a' | 'tab-b'; agentRef: 'agent-a' | 'agent-b'; value: string }
  | { kind: 'clear'; tabId: 'tab-a' | 'tab-b'; agentRef: 'agent-a' | 'agent-b' }
  | { kind: 'read'; tabId: 'tab-a' | 'tab-b'; agentRef: 'agent-a' | 'agent-b' }

const operationArbitrary: fc.Arbitrary<Operation> = fc.oneof(
  fc.record({
    kind: fc.constant<'write'>('write'),
    tabId: fc.constantFrom<'tab-a' | 'tab-b'>('tab-a', 'tab-b'),
    agentRef: fc.constantFrom<'agent-a' | 'agent-b'>('agent-a', 'agent-b'),
    value: fc.string({ minLength: 1, maxLength: 24 }),
  }),
  fc.record({
    kind: fc.constant<'clear'>('clear'),
    tabId: fc.constantFrom<'tab-a' | 'tab-b'>('tab-a', 'tab-b'),
    agentRef: fc.constantFrom<'agent-a' | 'agent-b'>('agent-a', 'agent-b'),
  }),
  fc.record({
    kind: fc.constant<'read'>('read'),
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
        let nextRevision = 0
        for (const operation of operations) {
          if (operation.kind === 'write') {
            // Each blank birth keeps one cell through agent retargets; another
            // tab cannot acquire that cell merely because it selects the same agent.
            expect(
              setComposerDraft(null, operation.value, operation.agentRef, operation.tabId)
            ).toBe(true)
            if (reference.get(operation.tabId) !== operation.value) {
              revisions.set(operation.tabId, ++nextRevision)
            }
            reference.set(operation.tabId, operation.value)
          } else if (operation.kind === 'clear') {
            const tabHadDraft = reference.has(operation.tabId)
            const cleared = clearComposerDraft(null, operation.agentRef, operation.tabId)
            if (tabHadDraft) expect(cleared).toBe(true)
            if (tabHadDraft) revisions.set(operation.tabId, ++nextRevision)
            reference.delete(operation.tabId)
          } else {
            expect(getComposerDraft(null, operation.agentRef, operation.tabId)).toBe(
              reference.get(operation.tabId) ?? ''
            )
          }
          for (const agentRef of ['agent-a', 'agent-b'] as const) {
            for (const tabId of ['tab-a', 'tab-b'] as const) {
              expect(getComposerDraft(null, agentRef, tabId)).toBe(reference.get(tabId) ?? '')
              expect(getComposerDraftRevision(null, agentRef, tabId)).toBe(
                revisions.get(tabId) ?? 0
              )
            }
          }
        }
      }),
      { numRuns: 100 }
    )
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
