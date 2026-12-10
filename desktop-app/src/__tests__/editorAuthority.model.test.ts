import { afterEach, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { testSessionMe } from '../../testSupport/authTestFixtures.js'
import { EditorDocumentOwner } from '../../ui/src/lib/editor/documentOwner.js'
import { EditorEntryReadOwner } from '../../ui/src/lib/editor/entry.js'
import type { EditorRequestReceipt, EditorWorkspaceFence } from '../gfs/editorAuthority.js'
import type { EditorReadResult } from '../gfs/editorOutcome.js'

type PendingModel = {
  kind: 'read' | 'save'
  generation: number
  epoch: number
  team: string
  tokenRevision: number
}
type Model = {
  generation: number
  epoch: number
  birthEpoch: number
  team: string
  documentCurrent: boolean
  tokenRevision: number
  pending: PendingModel | null
}
type Probe = {
  sessionToken: string
  me: ReturnType<typeof testSessionMe>
  sessionGeneration: number
  sandboxUiSessionEpoch: number
  captureEditorReceipt(
    workspace: EditorWorkspaceFence,
    current: () => boolean
  ): EditorRequestReceipt | null
  withNativeAuthEnvironmentCommit<T>(work: () => Promise<T>): Promise<T>
  runEditorRead<T>(
    receipt: EditorRequestReceipt,
    deadline: number,
    work: () => Promise<T>
  ): Promise<unknown>
  runEditorSave<T>(
    receipt: EditorRequestReceipt,
    deadline: number,
    work: () => Promise<T>
  ): Promise<unknown>
}
type Real = {
  probe: Probe
  workspace: EditorWorkspaceFence
  scheduler: fc.Scheduler
  documentCurrent: boolean
  pending: Promise<unknown> | null
}

afterEach(cleanupNativeCommitTestHarness)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

const entryContent = (text: string, version: number): EditorReadResult => ({
  kind: 'content',
  text,
  version,
  bytes: new TextEncoder().encode(text),
  codec: { bom: false, newline: 'lf' },
  resource: { drive: 'main', resourceId: 'resource', name: 'note.txt' } as never,
})

const coverage = { currentRead: 0, staleRead: 0, retainedSave: 0, staleSave: 0, rotatedCurrent: 0 }
const jointCoverage = { edit: 0, denial: 0, teamChange: 0, currentTuple: 0, staleTuple: 0 }

function start(kind: 'read' | 'save'): fc.AsyncCommand<Model, Real> {
  return {
    check: model =>
      model.pending === null && model.documentCurrent && model.epoch === model.birthEpoch,
    async run(model, real) {
      const receipt = real.probe.captureEditorReceipt(real.workspace, () => real.documentCurrent)
      expect(receipt).not.toBeNull()
      const send = vi.fn(() =>
        real.scheduler.schedule(Promise.resolve('fixture-result'), `${kind}-wire`)
      )
      const deadline = performance.now() + 10_000
      real.pending =
        kind === 'read'
          ? real.probe.runEditorRead(receipt!, deadline, send)
          : real.probe.runEditorSave(receipt!, deadline, send)
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
      model.pending = {
        kind,
        generation: model.generation,
        epoch: model.epoch,
        team: model.team,
        tokenRevision: model.tokenRevision,
      }
    },
    toString: () => `start ${kind}`,
  }
}

const settle: fc.AsyncCommand<Model, Real> = {
  check: model => model.pending !== null,
  async run(model, real) {
    const pending = model.pending!
    await real.scheduler.waitAll()
    const lifetimeCurrent = model.documentCurrent && model.epoch === pending.epoch
    const bindingCurrent =
      lifetimeCurrent && model.generation === pending.generation && model.team === pending.team
    const shouldPublish = pending.kind === 'save' ? lifetimeCurrent : bindingCurrent
    if (pending.kind === 'read' && shouldPublish) coverage.currentRead += 1
    if (pending.kind === 'read' && !shouldPublish) coverage.staleRead += 1
    if (pending.kind === 'save' && shouldPublish && !bindingCurrent) coverage.retainedSave += 1
    if (pending.kind === 'save' && !shouldPublish) coverage.staleSave += 1
    if (model.tokenRevision !== pending.tokenRevision && shouldPublish) coverage.rotatedCurrent += 1
    const result = await real.pending
    expect(result).toEqual(
      shouldPublish
        ? {
            kind: 'settled',
            outcome: { status: 'fulfilled', value: 'fixture-result' },
            ...(pending.kind === 'save' ? { authorityTupleCurrent: bindingCurrent } : {}),
          }
        : { kind: 'stale' }
    )
    model.pending = null
    real.pending = null
  },
  toString: () => 'settle held response',
}

const changeGeneration: fc.AsyncCommand<Model, Real> = {
  check: () => true,
  async run(model, real) {
    await real.probe.withNativeAuthEnvironmentCommit(async () => {
      real.probe.sessionGeneration += 1
    })
    model.generation += 1
  },
  toString: () => 'advance session generation',
}

const changeTeam: fc.AsyncCommand<Model, Real> = {
  check: () => true,
  async run(model, real) {
    const team = model.team === 'team-a' ? 'team-b' : 'team-a'
    await real.probe.withNativeAuthEnvironmentCommit(async () => {
      real.probe.me = testSessionMe({ teamId: team })
      real.probe.sessionGeneration += 1
    })
    model.team = team
    model.generation += 1
  },
  toString: () => 'commit another team',
}

const rotateToken: fc.AsyncCommand<Model, Real> = {
  check: () => true,
  async run(model, real) {
    await real.probe.withNativeAuthEnvironmentCommit(async () => {
      real.probe.sessionToken = `fixture-rotated-token-${model.tokenRevision + 1}`
    })
    model.tokenRevision += 1
  },
  toString: () => 'rotate token in the same binding',
}

const replaceLifetime: fc.AsyncCommand<Model, Real> = {
  check: () => true,
  async run(model, real) {
    await real.probe.withNativeAuthEnvironmentCommit(async () => {
      real.probe.sandboxUiSessionEpoch += 1
    })
    model.epoch += 1
  },
  toString: () => 'replace authenticated lifetime',
}

const replaceDocument: fc.AsyncCommand<Model, Real> = {
  check: model => model.documentCurrent,
  async run(model, real) {
    real.documentCurrent = false
    model.documentCurrent = false
  },
  toString: () => 'replace renderer document',
}

it('models held read and Save publication across authority changes', async () => {
  const commands = fc.commands(
    [
      start('read'),
      start('save'),
      settle,
      changeGeneration,
      changeTeam,
      rotateToken,
      replaceLifetime,
      replaceDocument,
    ].map(command => fc.constant(command)),
    { maxCommands: 12 }
  )
  await fc.assert(
    fc.asyncProperty(commands, fc.scheduler(), async (sequence, scheduler) => {
      const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
      const probe = service as unknown as Probe
      probe.sessionToken = 'fixture-token'
      probe.me = testSessionMe({ teamId: 'team-a' })
      const workspace: EditorWorkspaceFence = {
        rendererDocumentId: 'fixture-document',
        workspaceIncarnation: 'fixture-workspace',
        sandboxUiSessionEpoch: probe.sandboxUiSessionEpoch,
        accountId: probe.me.id,
        birthSessionGeneration: 0,
        editorService: {
          environmentKey: runtimeConfig.getActiveEnvKey(),
          restRouteBase: restA,
          configuredRpcOrigin: new URL(runtimeConfig.config.rpcProxyBaseUrl).origin,
        },
      }
      const model: Model = {
        generation: probe.sessionGeneration,
        epoch: probe.sandboxUiSessionEpoch,
        birthEpoch: probe.sandboxUiSessionEpoch,
        team: 'team-a',
        documentCurrent: true,
        tokenRevision: 0,
        pending: null,
      }
      const real: Real = { probe, workspace, scheduler, documentCurrent: true, pending: null }
      try {
        await fc.asyncModelRun(() => ({ model, real }), sequence)
        if (model.pending) await settle.run(model, real)
      } finally {
        await scheduler.waitAll()
        await cleanupNativeCommitTestHarness()
      }
    }),
    { numRuns: 120, seed: 12935 }
  )
  for (const [scenario, count] of Object.entries(coverage))
    expect(count, scenario).toBeGreaterThan(0)
})

it('jointly models Main Save attribution and the admitted renderer entry across edits and authority turns', async () => {
  const commands = fc.commands(
    [
      fc.constant({
        check: (model: { pending: boolean; edited: boolean; denied: boolean }) =>
          model.pending && !model.edited && !model.denied,
        async run(
          model: { pending: boolean; edited: boolean; text: string },
          real: {
            reader: EditorEntryReadOwner
            input: ReturnType<EditorEntryReadOwner['attachInput']>
          }
        ) {
          const revision = real.reader.draftDiagnosis()!.revision
          expect(real.input!.accept(revision, 'edited while Save is pending')).toBe(true)
          model.edited = true
          model.text = 'edited while Save is pending'
          jointCoverage.edit += 1
        },
        toString: () => 'edit while Main Save is pending',
      }),
      fc.constant({
        check: (model: { pending: boolean; denied: boolean }) => model.pending && !model.denied,
        async run(model: { denied: boolean }, real: { reader: EditorEntryReadOwner }) {
          expect(real.reader.restrictWrite()).toBe(true)
          model.denied = true
          jointCoverage.denial += 1
        },
        toString: () => 'deliver write restriction to admitted entry',
      }),
      fc.constant({
        check: (model: { pending: boolean; teamChanged: boolean }) =>
          model.pending && !model.teamChanged,
        async run(
          model: { teamChanged: boolean },
          real: {
            probe: Probe
            owner: EditorDocumentOwner
            editorService: unknown
          }
        ) {
          await real.probe.withNativeAuthEnvironmentCommit(async () => {
            real.probe.me = testSessionMe({ teamId: 'team-b' })
            real.probe.sessionGeneration += 1
          })
          real.owner.publish(
            {
              authenticated: true,
              me: real.probe.me,
              sessionGeneration: real.probe.sessionGeneration,
              sandboxUiSessionEpoch: real.probe.sandboxUiSessionEpoch,
              editorService: real.editorService,
            } as never,
            real.owner.capture()
          )
          model.teamChanged = true
          jointCoverage.teamChange += 1
        },
        toString: () => 'commit a new Main team binding into the document owner',
      }),
      fc.constant({
        check: (model: { pending: boolean }) => model.pending,
        async run(
          model: {
            pending: boolean
            text: string
            floor: number
            base: number
            denied: boolean
            edited: boolean
          },
          real: {
            scheduler: fc.Scheduler
            response: ReturnType<typeof deferred<{ kind: 'saved'; version: number }>>
            reader: EditorEntryReadOwner
          }
        ) {
          real.response.resolve({ kind: 'saved', version: 2 })
          await real.scheduler.waitAll()
          await vi.waitFor(() => expect(real.reader.saveResult()).toMatchObject({ kind: 'saved' }))
          model.pending = false
          model.floor = 2
          expect(real.reader.view()).toMatchObject({
            kind: 'visible',
            text: model.text,
            revision: model.edited ? 2 : 1,
            verifiedFloor: model.floor,
          })
          expect(real.reader.hasUnresolvedText()).toBe(model.text !== 'initial draft')
          expect(real.reader.writeRestrictionState().active).toBe(model.denied)
        },
        toString: () => 'settle the held Main Save response against the reference model',
      }),
    ],
    { maxCommands: 5 }
  )

  await fc.assert(
    fc.asyncProperty(commands, fc.scheduler(), async (sequence, scheduler) => {
      const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
      const probe = service as unknown as Probe
      probe.sessionToken = 'fixture-token'
      probe.me = testSessionMe({ teamId: 'team-a' })
      const editorService = {
        environmentKey: runtimeConfig.getActiveEnvKey(),
        restRouteBase: restA,
        configuredRpcOrigin: new URL(runtimeConfig.config.rpcProxyBaseUrl).origin,
      }
      const workspace: EditorWorkspaceFence = {
        rendererDocumentId: 'fixture-document',
        workspaceIncarnation: 'fixture-workspace',
        sandboxUiSessionEpoch: probe.sandboxUiSessionEpoch,
        accountId: probe.me.id,
        birthSessionGeneration: probe.sessionGeneration,
        editorService,
      }
      const owner = new EditorDocumentOwner()
      const session = (generation: number) =>
        ({
          authenticated: true,
          me: probe.me,
          sessionGeneration: generation,
          sandboxUiSessionEpoch: probe.sandboxUiSessionEpoch,
          editorService,
        }) as never
      owner.publish(session(probe.sessionGeneration), owner.capture())
      const slot = owner.getWorkspace()!
      const admitted = owner.admitReadEntry(
        slot.workspace.identity.workspaceIncarnation,
        slot.registry.begin()!,
        { drive: 'main', resourceId: 'resource' },
        () => true,
        {
          read: async () => entryContent('base', 1),
          isCurrent: () => true,
          canRead: () => true,
          canExpose: () => true,
          accepts: () => true,
          onSessionExpired: () => {},
        }
      )
      if (admitted.kind !== 'admitted') throw new Error('expected registry admission')
      const reader = admitted.entry.value.reader
      const response = deferred<{ kind: 'saved'; version: number }>()
      let sendFailure: unknown = null
      let wireIfMatch: number | null = null
      const send = vi.fn((snapshot: { ifMatch: number }) => {
        wireIfMatch = snapshot.ifMatch
        const receipt = probe.captureEditorReceipt(workspace, () => true)
        if (!receipt) {
          sendFailure = new Error('Main did not admit the joint renderer workspace receipt')
          return Promise.resolve({ kind: 'unknown' as const })
        }
        const request = probe.runEditorSave(
          receipt!,
          performance.now() + 10_000,
          () => response.promise
        ) as Promise<{
          kind: 'settled' | 'stale'
          outcome?: { status: 'fulfilled'; value: { kind: 'saved'; version: number } }
          authorityTupleCurrent?: boolean
        }>
        return scheduler.schedule(
          request.then(result => {
            if (result.kind !== 'settled' || result.outcome?.status !== 'fulfilled')
              return { kind: 'unknown' as const }
            return {
              ...result.outcome.value,
              authorityTupleCurrent: result.authorityTupleCurrent,
            }
          }),
          'Main runEditorSave response'
        )
      })
      try {
        reader.start()
        await vi.waitFor(() => expect(reader.view()).toMatchObject({ text: 'base' }))
        const input = reader.attachInput(
          () => true,
          () => 0
        )!
        expect(input.accept(0, 'initial draft')).toBe(true)
        expect(
          reader.startSave({
            budgetMs: 10_000,
            canSave: () => true,
            eligibilityRevision: () => 0,
            canAttribute: () => true,
            attributionRevision: () => 0,
            send,
          })
        ).toBe('started')
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
        const model = {
          pending: true,
          edited: false,
          text: 'initial draft',
          floor: 1,
          base: 1,
          denied: false,
          teamChanged: false,
        }
        const real = {
          reader,
          input,
          probe,
          owner,
          editorService,
          response,
          scheduler,
        }
        await fc.asyncModelRun(() => ({ model, real }), sequence)
        if (model.pending) {
          response.resolve({ kind: 'saved', version: 2 })
          await scheduler.waitAll()
          await vi.waitFor(() => expect(reader.saveResult()).toMatchObject({ kind: 'saved' }))
          expect(reader.view()).toMatchObject({ text: model.text, verifiedFloor: 2 })
          expect(wireIfMatch).toBe(model.base)
          model.base = 2
          expect(reader.hasUnresolvedText()).toBe(model.text !== 'initial draft')
          expect(reader.writeRestrictionState().active).toBe(model.denied)
        }
        expect(sendFailure).toBeNull()
        if (model.teamChanged) {
          expect(reader.saveResult()).toMatchObject({ authorityTupleCurrent: false })
          jointCoverage.staleTuple += 1
        } else {
          expect(reader.saveResult()).toMatchObject({ authorityTupleCurrent: true })
          jointCoverage.currentTuple += 1
        }
      } finally {
        await scheduler.waitAll()
        owner.destroy()
        await cleanupNativeCommitTestHarness()
      }
    }),
    { numRuns: 80, seed: 1291814 }
  )
  for (const [scenario, count] of Object.entries(jointCoverage))
    expect(count, scenario).toBeGreaterThan(0)
})
