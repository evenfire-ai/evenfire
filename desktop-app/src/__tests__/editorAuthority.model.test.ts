import { afterEach, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import { testSessionMe } from '../../testSupport/authTestFixtures.js'
import {
  type EditorProducerSaveMode,
  createEditorProducerComposition,
} from '../../testSupport/editorProducerComposition.js'
import { testSessionToken } from '../../testSupport/sessionTokens.js'
import { EditorCandidateController } from '../../ui/src/lib/editor/controller.js'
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
  getSessionState(): Promise<unknown>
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
/** Main's own `auth:getSessionState` snapshot, as the document owner receives it. */
type PublishedSession = Parameters<EditorDocumentOwner['publish']>[0]
type Real = {
  probe: Probe
  workspace: EditorWorkspaceFence
  scheduler: fc.Scheduler
  documentCurrent: boolean
  pending: Promise<unknown> | null
}

afterEach(async () => {
  vi.unstubAllGlobals()
  await cleanupNativeCommitTestHarness()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

const producerResourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'

/** Main's actual editor read outcome for one GFS producer file, through IPC and preload. */
async function producedEditorRead(text: string): Promise<EditorReadResult> {
  const composition = await createEditorProducerComposition({
    resourceId: producerResourceId,
    name: 'note.txt',
    text,
  })
  try {
    return await composition.bridge.editorRead({
      workspace: await composition.workspaceFence(),
      entryIncarnation: 'fixture-entry',
      requestId: crypto.randomUUID(),
      drive: 'main',
      resourceId: producerResourceId,
      uri: composition.uri,
      remainingMs: 10_000,
      wallCutoffMs: Date.now() + 10_000,
    })
  } finally {
    vi.unstubAllGlobals()
    await cleanupNativeCommitTestHarness()
  }
}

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
      real.probe.sessionToken = testSessionToken(`fixture-rotated-token-${model.tokenRevision + 1}`)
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
      probe.sessionToken = testSessionToken('fixture-token')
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
          }
        ) {
          await real.probe.withNativeAuthEnvironmentCommit(async () => {
            real.probe.me = testSessionMe({ teamId: 'team-b' })
            real.probe.sessionGeneration += 1
          })
          real.owner.publish(
            structuredClone(await real.probe.getSessionState()) as PublishedSession,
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
  const produced = await producedEditorRead('base')
  expect(produced).toMatchObject({ kind: 'content', text: 'base', version: 1 })

  await fc.assert(
    fc.asyncProperty(commands, fc.scheduler(), async (sequence, scheduler) => {
      const { service, runtimeConfig, restA } = await createNativeCommitTestHarness()
      const probe = service as unknown as Probe
      probe.sessionToken = testSessionToken('fixture-token')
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
      owner.publish(
        structuredClone(await probe.getSessionState()) as PublishedSession,
        owner.capture()
      )
      const slot = owner.getWorkspace()!
      const admitted = owner.admitReadEntry(
        slot.workspace.identity.workspaceIncarnation,
        slot.registry.begin()!,
        { drive: 'main', resourceId: producerResourceId },
        () => true,
        {
          read: async () => structuredClone(produced),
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

type RecoveryContent = { version: number; text: string }
type RecoveryPending = {
  recovery: boolean
  mode: EditorProducerSaveMode
  ifMatch: number
  text: string
  revision: number
  sequence: number
  teamChanged: boolean
}
/** Independent reference for the approved Save, recovery and observation contract. */
type RecoveryModel = {
  server: RecoveryContent
  base: RecoveryContent
  floor: number
  text: string
  revision: number
  restricted: boolean
  sequence: number
  concealed: boolean
  rejectedBasis: number | null
  uncertainIfMatch: number | null
  unknownReceipt: { ifMatch: number; text: string; revision: number } | null
  heldObservation: RecoveryContent | null
  result: unknown
  pending: RecoveryPending | null
  team: 'team-a' | 'team-b'
  edits: number
  externalWrites: number
}
type RecoveryReal = {
  composition: Awaited<ReturnType<typeof createEditorProducerComposition>>
  owner: EditorDocumentOwner
  entry: Extract<
    Awaited<ReturnType<EditorCandidateController['edit']>>,
    { kind: 'admitted' }
  >['entry']
  scheduler: fc.Scheduler
  heldReplace: ReturnType<typeof deferred<void>> | null
  watchSequence: number
}
type RecoveryCommand = fc.AsyncCommand<RecoveryModel, RecoveryReal>
const fastPoll = { interval: 1, timeout: 2_000 }
const saveBudgetMs = 10_000

const recoveryCoverage = {
  recoveryCleared: 0,
  recoveryStaleTuple: 0,
  recoveryNewerDenial: 0,
  recoveryConflict: 0,
  recoveryRefused: 0,
  recoveryUnknown: 0,
  ordinaryUnavailableWhileRestricted: 0,
  timeout: 0,
  lostResponse: 0,
  reconciledUnknown: 0,
  unknownWithoutReceipt: 0,
  watchDuringSave: 0,
  concealedSettlement: 0,
  discardWhileRestricted: 0,
}

/** Match the retained current observation against an exact unknown attempt. */
function reconcileRecoveryReceipt(model: RecoveryModel): boolean {
  const observed = model.heldObservation
  const receipt = model.unknownReceipt
  if (
    !model.concealed &&
    model.pending === null &&
    observed &&
    receipt &&
    receipt.revision === model.revision &&
    observed.version > receipt.ifMatch &&
    observed.version >= model.base.version &&
    observed.version === model.floor &&
    observed.text === receipt.text
  ) {
    model.base = { ...observed }
    model.unknownReceipt = null
    return true
  }
  return false
}

/** One coherent observation of the server under the approved draft rules. */
function observeRecoveryModel(model: RecoveryModel): boolean {
  const observed = { ...model.server }
  if (observed.version < model.floor) return false
  const previousBase = model.base
  model.floor = Math.max(model.floor, observed.version)
  if (observed.version > previousBase.version && observed.text === previousBase.text)
    model.base = observed
  model.heldObservation = observed
  const reconciled = reconcileRecoveryReceipt(model)
  if (model.uncertainIfMatch !== null && model.floor > model.uncertainIfMatch)
    model.uncertainIfMatch = null
  return reconciled
}

function expectRecoveryAligned(model: RecoveryModel, real: RecoveryReal): void {
  const reader = real.entry.value.reader
  expect(reader.writeRestrictionState()).toEqual({
    active: model.restricted,
    sequence: model.sequence,
  })
  expect(reader.hasActiveSave()).toBe(model.pending !== null)
  expect(reader.mayStillChange()).toBe(model.uncertainIfMatch !== null)
  expect(reader.hasUnresolvedText()).toBe(model.pending !== null || model.text !== model.base.text)
  if (model.concealed) {
    expect(reader.view()).toEqual({ kind: 'concealed' })
    expect(reader.saveResult()).toBeNull()
  } else {
    expect(reader.view()).toEqual({
      kind: 'visible',
      text: model.text,
      revision: model.revision,
      verifiedFloor: model.floor,
    })
    expect(reader.saveResult()).toEqual(model.pending ? 'saving' : model.result)
  }
  expect(real.composition.server.current()).toEqual(model.server)
}

async function readCurrentServer(real: RecoveryReal): Promise<void> {
  const reader = real.entry.value.reader
  await vi.waitFor(() => expect(reader.status()).not.toBe('loading'), fastPoll)
  expect(reader.status()).toBe('ready')
}

const recoveryEdit: RecoveryCommand = {
  check: model => !model.concealed && !model.restricted,
  async run(model, real) {
    const input = real.entry.value.reader.attachInput(
      () => true,
      () => 0
    )
    expect(input).not.toBeNull()
    const text = `accepted edit ${model.edits + 1}`
    expect(input!.accept(model.revision, text)).toBe(true)
    input!.dispose()
    model.edits += 1
    model.text = text
    model.revision += 1
    expectRecoveryAligned(model, real)
  },
  toString: () => 'accept a local edit',
}

const recoveryRestrict: RecoveryCommand = {
  check: () => true,
  async run(model, real) {
    expect(real.owner.restrictWriteResource(real.entry.workspaceId, real.entry.key)).toBe(true)
    await Promise.resolve()
    model.restricted = true
    model.sequence += 1
    expectRecoveryAligned(model, real)
  },
  toString: () => 'deliver an applicable write denial',
}

function recoverySave(
  intent: 'ordinary' | 'recovery',
  mode: EditorProducerSaveMode
): RecoveryCommand {
  return {
    check: model => model.pending === null,
    async run(model, real) {
      const reader = real.entry.value.reader
      const recovery = intent === 'recovery' && model.restricted
      const admitted =
        !model.concealed &&
        !(intent === 'ordinary' && model.restricted) &&
        (model.text !== model.base.text || recovery) &&
        model.floor <= model.base.version &&
        model.rejectedBasis !== model.base.version
      if (intent === 'ordinary' && model.restricted && !model.concealed)
        recoveryCoverage.ordinaryUnavailableWhileRestricted += 1
      real.composition.server.setSaveMode(mode)
      const timeout = mode === 'timeout'
      const held = timeout ? null : deferred<void>()
      real.heldReplace = held
      real.composition.server.setSaveGate(
        held ? () => real.scheduler.schedule(held.promise, `GFS receives ${mode} replace`) : null
      )
      const puts = () => real.composition.requests.filter(request => request.method === 'PUT')
      const before = puts().length
      // A timeout runs both real deadlines (renderer and Main) on a controlled
      // clock: host load cannot spend the budget before Main dispatches, and the
      // test then expires it explicitly. Nothing else runs while it is installed.
      if (timeout)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
      try {
        // The production App send: the trusted preload bridge with the captured workspace.
        const workspace = real.owner.getWorkspace()!.workspace.identity
        const started = reader.startSave({
          intent,
          budgetMs: saveBudgetMs,
          canSave: () => true,
          eligibilityRevision: () => 0,
          canAttribute: () => true,
          attributionRevision: () => 0,
          send: (snapshot, budget) =>
            real.composition.bridge.editorSave({
              workspace,
              entryIncarnation: real.entry.id,
              requestId: crypto.randomUUID(),
              drive: real.entry.key.drive,
              resourceId: real.entry.key.resourceId,
              ...budget,
              text: snapshot.text,
              codec: snapshot.codec,
              ifMatch: snapshot.ifMatch,
            }),
        })
        expect(started).toBe(admitted ? 'started' : 'unavailable')
        if (!admitted) {
          real.heldReplace = null
          expect(puts()).toHaveLength(before)
          expectRecoveryAligned(model, real)
          return
        }
        await vi.waitFor(
          () =>
            expect(
              puts(),
              'Main must dispatch the admitted conditional replace before its deadline'
            ).toHaveLength(before + 1),
          fastPoll
        )
        // Unknown and lost responses never advance the conditional basis.
        expect(puts().at(-1)!.ifMatch).toBe(model.base.version)
        model.unknownReceipt = null
        model.pending = {
          recovery,
          mode,
          ifMatch: model.base.version,
          text: model.text,
          revision: model.revision,
          sequence: model.sequence,
          teamChanged: false,
        }
        expectRecoveryAligned(model, real)
        if (timeout) {
          // The dispatched replace is still held; expire the shared budget now.
          expect(reader.hasActiveSave()).toBe(true)
          vi.advanceTimersByTime(saveBudgetMs + 1)
          await recoverySettle.run(model, real)
        }
      } finally {
        if (timeout) vi.useRealTimers()
      }
    },
    toString: () => `start ${intent} Save answered by ${mode}`,
  }
}

const recoverySettle: RecoveryCommand = {
  check: model => model.pending !== null,
  async run(model, real) {
    const pending = model.pending!
    const reader = real.entry.value.reader
    if (real.heldReplace) {
      real.heldReplace.resolve()
      await real.scheduler.waitAll()
    }
    await vi.waitFor(() => expect(reader.hasActiveSave()).toBe(false), fastPoll)
    real.heldReplace = null
    real.composition.server.setSaveGate(null)
    let outcome: 'saved' | 'conflict' | 'refused' | 'unknown'
    if (pending.mode === 'timeout') outcome = 'unknown'
    else if (pending.mode === 'denied') outcome = 'refused'
    else {
      const applied = pending.ifMatch === model.server.version
      if (applied) model.server = { version: pending.ifMatch + 1, text: pending.text }
      outcome = pending.mode === 'lost' ? 'unknown' : applied ? 'saved' : 'conflict'
    }
    model.pending = null
    if (model.concealed) recoveryCoverage.concealedSettlement += 1
    if (pending.mode === 'timeout') recoveryCoverage.timeout += 1
    if (pending.mode === 'lost') recoveryCoverage.lostResponse += 1
    if (outcome === 'saved') {
      const tupleCurrent = !pending.teamChanged
      const version = pending.ifMatch + 1
      model.base = { version, text: pending.text }
      model.floor = Math.max(model.floor, version)
      if (model.uncertainIfMatch !== null && version > model.uncertainIfMatch)
        model.uncertainIfMatch = null
      // The approved clear predicate: only a recovery Save whose Main tuple is
      // current, against the same still-active restriction it was admitted under.
      if (pending.recovery) {
        if (tupleCurrent && model.restricted && model.sequence === pending.sequence) {
          model.restricted = false
          recoveryCoverage.recoveryCleared += 1
        } else if (!tupleCurrent) recoveryCoverage.recoveryStaleTuple += 1
        else recoveryCoverage.recoveryNewerDenial += 1
      }
      model.result = { kind: 'saved', version, authorityTupleCurrent: tupleCurrent }
    } else {
      if (outcome === 'conflict') model.rejectedBasis = pending.ifMatch
      if (outcome === 'unknown') {
        if (model.floor <= pending.ifMatch)
          model.uncertainIfMatch = Math.max(model.uncertainIfMatch ?? -1, pending.ifMatch)
        model.unknownReceipt =
          model.revision === pending.revision
            ? { ifMatch: pending.ifMatch, text: pending.text, revision: pending.revision }
            : null
        if (reconcileRecoveryReceipt(model)) recoveryCoverage.reconciledUnknown += 1
      }
      if (pending.recovery && outcome === 'conflict') recoveryCoverage.recoveryConflict += 1
      if (pending.recovery && outcome === 'refused') recoveryCoverage.recoveryRefused += 1
      if (pending.recovery && outcome === 'unknown') recoveryCoverage.recoveryUnknown += 1
      model.result = { kind: outcome }
    }
    expectRecoveryAligned(model, real)
  },
  toString: () => 'settle the held Main Save outcome',
}

const recoveryWatch: RecoveryCommand = {
  check: model => !model.concealed,
  async run(model, real) {
    if (model.pending) recoveryCoverage.watchDuringSave += 1
    const receipt = model.unknownReceipt
    real.watchSequence += 1
    expect(
      real.owner.deliverWatch(
        real.entry.workspaceId,
        real.entry.id,
        real.entry.key,
        real.watchSequence
      )
    ).toBe(true)
    await readCurrentServer(real)
    if (observeRecoveryModel(model)) recoveryCoverage.reconciledUnknown += 1
    else if (receipt) recoveryCoverage.unknownWithoutReceipt += 1
    expectRecoveryAligned(model, real)
  },
  toString: () => 'deliver an applicable watch change',
}

const recoveryConceal: RecoveryCommand = {
  check: model => !model.concealed,
  async run(model, real) {
    expect(real.owner.purgeReadEntries(real.entry.workspaceId)).toBe(true)
    model.concealed = true
    model.heldObservation = null
    expectRecoveryAligned(model, real)
  },
  toString: () => 'fence the document on expiry',
}

const recoveryReveal: RecoveryCommand = {
  check: model => model.concealed,
  async run(model, real) {
    expect(real.owner.requestConcealedProof(real.entry.workspaceId, real.entry.id)).toBe('started')
    await readCurrentServer(real)
    model.concealed = false
    if (observeRecoveryModel(model)) recoveryCoverage.reconciledUnknown += 1
    expectRecoveryAligned(model, real)
  },
  toString: () => 'restore the concealed entry with fresh proof',
}

const recoveryDiscard: RecoveryCommand = {
  check: model => !model.concealed && model.pending === null,
  async run(model, real) {
    const reader = real.entry.value.reader
    const risk = reader.captureSaveRisk()
    expect(risk.requiresWarning).toBe(model.uncertainIfMatch !== null)
    expect(
      reader.discardVisibleDraft(
        risk.requiresWarning
          ? { riskRevision: risk.revision, warningAcknowledged: true }
          : undefined
      )
    ).toBe(true)
    if (model.restricted) recoveryCoverage.discardWhileRestricted += 1
    // Discard replaces text only; it never clears a write restriction.
    model.text = model.base.text
    model.revision += 1
    expectRecoveryAligned(model, real)
  },
  toString: () => 'discard the visible draft',
}

const recoveryTeamChange: RecoveryCommand = {
  check: () => true,
  async run(model, real) {
    const team = model.team === 'team-a' ? 'team-b' : 'team-a'
    const state = real.composition.state
    await state.withNativeAuthEnvironmentCommit(async () => {
      state.me = testSessionMe({ teamId: team })
      state.sessionGeneration += 1
    })
    real.owner.publish((await real.composition.session()) as PublishedSession, real.owner.capture())
    model.team = team
    if (model.pending) model.pending.teamChanged = true
    expectRecoveryAligned(model, real)
  },
  toString: () => 'commit another Main team and publish it',
}

const recoveryExternalWrite: RecoveryCommand = {
  check: model => model.externalWrites < 2,
  async run(model, real) {
    model.externalWrites += 1
    const text = `external write ${model.externalWrites}`
    real.composition.server.externalWrite(text)
    model.server = { version: model.server.version + 1, text }
    expectRecoveryAligned(model, real)
  },
  toString: () => 'another client replaces the file',
}

it('models recovery Save authority, Save uncertainty and observation fences through Main', async () => {
  const commands = fc.commands(
    [
      recoveryEdit,
      recoveryRestrict,
      recoveryRestrict,
      recoverySave('recovery', 'apply'),
      recoverySave('recovery', 'apply'),
      recoverySave('recovery', 'denied'),
      recoverySave('recovery', 'lost'),
      recoverySave('recovery', 'timeout'),
      recoverySave('ordinary', 'apply'),
      recoverySave('ordinary', 'lost'),
      recoverySettle,
      recoverySettle,
      recoverySettle,
      recoverySettle,
      recoveryWatch,
      recoveryWatch,
      recoveryWatch,
      recoveryConceal,
      recoveryReveal,
      recoveryDiscard,
      recoveryTeamChange,
      recoveryTeamChange,
      recoveryExternalWrite,
    ].map(command => fc.constant(command)),
    { maxCommands: 16, size: 'max' }
  )
  // One Main/IPC/preload composition serves every run; each run starts a new
  // renderer document owner against restored storage and the original team.
  const composition = await createEditorProducerComposition({
    resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    name: 'note.md',
    text: 'base',
  })
  await fc.assert(
    fc.asyncProperty(commands, fc.scheduler(), async (sequence, scheduler) => {
      composition.server.reset()
      if (composition.state.me.teamId !== 'team-a')
        await composition.state.withNativeAuthEnvironmentCommit(async () => {
          composition.state.me = testSessionMe({ teamId: 'team-a' })
          composition.state.sessionGeneration += 1
        })
      const owner = new EditorDocumentOwner()
      try {
        owner.publish((await composition.session()) as PublishedSession, owner.capture())
        const edited = await new EditorCandidateController(owner, composition.bridge).edit({
          uri: composition.uri,
          isIntentCurrent: () => true,
          canRead: () => true,
          canExpose: () => true,
        })
        if (edited.kind !== 'admitted') throw new Error(`expected admission, got ${edited.kind}`)
        expect(owner.commitAttachment(edited.claim, () => true)).toBe(true)
        const real: RecoveryReal = {
          composition,
          owner,
          entry: edited.entry,
          scheduler,
          heldReplace: null,
          watchSequence: 0,
        }
        await readCurrentServer(real)
        const model: RecoveryModel = {
          server: { version: 1, text: 'base' },
          base: { version: 1, text: 'base' },
          floor: 1,
          text: 'base',
          revision: 0,
          restricted: false,
          sequence: 0,
          concealed: false,
          rejectedBasis: null,
          uncertainIfMatch: null,
          unknownReceipt: null,
          heldObservation: null,
          result: null,
          pending: null,
          team: 'team-a',
          edits: 0,
          externalWrites: 0,
        }
        expectRecoveryAligned(model, real)
        await fc.asyncModelRun(() => ({ model, real }), sequence)
        if (model.pending) await recoverySettle.run(model, real)
      } finally {
        vi.useRealTimers()
        await scheduler.waitAll()
        owner.destroy()
      }
    }),
    { numRuns: 600, seed: 1813504 }
  )
  for (const [scenario, count] of Object.entries(recoveryCoverage))
    expect(count, scenario).toBeGreaterThan(0)
})
