import { afterEach, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { testSessionMe } from '../../testSupport/authTestFixtures.js'
import type { EditorRequestReceipt, EditorWorkspaceFence } from '../gfs/editorAuthority.js'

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

const coverage = { currentRead: 0, staleRead: 0, retainedSave: 0, staleSave: 0, rotatedCurrent: 0 }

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
