// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import fc from 'fast-check'
import type { Command } from 'fast-check'
import type { ComposerImageAttachment, ComposerReferenceAttachment } from '../../../uiTypes'
import { useComposerAttachments } from '../useComposerAttachments'

function image(id: string): ComposerImageAttachment {
  const dataBase64 = btoa(id)
  return {
    id,
    name: `${id}.png`,
    mimeType: 'image/png',
    dataBase64,
    sizeBytes: id.length,
    previewDataUrl: `data:image/png;base64,${dataBase64}`,
  }
}

type OwnerId = 'blank-a' | 'blank-b'
type AgentId = 'agent-a' | 'agent-b'
type AttachmentModel = { ownerId: OwnerId; agent: AgentId; images: Map<OwnerId, string[]> }
type AttachmentReal = {
  hook: {
    result: { current: ReturnType<typeof useComposerAttachments> }
    rerender: (props: { ownerId: OwnerId; agent: AgentId }) => void
    unmount: () => void
  }
}

function expectAttachmentModelMatches(model: AttachmentModel, real: AttachmentReal): void {
  const visible = real.hook.result.current.composerImageAttachments
  expect(visible.map(item => item.id)).toEqual(model.images.get(model.ownerId) ?? [])
  for (const ownerId of ['blank-a', 'blank-b'] as const) {
    real.hook.rerender({ ownerId, agent: model.agent })
    expect(real.hook.result.current.composerImageAttachments.map(item => item.id)).toEqual(
      model.images.get(ownerId) ?? []
    )
  }
  real.hook.rerender({ ownerId: model.ownerId, agent: model.agent })
}

class AddImageCommand implements Command<AttachmentModel, AttachmentReal> {
  constructor(private readonly id: string) {}
  check(): boolean {
    return true
  }
  run(model: AttachmentModel, real: AttachmentReal): void {
    const next = [...(model.images.get(model.ownerId) ?? []), this.id]
    model.images.set(model.ownerId, next)
    act(() => real.hook.result.current.handleAddComposerImageAttachments([image(this.id)]))
    expectAttachmentModelMatches(model, real)
  }
  toString(): string {
    return `addImage(${this.id})`
  }
}

class FocusOwnerCommand implements Command<AttachmentModel, AttachmentReal> {
  constructor(private readonly ownerId: OwnerId) {}
  check(): boolean {
    return true
  }
  run(model: AttachmentModel, real: AttachmentReal): void {
    model.ownerId = this.ownerId
    real.hook.rerender({ ownerId: this.ownerId, agent: model.agent })
    expectAttachmentModelMatches(model, real)
  }
  toString(): string {
    return `focus(${this.ownerId})`
  }
}

class RetargetCommand implements Command<AttachmentModel, AttachmentReal> {
  constructor(private readonly agent: AgentId) {}
  check(): boolean {
    return true
  }
  run(model: AttachmentModel, real: AttachmentReal): void {
    model.agent = this.agent
    real.hook.rerender({ ownerId: model.ownerId, agent: this.agent })
    expectAttachmentModelMatches(model, real)
  }
  toString(): string {
    return `retarget(${this.agent})`
  }
}

class ClearOwnerCommand implements Command<AttachmentModel, AttachmentReal> {
  check(): boolean {
    return true
  }
  run(model: AttachmentModel, real: AttachmentReal): void {
    model.images.set(model.ownerId, [])
    act(() => real.hook.result.current.resetComposerAttachments())
    expectAttachmentModelMatches(model, real)
  }
  toString(): string {
    return 'clearCurrentOwner'
  }
}

class ConsumeCapturedCommand implements Command<AttachmentModel, AttachmentReal> {
  constructor(private readonly id: string) {}
  check(): boolean {
    return true
  }
  run(model: AttachmentModel, real: AttachmentReal): void {
    const liveCaptured = real.hook.result.current.composerImageAttachments
    const newer = image(this.id)
    model.images.set(model.ownerId, [...(model.images.get(model.ownerId) ?? []), this.id])
    act(() => real.hook.result.current.handleAddComposerImageAttachments([newer]))
    act(() =>
      real.hook.result.current.consumeComposerAttachments(
        real.hook.result.current.composerAttachmentOwnerKey,
        liveCaptured,
        [],
        []
      )
    )
    model.images.set(model.ownerId, [this.id])
    expectAttachmentModelMatches(model, real)
  }
  toString(): string {
    return `consumeCapturedAndKeepNewer(${this.id})`
  }
}

const attachmentCommandArbitrary: fc.Arbitrary<Command<AttachmentModel, AttachmentReal>> = fc.oneof(
  fc.string({ minLength: 1, maxLength: 8 }).map(id => new AddImageCommand(id)),
  fc.constantFrom<OwnerId>('blank-a', 'blank-b').map(ownerId => new FocusOwnerCommand(ownerId)),
  fc.constantFrom<AgentId>('agent-a', 'agent-b').map(agent => new RetargetCommand(agent)),
  fc.constant(new ClearOwnerCommand()),
  fc.string({ minLength: 1, maxLength: 8 }).map(id => new ConsumeCapturedCommand(id))
)

describe('blank composer attachment preservation oracle', () => {
  afterEach(() => cleanup())

  it('keeps the exact blank composer image when its accepted agent changes', () => {
    const ownerJournal = new Map<string, Set<string>>([['blank-birth-1', new Set()]])
    const hook = renderHook(
      ({
        selectedAgent,
        ownerId,
        destinationAgent,
      }: {
        selectedAgent: string | null
        ownerId: string
        destinationAgent: string
      }) =>
        useComposerAttachments({
          ownerId,
          acceptedDestinationAgent: destinationAgent,
          selectedAgent,
          clearSendError: vi.fn(),
        }),
      {
        initialProps: {
          ownerId: 'blank-birth-1',
          selectedAgent: 'agent-a' as string | null,
          destinationAgent: 'agent-a',
        },
      }
    )

    act(() => hook.result.current.handleAddComposerImageAttachments([image('claim-a')]))
    ownerJournal.get('blank-birth-1')?.add('claim-a')
    expect(hook.result.current.composerImageAttachments.map(item => item.id)).toEqual([
      ...(ownerJournal.get('blank-birth-1') ?? []),
    ])

    hook.rerender({
      ownerId: 'blank-birth-1',
      selectedAgent: 'agent-b',
      destinationAgent: 'agent-b',
    })

    expect(hook.result.current.composerImageAttachments.map(item => item.id)).toEqual([
      ...(ownerJournal.get('blank-birth-1') ?? []),
    ])

    hook.rerender({
      ownerId: 'blank-birth-2',
      selectedAgent: 'agent-b',
      destinationAgent: 'agent-b',
    })
    expect(hook.result.current.composerImageAttachments).toEqual([])
    act(() => hook.result.current.handleAddComposerImageAttachments([image('claim-b')]))
    ownerJournal.set('blank-birth-2', new Set(['claim-b']))
    expect(hook.result.current.composerImageAttachments.map(item => item.id)).toEqual(['claim-b'])

    hook.rerender({
      ownerId: 'blank-birth-1',
      selectedAgent: 'agent-b',
      destinationAgent: 'agent-b',
    })
    expect(hook.result.current.composerImageAttachments.map(item => item.id)).toEqual(['claim-a'])
    expect(ownerJournal.get('blank-birth-1')?.has('claim-b')).toBe(false)
  })

  it('keeps the legacy saved-composer owner outside the feature tab registry', () => {
    const isComposerOwnerLive = vi.fn(() => false)
    const hook = renderHook(() =>
      useComposerAttachments({
        isComposerOwnerLive,
        acceptedDestinationAgent: 'agent-a',
        selectedAgent: 'agent-a',
        clearSendError: vi.fn(),
      })
    )

    act(() => hook.result.current.handleAddComposerImageAttachments([image('saved-lane')]))

    expect(hook.result.current.composerImageAttachments.map(item => item.id)).toEqual([
      'saved-lane',
    ])
  })

  it('settles a document read into the owner that started it after another blank is focused', async () => {
    const hook = renderHook(
      ({ ownerId, selectedAgent }: { ownerId: string; selectedAgent: string }) =>
        useComposerAttachments({
          ownerId,
          acceptedDestinationAgent: selectedAgent,
          selectedAgent,
          clearSendError: vi.fn(),
        }),
      { initialProps: { ownerId: 'blank-birth-1', selectedAgent: 'agent-a' } }
    )

    act(() => {
      hook.result.current.handleAddComposerFiles(
        [new File(['owner A'], 'owner-a.txt', { type: 'text/plain' })],
        ''
      )
    })
    expect(hook.result.current.composerFileAttachments.map(file => file.status)).toEqual([
      'reading',
    ])

    hook.rerender({ ownerId: 'blank-birth-2', selectedAgent: 'agent-b' })
    expect(hook.result.current.composerFileAttachments).toEqual([])

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    await waitFor(() => {
      hook.rerender({ ownerId: 'blank-birth-1', selectedAgent: 'agent-b' })
      expect(hook.result.current.composerFileAttachments.map(file => file.status)).toEqual([
        'ready',
      ])
    })
    expect(hook.result.current.composerFileAttachments[0]?.filename).toBe('owner-a.txt')
  })

  it('keeps an in-flight saved-chat file read through a same-agent blank visit', async () => {
    const hook = renderHook(
      ({ ownerId }: { ownerId: string | null }) =>
        useComposerAttachments({
          ownerId,
          acceptedDestinationAgent: 'agent-a',
          selectedAgent: 'agent-a',
          clearSendError: vi.fn(),
        }),
      { initialProps: { ownerId: null as string | null } }
    )

    act(() => {
      hook.result.current.handleAddComposerFiles(
        [new File(['ordinary saved chat'], 'saved-chat-in-flight.txt', { type: 'text/plain' })],
        ''
      )
    })
    expect(hook.result.current.composerFileAttachments.map(file => file.status)).toEqual([
      'reading',
    ])

    hook.rerender({ ownerId: 'same-agent-blank' })
    expect(hook.result.current.composerFileAttachments).toEqual([])
    hook.rerender({ ownerId: null })

    await waitFor(() =>
      expect(hook.result.current.composerFileAttachments).toContainEqual(
        expect.objectContaining({ filename: 'saved-chat-in-flight.txt', status: 'ready' })
      )
    )
    hook.unmount()
  })

  it('consumes only the exact members captured by a send', () => {
    const hook = renderHook(() =>
      useComposerAttachments({
        ownerId: 'blank-birth-1',
        acceptedDestinationAgent: 'agent-a',
        selectedAgent: 'agent-a',
        clearSendError: vi.fn(),
      })
    )
    act(() => hook.result.current.handleAddComposerImageAttachments([image('captured')]))
    const captured = hook.result.current.composerImageAttachments
    act(() => hook.result.current.handleAddComposerImageAttachments([image('newer')]))

    act(() =>
      hook.result.current.consumeComposerAttachments(
        hook.result.current.composerAttachmentOwnerKey,
        captured,
        [],
        []
      )
    )

    expect(hook.result.current.composerImageAttachments.map(item => item.id)).toEqual(['newer'])
  })

  it('does not consume an annotation update that replaced a captured image claim', () => {
    const hook = renderHook(() =>
      useComposerAttachments({
        ownerId: 'blank-birth-1',
        acceptedDestinationAgent: 'agent-a',
        selectedAgent: 'agent-a',
        clearSendError: vi.fn(),
      })
    )
    act(() => hook.result.current.handleAddComposerImageAttachments([image('annotated')]))
    const captured = hook.result.current.composerImageAttachments
    const updated = { ...captured[0]!, dataBase64: btoa('annotated-update') }
    act(() => hook.result.current.handleUpdateComposerImageAttachment(updated))

    act(() =>
      hook.result.current.consumeComposerAttachments(
        hook.result.current.composerAttachmentOwnerKey,
        captured,
        [],
        []
      )
    )

    expect(hook.result.current.composerImageAttachments).toEqual([updated])
  })

  it('matches generated attachment owner schedules against an independent model (seed 1332026)', () => {
    fc.assert(
      fc.property(fc.commands([attachmentCommandArbitrary], { maxCommands: 36 }), commands => {
        const model: AttachmentModel = {
          ownerId: 'blank-a',
          agent: 'agent-a',
          images: new Map([
            ['blank-a', []],
            ['blank-b', []],
          ]),
        }
        const real: AttachmentReal = {
          hook: renderHook(
            ({ ownerId, agent }: { ownerId: OwnerId; agent: AgentId }) =>
              useComposerAttachments({
                ownerId,
                acceptedDestinationAgent: agent,
                selectedAgent: agent,
                clearSendError: vi.fn(),
              }),
            { initialProps: { ownerId: 'blank-a' as OwnerId, agent: 'agent-a' as AgentId } }
          ),
        }
        try {
          fc.modelRun(() => ({ model, real }), commands)
        } finally {
          real.hook.unmount()
        }
      }),
      { seed: 1332026, numRuns: 80 }
    )
  })

  it('settles deferred reads against retarget and clear schedules (seed 13368)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async scheduler => {
        const liveOwners = new Set(['blank-a', 'blank-b'])
        const hook = renderHook(
          ({ ownerId, agent }: { ownerId: OwnerId; agent: AgentId }) =>
            useComposerAttachments({
              ownerId,
              isComposerOwnerLive: candidate => liveOwners.has(candidate as OwnerId),
              liveComposerOwnerIds: [...liveOwners],
              acceptedDestinationAgent: agent,
              selectedAgent: agent,
              clearSendError: vi.fn(),
            }),
          { initialProps: { ownerId: 'blank-a' as OwnerId, agent: 'agent-a' as AgentId } }
        )
        const deferredFile = (name: string, body: string) => {
          let resolveRead!: (bytes: ArrayBuffer) => void
          const file = new File([body], name, { type: 'text/plain' })
          vi.spyOn(file, 'arrayBuffer').mockImplementation(
            () =>
              new Promise<ArrayBuffer>(resolve => {
                resolveRead = resolve
              })
          )
          return { file, resolveRead: () => resolveRead(new TextEncoder().encode(body).buffer) }
        }

        const first = deferredFile('scheduled-read.txt', 'origin A')
        act(() => hook.result.current.handleAddComposerFiles([first.file], ''))
        let activeOwner: OwnerId = 'blank-a'
        const focus = scheduler.schedule(Promise.resolve(), 'focus-sibling').then(() =>
          act(() => {
            activeOwner = 'blank-b'
            hook.rerender({ ownerId: activeOwner, agent: 'agent-b' })
          })
        )
        const settle = scheduler
          .schedule(Promise.resolve(), 'settle-origin-read')
          .then(() => first.resolveRead())
        await scheduler.waitAll()
        await Promise.all([focus, settle])
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0))
        })
        hook.rerender({ ownerId: 'blank-a', agent: 'agent-b' })
        await waitFor(() => {
          expect(hook.result.current.composerFileAttachments.map(file => file.status)).toEqual([
            'ready',
          ])
        })

        const cleared = deferredFile('scheduled-clear.txt', 'must be discarded')
        act(() => hook.result.current.handleAddComposerFiles([cleared.file], ''))
        const clear = scheduler
          .schedule(Promise.resolve(), 'clear-owner')
          .then(() => act(() => hook.result.current.resetComposerAttachments()))
        const lateSettle = scheduler
          .schedule(Promise.resolve(), 'settle-after-clear')
          .then(() => cleared.resolveRead())
        await scheduler.waitAll()
        await Promise.all([clear, lateSettle])
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0))
        })
        expect(hook.result.current.composerFileAttachments).toEqual([])
        expect(activeOwner).toBe('blank-b')
        hook.unmount()
      }),
      { seed: 13368, numRuns: 24 }
    )
  })

  it('ignores an image read that finishes after Clear all and releases its preview', () => {
    const hook = renderHook(() =>
      useComposerAttachments({
        ownerId: 'blank-birth-1',
        acceptedDestinationAgent: 'agent-a',
        selectedAgent: 'agent-a',
        clearSendError: vi.fn(),
      })
    )
    const owner = hook.result.current.captureComposerImageReadOwner()
    const late = image('late-after-clear')
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    late.previewDataUrl = 'blob:late-after-clear'

    act(() => hook.result.current.resetComposerAttachments())
    act(() => hook.result.current.handleAddComposerImageAttachments([late], owner))

    expect(hook.result.current.composerImageAttachments).toEqual([])
    expect(revoke).toHaveBeenCalledWith('blob:late-after-clear')
  })

  it('ignores an image read that finishes after its blank owner retires', () => {
    let live = true
    const isComposerOwnerLive = vi.fn(() => live)
    const hook = renderHook(() =>
      useComposerAttachments({
        ownerId: 'blank-birth-1',
        isComposerOwnerLive,
        liveComposerOwnerIds: ['blank-birth-1'],
        acceptedDestinationAgent: 'agent-a',
        selectedAgent: 'agent-a',
        clearSendError: vi.fn(),
      })
    )
    const owner = hook.result.current.captureComposerImageReadOwner()
    const late = image('late-after-close')
    late.previewDataUrl = 'blob:late-after-close'
    const revoke = vi.spyOn(URL, 'revokeObjectURL')

    live = false
    hook.rerender()
    act(() => hook.result.current.handleAddComposerImageAttachments([late], owner))

    expect(hook.result.current.composerImageAttachments).toEqual([])
    expect(revoke).toHaveBeenCalledWith('blob:late-after-close')
  })

  it('releases an unused annotation preview when its owner retires', () => {
    let live = true
    const hook = renderHook(() =>
      useComposerAttachments({
        ownerId: 'blank-birth-1',
        isComposerOwnerLive: () => live,
        liveComposerOwnerIds: ['blank-birth-1'],
        acceptedDestinationAgent: 'agent-a',
        selectedAgent: 'agent-a',
        clearSendError: vi.fn(),
      })
    )
    const original = image('annotation-original')
    original.previewDataUrl = 'blob:annotation-original'
    act(() => hook.result.current.handleAddComposerImageAttachments([original]))
    const replacement = { ...original, previewDataUrl: 'blob:unused-annotation-replacement' }
    const revoke = vi.spyOn(URL, 'revokeObjectURL')

    live = false
    hook.rerender()
    act(() => hook.result.current.handleUpdateComposerImageAttachment(replacement))

    expect(revoke.mock.calls.filter(([url]) => url === replacement.previewDataUrl)).toHaveLength(1)
    expect(revoke).toHaveBeenCalledWith('blob:unused-annotation-replacement')
    expect(hook.result.current.composerImageAttachments).toEqual([])
    hook.unmount()
  })

  it('captures the current admission agent for an image read after retargeting', async () => {
    const hook = renderHook(
      ({ selectedAgent }: { selectedAgent: string }) =>
        useComposerAttachments({
          selectedAgent,
          clearSendError: vi.fn(),
        }),
      { initialProps: { selectedAgent: 'agent-a' } }
    )

    hook.rerender({ selectedAgent: 'agent-b' })
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    const owner = hook.result.current.captureComposerImageReadOwner()
    const acceptedImage = image('admitted-for-agent-b')
    act(() => hook.result.current.handleAddComposerImageAttachments([acceptedImage], owner))

    expect(owner.acceptedAgentRef).toBe('agent-b')
    expect(hook.result.current.composerImageAttachments).toEqual([
      expect.objectContaining({ id: acceptedImage.id }),
    ])
    expect(
      hook.result.current.captureComposerAttachmentSnapshot(
        hook.result.current.composerAttachmentOwnerKey
      )?.carriedImageIds
    ).toEqual([])
    hook.unmount()
  })
})
