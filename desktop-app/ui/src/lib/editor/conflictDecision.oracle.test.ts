import { afterEach, expect, it, vi } from 'vitest'
import fc, { type AsyncCommand, type Scheduler } from 'fast-check'
import type { EditorReadResult } from '../../../../src/gfs/editorOutcome'
import { EditorEntryReadOwner } from './entry'

type DecisionModel = {
  authority: number
  receipts: Array<{ authority: number; text: string; version: number; revision: number }>
  text: string
  revision: number
  choice: boolean
  resolved: boolean
}

type DecisionReal = {
  owner: EditorEntryReadOwner
  authority: { revision: number }
  receipts: object[]
  scheduler: Scheduler
  outcomes: Set<string>
}

const content = (text: string, version: number): EditorReadResult => ({
  kind: 'content',
  text,
  version,
  bytes: new TextEncoder().encode(text),
  codec: { bom: false, newline: 'lf' },
  resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
})

const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

class ProjectDecision implements AsyncCommand<DecisionModel, DecisionReal> {
  check = (model: Readonly<DecisionModel>) => !model.resolved && model.receipts.length < 4

  async run(model: DecisionModel, real: DecisionReal) {
    real.owner.setConflictDecisionOpen(true)
    const receipt = real.owner.captureConflictDecision(() => real.authority.revision)
    expect(receipt).toBeTruthy()
    real.receipts.push(receipt!)
    real.outcomes.add('projection')
    model.receipts.push({
      authority: model.authority,
      text: 'server version 2',
      version: 2,
      revision: model.revision,
    })
  }

  toString = () => 'project the current conflict decision'
}

class AdvanceAuthority implements AsyncCommand<DecisionModel, DecisionReal> {
  check = (model: Readonly<DecisionModel>) => !model.resolved && model.receipts.length > 0

  async run(model: DecisionModel, real: DecisionReal) {
    const changed = real.scheduler.schedule(
      Promise.resolve().then(() => {
        real.authority.revision += 1
      }),
      'authority revision advances'
    )
    await real.scheduler.waitOne()
    await changed
    model.authority += 1
    real.outcomes.add('authority-change')
  }

  toString = () => 'advance only the current authority revision'
}

class ActivateDecision implements AsyncCommand<DecisionModel, DecisionReal> {
  constructor(
    readonly action: 'continue' | 'reload',
    readonly useNewestReceipt: boolean
  ) {}

  check = (model: Readonly<DecisionModel>) => !model.resolved && model.receipts.length > 0

  async run(model: DecisionModel, real: DecisionReal) {
    const index = this.useNewestReceipt ? model.receipts.length - 1 : 0
    const [expected] = model.receipts.splice(index, 1)
    const [receipt] = real.receipts.splice(index, 1)
    const current = model.authority === expected!.authority && expected!.version === 2
    const dispatched = real.scheduler.schedule(
      Promise.resolve().then(() =>
        this.action === 'continue'
          ? real.owner.continueObserved(receipt!, () => true)
          : real.owner.reloadObservedDecision(receipt!, () => true)
      ),
      `${this.action} receipt activation`
    )
    await real.scheduler.waitOne()
    const accepted = await dispatched
    expect(accepted).toBe(current)
    real.outcomes.add(`${this.action}:${current ? 'accepted' : 'rejected'}`)
    if (current) {
      model.resolved = true
      if (this.action === 'continue') model.choice = true
      else {
        model.text = expected!.text
        model.revision += 1
      }
    }
    expect(real.owner.view()).toMatchObject({
      kind: 'visible',
      text: model.text,
      revision: model.revision,
    })
    expect(real.owner.hasConflictChoice()).toBe(model.choice)
  }

  toString = () => `${this.action} ${this.useNewestReceipt ? 'newest' : 'oldest'} displayed receipt`
}

afterEach(() => {
  vi.restoreAllMocks()
})

it('matches an independent displayed-decision oracle across generated scheduler orders', async () => {
  const outcomes = new Set<string>()
  const commands = fc.commands(
    [
      fc.constant(new ProjectDecision()),
      fc.constant(new AdvanceAuthority()),
      fc.constant(new ActivateDecision('continue', false)),
      fc.constant(new ActivateDecision('continue', true)),
      fc.constant(new ActivateDecision('reload', false)),
      fc.constant(new ActivateDecision('reload', true)),
    ],
    { maxCommands: 12 }
  )

  await fc.assert(
    fc.asyncProperty(fc.scheduler(), commands, async (scheduler, generated) => {
      const authority = { revision: 0 }
      const read = vi
        .fn()
        .mockResolvedValueOnce(content('base version 1', 1))
        .mockResolvedValueOnce(content('server version 2', 2))
      const owner = new EditorEntryReadOwner({
        read,
        isCurrent: () => true,
        canRead: () => true,
        canExpose: () => true,
        accepts: () => true,
        onSessionExpired: () => {},
      })
      const real: DecisionReal = { owner, authority, receipts: [], scheduler, outcomes }
      const model: DecisionModel = {
        authority: 0,
        receipts: [],
        text: 'local draft',
        revision: 1,
        choice: false,
        resolved: false,
      }
      try {
        owner.start()
        await flush()
        expect(
          owner
            .attachInput(
              () => true,
              () => authority.revision
            )!
            .accept(0, model.text)
        ).toBe(true)
        owner.startReload()
        await flush()
        expect(owner.view()).toMatchObject({
          kind: 'visible',
          text: model.text,
          revision: model.revision,
        })
        await fc.asyncModelRun(() => ({ model, real }), generated)
      } finally {
        owner.dispose()
      }
    }),
    { numRuns: 100, seed: 1291813 }
  )
  expect(outcomes).toEqual(
    new Set([
      'projection',
      'authority-change',
      'continue:accepted',
      'continue:rejected',
      'reload:accepted',
      'reload:rejected',
    ])
  )
})
