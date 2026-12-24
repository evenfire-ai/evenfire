/**
 * The Modes and channels card's save, `saveSettings` (spec §6.9 steps 2–14),
 * named after the spec §7 PR B rows it settles (U-tests, each with its row),
 * the plan's C1 and its review focus items (RF).
 *
 * Only `fetch` is replaced, by the fake control-api with the version rule on
 * (control-api since spec §6.8), so the real `getHost`, `apiSend` and
 * in-flight GET map run (spec A6). The protocol's clock is a virtual one: no
 * test waits for a real timeout. Protocol rows are asserted on the outcome,
 * the fake's stored Host and its log; the card maps each outcome to its
 * message on screen.
 *
 * Every save starts from the card's base as the fake stores the Host when the
 * test begins (Edit), with that Host's own `metadata.generation`, no switch
 * run in this tab, and every line the dialog shows for the base and the draft
 * confirmed, unless the test says otherwise.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { HOST_RELOAD_TO_SAVE_MESSAGE } from '@constants/hostDetails'
import {
  type VirtualClock,
  createVirtualClock,
  seededRandom,
} from '../../test/fixtures/approvalClock'
import {
  FOO_PATH,
  createSectionFake,
  reads,
  resetSectionTestState,
  writes,
} from '../../test/fixtures/approvalSection'
import type { FakeControlApi, FakeLogEntry, HostObject } from '../../test/fixtures/fakeControlApi'
import { AuthExpiredError, setGlobalAuthErrorHandler } from '../api'
import { approvalBlockOf, cardSettingsOf } from '../approvalEffective'
import {
  type CardLooseningLine,
  cardLinesConfirmed,
  cardLooseningLines,
} from '../approvalLoosening'
import {
  type CardPolicyChoice,
  type SettingsBase,
  type SettingsDraft,
  type SettingsSaveInput,
  type SettingsSaveOutcome,
  type SwitchMark,
  type ToolsSaveInput,
  __resetHostApprovalSaveForTests,
  __setApprovalClockForTests,
  buildSettingsBlock,
  draftSettings,
  isSettingManual,
  raisingSavesInFlight,
  saveSettings,
  saveTools,
  setManualNow,
  switchRunsStarted,
  waitForRaisingSaves,
} from '../hostApprovalSave'

// clerumErrorHandler's production 500, which it answers for any unexpected
// error (control-api/test/fixtures/wire, recorded on a /detail read).
const CONTROL_API_500 = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../control-api/test/fixtures/wire/host-detail-500.wire.json'),
    'utf8'
  )
) as { status: number; body: unknown }

// Spec §6.4 steps 8 and 13, which the card's steps 8 and 13 reuse, verbatim.
const GAVE_UP = 'The agent kept changing while saving. Try again.'
const MAYBE = 'The save may not have applied. Reload to check.'

/** No "Set to Manual now" ran in this tab at Save or since. */
const NO_SWITCH_RUN: SwitchMark = { runningAtSave: false, startedAtSave: 0 }

/** The card's base as it takes agent `foo` from the fake's store now (Edit). */
function baseOf(fake: FakeControlApi): SettingsBase {
  const stored = fake.stored('foo')
  const block = approvalBlockOf(stored)
  return { block, blockExists: block !== undefined, generation: stored.metadata.generation }
}

/**
 * The draft the card opens with on `base`, as it shows the settings, changed
 * by `change`. On an agent with no block the admin must choose a policy:
 * `policy` stands for that choice.
 */
function draftFrom(
  base: SettingsBase,
  change: (draft: SettingsDraft) => void = () => {},
  policy?: CardPolicyChoice
): SettingsDraft {
  const shown = cardSettingsOf(base.block)
  const shownPolicy = shown.policy === 'open' ? 'channel_users' : shown.policy
  if (typeof shownPolicy !== 'string') throw new Error('test bases hold a known policy')
  const draft: SettingsDraft = {
    highestMode: shown.highestMode,
    policy: policy ?? shownPolicy,
    channels: structuredClone(shown.channels),
  }
  change(draft)
  return draft
}

/** The lines the card's dialog shows before Save: from its base to the block of its draft. */
function dialogLines(base: SettingsBase, draft: SettingsDraft): CardLooseningLine[] {
  return cardLooseningLines({
    before: base.blockExists ? base.block : undefined,
    after: buildSettingsBlock(base.block, base, draft),
  })
}

/** A card save of `draft` on `base`, with the dialog's lines confirmed. */
function cardSave(
  base: SettingsBase,
  draft: SettingsDraft,
  overrides: Partial<SettingsSaveInput> = {}
): SettingsSaveInput {
  return {
    host: 'foo',
    base,
    draft,
    confirmedLines: dialogLines(base, draft),
    switchMark: NO_SWITCH_RUN,
    ...overrides,
  }
}

/** The per-tool section's first save on an inheriting agent, "Nobody (Desktop only)" chosen. */
function toolsFirstSave(): ToolsSaveInput {
  return {
    host: 'foo',
    base: undefined,
    baseInherited: true,
    draftTools: { system_info: true },
    firstSavePolicy: 'cli_only',
    confirmedItems: [],
  }
}

function storedApproval(fake: FakeControlApi): unknown {
  return fake.stored('foo').spec.approval
}

/** The `spec.approval` a logged PUT sent. */
function sentApproval(entry: FakeLogEntry): unknown {
  return (entry.body as { spec: Record<string, unknown> }).spec.approval
}

/** The `spec.approval` of the Host a logged read answered. */
function approvalRead(entry: FakeLogEntry): unknown {
  return (entry.response?.body as HostObject).spec.approval
}

/** The other writer's `spec.approval` block, whose keys a test sets in place. */
function approvalOf(spec: Record<string, unknown>): Record<string, unknown> {
  return spec.approval as Record<string, unknown>
}

function track<T>(promise: Promise<T>): { promise: Promise<T>; settled: boolean } {
  const state = { promise, settled: false }
  promise.then(
    () => (state.settled = true),
    () => (state.settled = true)
  )
  return state
}

/** Lets every request the last step started reach its next hold. */
async function flush(): Promise<void> {
  await new Promise(done => setTimeout(done, 0))
}

let clock: VirtualClock

beforeEach(() => {
  resetSectionTestState()
  clock = createVirtualClock()
  __setApprovalClockForTests(clock, seededRandom(9))
})

afterEach(() => {
  resetSectionTestState()
  setGlobalAuthErrorHandler(() => {})
  vi.unstubAllGlobals()
})

describe('Modes and channels save (spec §6.9)', () => {
  describe('base check, on every attempt (D3)', () => {
    it('U1a (B1a) a ceiling another tab lowered between the read and the PUT stops the retry with a conflict', async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      const draft = draftFrom(base, d => {
        d.highestMode = 'allow_all'
      })
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const saving = saveSettings(cardSave(base, draft))
      await put.arrived
      // F3: "Set to Manual now" from another tab or admin, so this tab's
      // switch-run count does not move.
      fake.writeExternal('foo', spec => {
        approvalOf(spec).modeCeiling = 'manual'
      })
      put.deliverNow()
      const outcome = await saving

      expect(outcome).toEqual({ kind: 'conflict' })
      expect(
        writes(fake).map(entry => entry.response?.status),
        'one card PUT'
      ).toEqual([409])
      expect(reads(fake), "the save's read and its retry's read").toHaveLength(2)
      expect(approvalRead(reads(fake)[1]), 'the retry reads Manual').toEqual({
        modeCeiling: 'manual',
      })
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it('U5 (B2) a channel switch another writer turned off since Edit stops the save, though the ceiling is unchanged', async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      fake.writeExternal('foo', spec => {
        approvalOf(spec).channels = { telegram: { allowModeChange: false } }
      })
      const outcome = await saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'manual'
          })
        )
      )

      expect(outcome).toEqual({ kind: 'conflict' })
      expect(reads(fake), "the save's own read").toHaveLength(1)
      expect(writes(fake), 'PUTs').toEqual([])
      expect(storedApproval(fake)).toEqual({
        modeCeiling: 'auto',
        channels: { telegram: { allowModeChange: false } },
      })
    })

    it('U5 partner: a switch changed and set back since Edit is unchanged, and a save that raises nothing lands', async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      fake.writeExternal('foo', spec => {
        approvalOf(spec).channels = { slack: { allowModeChange: false } }
      })
      fake.writeExternal('foo', spec => {
        approvalOf(spec).channels = { slack: { allowModeChange: true } }
      })
      const draft = draftFrom(base, d => {
        d.highestMode = 'manual'
      })
      expect(dialogLines(base, draft), 'the draft raises nothing').toEqual([])
      const outcome = await saveSettings(cardSave(base, draft))

      expect(outcome).toEqual({
        kind: 'saved',
        stored: fake.stored('foo'),
        via: 'response',
        warnings: [],
      })
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([200])
      expect(storedApproval(fake)).toEqual({
        modeCeiling: 'manual',
        channels: { slack: { allowModeChange: true } },
      })
    })

    it('U5e (B2) settings another writer already stored as the draft count as saved, with no PUT', async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      fake.writeExternal('foo', spec => {
        approvalOf(spec).modeCeiling = 'manual'
      })
      const outcome = await saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'manual'
          })
        )
      )

      expect(outcome).toEqual({
        kind: 'saved',
        stored: fake.stored('foo'),
        via: 'reread',
        warnings: [],
      })
      expect(reads(fake), "the save's own read").toHaveLength(1)
      expect(writes(fake), 'PUTs').toEqual([])
    })

    it('U9 (B5) a card setting changed between the dialog and the write stops at the base check, not with a new dialog', async () => {
      const fake = createSectionFake({ modeCeiling: 'manual' })
      const base = baseOf(fake)
      const input = cardSave(
        base,
        draftFrom(base, d => {
          d.highestMode = 'auto'
        })
      )
      expect(input.confirmedLines, 'the dialog confirmed the raise').not.toEqual([])
      // After the dialog another writer turns email's switch on.
      fake.writeExternal('foo', spec => {
        approvalOf(spec).channels = { email: { allowModeChange: true } }
      })
      const fresh = approvalBlockOf(fake.stored('foo'))
      const linesAtWrite = cardLooseningLines({
        before: fresh,
        after: buildSettingsBlock(fresh, base, input.draft),
      })
      // Step 6 would list a line the admin did not confirm (email rises to Auto).
      expect(cardLinesConfirmed(input.confirmedLines, linesAtWrite)).toBe(false)
      const outcome = await saveSettings(input)

      expect(outcome).toEqual({ kind: 'conflict' })
      expect(reads(fake), "the save's own read").toHaveLength(1)
      expect(writes(fake), 'PUTs').toEqual([])
    })

    it('U16 (B13) of two saves from the same base, the second gets 409 and then stops with a conflict', async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      const firstPut = fake.hold({ method: 'PUT', path: FOO_PATH, nth: 1 })
      const secondPut = fake.hold({ method: 'PUT', path: FOO_PATH, nth: 2 })
      const first = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'manual'
          })
        )
      )
      await firstPut.arrived
      const second = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.channels.slack.allowModeChange = false
          })
        )
      )
      await secondPut.arrived
      firstPut.deliverNow()
      expect(await first).toMatchObject({ kind: 'saved', via: 'response' })
      secondPut.deliverNow()

      expect(await second).toEqual({ kind: 'conflict' })
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([200, 409])
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it('U16 partner: when the second draft equals the first, the second ends saved from its read', async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      const draft = draftFrom(base, d => {
        d.highestMode = 'manual'
      })
      const firstPut = fake.hold({ method: 'PUT', path: FOO_PATH, nth: 1 })
      const secondPut = fake.hold({ method: 'PUT', path: FOO_PATH, nth: 2 })
      const first = saveSettings(cardSave(base, draft))
      await firstPut.arrived
      const second = saveSettings(cardSave(base, structuredClone(draft)))
      await secondPut.arrived
      firstPut.deliverNow()
      await first
      secondPut.deliverNow()

      expect(await second).toEqual({
        kind: 'saved',
        stored: fake.stored('foo'),
        via: 'reread',
        warnings: [],
      })
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([200, 409])
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })
  })

  describe('raise guard and the switch check, steps 6 and 7 (D3g, D5s)', () => {
    it("U1b (B1a) over a base of Manual, a raise whose PUT met another tab's raise and switch stops at the raise guard, with no second PUT", async () => {
      const fake = createSectionFake({ modeCeiling: 'manual' })
      const base = baseOf(fake)
      const draft = draftFrom(base, d => {
        d.highestMode = 'auto'
      })
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const saving = saveSettings(cardSave(base, draft))
      await put.arrived
      // F3 after F5a: another tab raises the ceiling, then its "Set to Manual
      // now" brings it back, so this tab's switch-run count does not move.
      fake.writeExternal('foo', spec => {
        approvalOf(spec).modeCeiling = 'allow_all'
      })
      fake.writeExternal('foo', spec => {
        approvalOf(spec).modeCeiling = 'manual'
      })
      const { generation } = fake.stored('foo').metadata
      expect(generation, 'two spec writes since Edit').toBe(Number(base.generation) + 2)
      put.deliverNow()
      const outcome = await saving

      expect(outcome).toEqual({ kind: 'generation_moved', generation })
      expect(
        writes(fake).map(entry => entry.response?.status),
        'one card PUT'
      ).toEqual([409])
      expect(reads(fake), "the save's read and its retry's read").toHaveLength(2)
      expect(approvalRead(reads(fake)[1]), 'the retry reads Manual, as the base showed').toEqual({
        modeCeiling: 'manual',
      })
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it('guard step test (D3g, for U25): a raise after a spec change outside the card stops with the fresh generation and no PUT; from that generation it lands', async () => {
      const fake = createSectionFake({ modeCeiling: 'manual' })
      const base = baseOf(fake)
      // F21: a change of `spec` outside the card's settings, after Edit.
      fake.writeExternal('foo', spec => {
        spec.contextRef = 'ctx-b'
      })
      const moved = fake.stored('foo').metadata.generation
      expect(moved, 'the generation moved').not.toBe(base.generation)
      const input = cardSave(
        base,
        draftFrom(base, d => {
          d.highestMode = 'auto'
        })
      )
      expect(input.confirmedLines, 'the draft raises').not.toEqual([])
      const stopped = await saveSettings(input)

      expect(stopped).toEqual({ kind: 'generation_moved', generation: moved })
      expect(reads(fake), "the save's own read, and no retry").toHaveLength(1)
      expect(writes(fake), 'PUTs').toEqual([])
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })

      // The card takes that generation as its base generation; the admin
      // confirms the dialog again.
      const saved = await saveSettings({ ...input, base: { ...base, generation: moved } })

      expect(saved).toEqual({
        kind: 'saved',
        stored: fake.stored('foo'),
        via: 'response',
        warnings: [],
      })
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([200])
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'auto' })
      expect(fake.stored('foo').spec.contextRef, "the other writer's change, kept").toBe('ctx-b')
    })

    it('guard step test partner: after the same change, a save that raises nothing lands at once', async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      fake.writeExternal('foo', spec => {
        spec.contextRef = 'ctx-b'
      })
      expect(fake.stored('foo').metadata.generation, 'the generation moved').not.toBe(
        base.generation
      )
      const draft = draftFrom(base, d => {
        d.highestMode = 'manual'
      })
      expect(dialogLines(base, draft), 'the draft raises nothing').toEqual([])
      const outcome = await saveSettings(cardSave(base, draft))

      expect(outcome).toEqual({
        kind: 'saved',
        stored: fake.stored('foo'),
        via: 'response',
        warnings: [],
      })
      expect(reads(fake), "the save's own read").toHaveLength(1)
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([200])
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it("D5s step test (B1f, for U24): a switch run of this tab that starts after the first PUT's 409 stops the raise before its next PUT", async () => {
      const fake = createSectionFake({ modeCeiling: 'manual' })
      const base = baseOf(fake)
      const firstPut = fake.hold({ method: 'PUT', path: FOO_PATH })
      const retryRead = fake.hold({ method: 'GET', path: FOO_PATH, nth: 2 })
      const saving = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'auto'
          }),
          { switchMark: NO_SWITCH_RUN }
        )
      )
      await firstPut.arrived
      // A status write: the PUT meets a 409, and the generation stays.
      fake.bumpVersion('foo', 'status')
      firstPut.deliverNow()
      await retryRead.arrived
      // "Set to Manual now" in this tab, after the 409 and before the retry's
      // PUT. It reads Manual and writes nothing.
      const runStartedAfter = fake.log.length
      expect(await setManualNow('foo')).toMatchObject({ kind: 'already' })
      retryRead.deliverNow()
      const outcome = await saving

      expect(outcome).toEqual({ kind: 'switch_ran' })
      expect(
        writes(fake).map(entry => entry.response?.status),
        "the card's one PUT"
      ).toEqual([409])
      expect(
        fake.log.filter(entry => entry.kind === 'write' && entry.seq > runStartedAfter),
        'PUTs after the run started'
      ).toEqual([])
      expect(reads(fake), "the save's read, its retry's read and the run's read").toHaveLength(3)
      expect(
        (reads(fake)[1].response?.body as HostObject).metadata.generation,
        "the retry's generation: the raise guard passed"
      ).toBe(base.generation)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it('D5s step test (B1f): a switch run going in this tab when Save was pressed stops a raise with no PUT; a save that raises nothing still PUTs', async () => {
      const fake = createSectionFake({ modeCeiling: 'manual' })
      const base = baseOf(fake)
      // The run's read is held, so the run is still going at Save.
      const switchRead = fake.hold({ method: 'GET', path: FOO_PATH })
      const run = setManualNow('foo')
      await switchRead.arrived
      const switchMark: SwitchMark = {
        runningAtSave: isSettingManual('foo'),
        startedAtSave: switchRunsStarted('foo'),
      }
      expect(switchMark, 'Save, while the run goes').toEqual({
        runningAtSave: true,
        startedAtSave: 1,
      })
      const raise = await saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'auto'
          }),
          { switchMark }
        )
      )

      expect(raise).toEqual({ kind: 'switch_ran' })
      expect(reads(fake), "the run's read and the save's read").toHaveLength(2)
      expect(writes(fake), 'PUTs').toEqual([])

      // Partner: the same mark does not stop a save that raises nothing.
      const lower = await saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.channels.slack.allowModeChange = false
          }),
          { switchMark }
        )
      )

      expect(lower).toMatchObject({ kind: 'saved', via: 'response' })
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([200])
      expect(storedApproval(fake)).toEqual({
        modeCeiling: 'manual',
        channels: { slack: { allowModeChange: false } },
      })
      switchRead.deliverNow()
      expect(await run, 'the run read Manual').toMatchObject({ kind: 'already' })
    })

    it('in-flight count (§6.3 B1): a raise counts from its PUT until the answer; waits time out at their deadline on the clock, or settle at 0', async () => {
      const fake = createSectionFake({ modeCeiling: 'manual' })
      const base = baseOf(fake)
      // Off 0, so a deadline on the clock differs from a delay.
      clock.advance(1_000)
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const saving = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'auto'
          })
        )
      )
      await put.arrived
      expect(raisingSavesInFlight('foo'), 'while the PUT is held').toBe(1)
      expect(raisingSavesInFlight('bar'), 'another agent').toBe(0)
      const atDeadline = track(waitForRaisingSaves('foo', clock, clock.now()))
      await flush()
      expect(atDeadline.settled, 'a wait at its deadline ends at once').toBe(true)
      expect(await atDeadline.promise).toBe('timeout')
      const timingOut = track(waitForRaisingSaves('foo', clock, 3_000))
      clock.advance(1_999)
      await flush()
      expect(timingOut.settled, 'before its deadline').toBe(false)
      clock.advance(1)
      expect(await timingOut.promise).toBe('timeout')
      const waiting = track(waitForRaisingSaves('foo', clock, clock.now() + 20_000))
      await flush()
      expect(waiting.settled, 'while the PUT is held').toBe(false)
      put.deliverNow()
      const outcome = await saving

      expect(outcome).toMatchObject({ kind: 'saved', via: 'response' })
      expect(raisingSavesInFlight('foo'), 'after the answer').toBe(0)
      expect(await waiting.promise).toBe('settled')
      expect(clock.pending(), "timers left: the wait's own was cleared").toBe(0)
      expect(await waitForRaisingSaves('foo', clock, clock.now()), 'none in flight').toBe('settled')
    })

    it('in-flight count: after a PUT with no answer, the raise counts until its step-13 re-read settles, and a wait then settles', async () => {
      const fake = createSectionFake({ modeCeiling: 'manual' })
      const base = baseOf(fake)
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const reread = fake.hold({ method: 'GET', path: FOO_PATH, nth: 2 })
      const saving = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'auto'
          })
        )
      )
      await put.arrived
      const waiting = track(waitForRaisingSaves('foo', clock, clock.now() + 20_000))
      // control-api never applies it, and no answer comes: the 10 s timer ends it.
      put.hang()
      clock.advance(10_000)
      await reread.arrived
      expect(raisingSavesInFlight('foo'), 'while the re-read is held').toBe(1)
      await flush()
      expect(waiting.settled, 'while the re-read is held').toBe(false)
      reread.deliverNow()
      const outcome = await saving

      expect(outcome).toEqual({ kind: 'maybe', message: MAYBE })
      expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([[false, false]])
      expect(raisingSavesInFlight('foo'), 'after the re-read').toBe(0)
      expect(await waiting.promise).toBe('settled')
    })

    it("in-flight count: after control-api's 500 on the PUT, the raise counts until its step-13 re-read settles (Task 10 review)", async () => {
      // Step 13 treats a 5xx like no answer: the write may have landed, so
      // the switch must still wait for the save through its re-read.
      const fake = createSectionFake({ modeCeiling: 'manual' })
      const base = baseOf(fake)
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const reread = fake.hold({ method: 'GET', path: FOO_PATH, nth: 2 })
      const saving = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'auto'
          })
        )
      )
      await put.arrived
      const waiting = track(waitForRaisingSaves('foo', clock, clock.now() + 20_000))
      put.respondWith(CONTROL_API_500.status, CONTROL_API_500.body)
      await reread.arrived
      expect(writes(fake).map(entry => [entry.delivered, entry.response?.status])).toEqual([
        [true, 500],
      ])
      expect(raisingSavesInFlight('foo'), 'while the re-read is held').toBe(1)
      await flush()
      expect(waiting.settled, 'while the re-read is held').toBe(false)
      reread.deliverNow()
      const outcome = await saving

      expect(outcome).toEqual({ kind: 'maybe', message: MAYBE })
      expect(raisingSavesInFlight('foo'), 'after the re-read').toBe(0)
      expect(await waiting.promise).toBe('settled')
    })

    it('in-flight count partner: a save that raises nothing never counts', async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const saving = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'manual'
          })
        )
      )
      await put.arrived
      expect(raisingSavesInFlight('foo'), 'while its PUT is held').toBe(0)
      put.deliverNow()

      expect(await saving).toMatchObject({ kind: 'saved', via: 'response' })
      expect(raisingSavesInFlight('foo')).toBe(0)
    })

    it.each([['the fresh read'], ['the base']])(
      'generation missing: a raise with no metadata.generation on %s ends with the reload message and no PUT; with both, equal, it lands',
      async side => {
        const fake = createSectionFake({ modeCeiling: 'manual' })
        const base = baseOf(fake)
        const draft = draftFrom(base, d => {
          d.highestMode = 'auto'
        })
        const input = cardSave(base, draft)
        if (side === 'the base') {
          input.base = { ...base, generation: undefined }
        } else {
          // The Host the fake answers, without its generation (the fake
          // always stamps one; the apiserver always sends one).
          const read = fake.hold({ method: 'GET', path: FOO_PATH })
          const answer = fake.stored('foo')
          delete answer.metadata.generation
          void read.arrived.then(() => read.respondWith(200, answer))
        }
        const stopped = await saveSettings(input)

        expect(stopped).toEqual({ kind: 'error', message: HOST_RELOAD_TO_SAVE_MESSAGE })
        expect(reads(fake), "the save's own read").toHaveLength(1)
        expect(writes(fake), 'PUTs').toEqual([])

        const saved = await saveSettings(cardSave(base, draft))

        expect(saved).toMatchObject({ kind: 'saved', via: 'response' })
        expect(storedApproval(fake)).toEqual({ modeCeiling: 'auto' })
      }
    )

    it('reconfirm (A5 note on B5, hardening): a raising draft with no confirmed lines ends reconfirm with the lines and no PUT', async () => {
      const fake = createSectionFake({ modeCeiling: 'manual' })
      const base = baseOf(fake)
      const draft = draftFrom(base, d => {
        d.highestMode = 'allow_all'
      })
      const lines = dialogLines(base, draft)
      expect(lines, 'the draft raises').not.toEqual([])
      const outcome = await saveSettings(cardSave(base, draft, { confirmedLines: [] }))

      // The pair the lines were computed from, for the dialog's cells.
      expect(outcome).toEqual({
        kind: 'reconfirm',
        lines,
        before: base.block,
        after: buildSettingsBlock(base.block, base, draft),
      })
      expect(reads(fake), "the save's own read").toHaveLength(1)
      expect(writes(fake), 'PUTs').toEqual([])
    })

    it('switchRunsStarted counts runs, not joined calls, and the test reset clears both counts', async () => {
      const fake = createSectionFake({ modeCeiling: 'manual' })
      const switchRead = fake.hold({ method: 'GET', path: FOO_PATH })
      const first = setManualNow('foo')
      expect(setManualNow('foo'), 'a second call joins the run').toBe(first)
      expect(switchRunsStarted('foo'), 'one run, two calls').toBe(1)
      expect(switchRunsStarted('bar'), 'another agent').toBe(0)
      await switchRead.arrived
      switchRead.deliverNow()
      expect(await first).toMatchObject({ kind: 'already' })
      expect(await setManualNow('foo')).toMatchObject({ kind: 'already' })
      expect(switchRunsStarted('foo'), 'a second run, after the first ended').toBe(2)

      // A raise in flight when the reset comes. Its Save came after both runs.
      const base = baseOf(fake)
      const draft = draftFrom(base, d => {
        d.highestMode = 'auto'
      })
      const orphanPut = fake.hold({ method: 'PUT', path: FOO_PATH })
      const orphan = saveSettings(
        cardSave(base, draft, { switchMark: { runningAtSave: false, startedAtSave: 2 } })
      )
      await orphanPut.arrived
      expect(raisingSavesInFlight('foo')).toBe(1)
      __resetHostApprovalSaveForTests()
      __setApprovalClockForTests(clock, seededRandom(9))

      expect(switchRunsStarted('foo'), 'switch runs after the reset').toBe(0)
      expect(raisingSavesInFlight('foo'), 'raises in flight after the reset').toBe(0)

      // A save that started before the reset and settles after it does not
      // touch the count of a save that started after it.
      const nextPut = fake.hold({ method: 'PUT', path: FOO_PATH })
      const next = saveSettings(cardSave(base, draft))
      await nextPut.arrived
      expect(raisingSavesInFlight('foo'), 'the save after the reset').toBe(1)
      orphanPut.deliverNow()
      expect(await orphan).toMatchObject({ kind: 'saved', via: 'response' })
      expect(raisingSavesInFlight('foo'), 'after the older save settled').toBe(1)
      nextPut.deliverNow()
      expect(await next, 'its PUT met the older save, then the base check').toEqual({
        kind: 'saved',
        stored: fake.stored('foo'),
        via: 'reread',
        warnings: [],
      })
      expect(raisingSavesInFlight('foo')).toBe(0)
    })
  })

  describe('inheritance check and the first save (D8)', () => {
    it.each([
      ['the card', 'the per-tool section'],
      ['the per-tool section', 'the card'],
    ])(
      'U7 (B4) %s and %s both start a first save: one PUT creates the block, the other stops with created elsewhere',
      async loser => {
        const fake = createSectionFake(undefined)
        const base = baseOf(fake)
        const cardInput = cardSave(
          base,
          draftFrom(base, () => {}, 'cli_only')
        )
        // The loser's PUT is held at arrival; the winner's lands meanwhile.
        const held = fake.hold({ method: 'PUT', path: FOO_PATH })
        const cardLoses = loser === 'the card'
        const losing: Promise<unknown> = cardLoses
          ? saveSettings(cardInput)
          : saveTools(toolsFirstSave())
        await held.arrived
        const won = await (cardLoses ? saveTools(toolsFirstSave()) : saveSettings(cardInput))
        expect(won).toMatchObject({ kind: 'saved', via: 'response' })
        const created = storedApproval(fake)
        held.deliverNow()

        expect(await losing).toEqual({ kind: 'created_elsewhere' })
        const [lost, landed] = writes(fake)
        expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
          [false, 409],
          [true, 200],
        ])
        expect(lost.seq, "the loser's PUT went out before the block appeared").toBeLessThan(
          landed.seq
        )
        expect(storedApproval(fake), 'the block the winner created').toEqual(created)
      }
    )

    it("U7 (B4) a block another tab's switch created stops the card's first save, with no PUT", async () => {
      const fake = createSectionFake(undefined)
      const base = baseOf(fake)
      fake.writeExternal('foo', spec => {
        spec.approval = { modeCeiling: 'manual' }
      })
      const outcome = await saveSettings(
        cardSave(
          base,
          draftFrom(base, () => {}, 'cli_only')
        )
      )

      expect(outcome).toEqual({ kind: 'created_elsewhere' })
      expect(reads(fake), "the save's own read").toHaveLength(1)
      expect(writes(fake), 'PUTs').toEqual([])
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it('U10f (B20) a first save with "Everyone" and every other setting as shown stores only the policy', async () => {
      const fake = createSectionFake(undefined)
      const base = baseOf(fake)
      const input = cardSave(
        base,
        draftFrom(base, () => {}, 'channel_users')
      )
      // The first-save dialog lists Telegram, Slack and Teams over the cluster default.
      expect(input.confirmedLines).toEqual(
        ['telegram', 'slack', 'teams'].map(channel => ({
          channel,
          owner: null,
          now: 'cluster_default',
          after: 'allow_all',
        }))
      )
      const outcome = await saveSettings(input)

      expect(outcome).toEqual({
        kind: 'saved',
        stored: fake.stored('foo'),
        via: 'response',
        warnings: [],
      })
      expect(writes(fake)).toHaveLength(1)
      expect(sentApproval(writes(fake)[0])).toEqual({ defaultPolicy: 'channel_users' })
      expect(storedApproval(fake)).toEqual({ defaultPolicy: 'channel_users' })
    })

    it('U10f (B20) a first save whose PUT was not applied and whose answer was lost may not have applied', async () => {
      const fake = createSectionFake(undefined)
      const base = baseOf(fake)
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const saving = track(
        saveSettings(
          cardSave(
            base,
            draftFrom(base, () => {}, 'channel_users')
          )
        )
      )
      await put.arrived
      // control-api never applies it, and no answer comes.
      put.hang()
      clock.advance(10_000)
      await vi.waitFor(() => expect(saving.settled).toBe(true), { timeout: 1_000 })
      const outcome = await saving.promise

      // The re-read finds no block, whose effective values equal the draft's.
      expect(
        draftSettings(draftFrom(base, () => {}, 'channel_users')),
        'the code defaults read as the draft'
      ).toEqual(cardSettingsOf(undefined))
      expect(outcome).toEqual({ kind: 'maybe', message: MAYBE })
      expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([[false, false]])
      expect(reads(fake), 'the fresh read and the re-read').toHaveLength(2)
      expect(fake.stored('foo').spec).not.toHaveProperty('approval')
    })
  })

  describe('stored check and the re-read (D9)', () => {
    it('U10 (B6, B12) an answer lost after the store applied is saved from the re-read, with no warnings', async () => {
      const fake = createSectionFake(
        { modeCeiling: 'allow_all' },
        { activeFixedModeChannels: ['foo'] }
      )
      const base = baseOf(fake)
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const saving = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'manual'
          })
        )
      )
      await put.arrived
      put.dropResponse()
      const outcome = await saving

      expect(outcome).toEqual({
        kind: 'saved',
        stored: fake.stored('foo'),
        via: 'reread',
        warnings: [],
      })
      // The answer the browser lost carried a warning.
      expect(writes(fake)[0].response?.body).toMatchObject({
        warnings: [{ code: 'approval_ceiling_lowered' }],
      })
      expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([[true, false]])
      expect(reads(fake), 'the fresh read and the re-read').toHaveLength(2)
    })

    it("U10 (B6) a re-read that holds the draft's ceiling but not its Slack switch may not have applied", async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const saving = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'manual'
            d.channels.slack.allowModeChange = false
          })
        )
      )
      await put.arrived
      // Another tab's switch writes Manual; this PUT's version is stale now,
      // so control-api refuses it, and the answer is lost.
      fake.writeExternal('foo', spec => {
        approvalOf(spec).modeCeiling = 'manual'
      })
      put.dropResponse()
      const outcome = await saving

      expect(outcome).toEqual({ kind: 'maybe', message: MAYBE })
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [false, 409],
      ])
      expect(reads(fake), 'the fresh read and the re-read').toHaveLength(2)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
    })

    it('U12 (B8) on the v0.12.1 CRD a raise to Auto is refused as unsupported and nothing is stored', async () => {
      const fake = createSectionFake({ defaultPolicy: 'cli_only' }, { crd: 'v0.12.1' })
      const base = baseOf(fake)
      const before = storedApproval(fake)
      const outcome = await saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'auto'
            d.policy = 'channel_users'
          })
        )
      )

      expect(outcome).toEqual({ kind: 'unsupported', fields: ['spec.approval.modeCeiling'] })
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [false, 422],
      ])
      expect(storedApproval(fake), 'the stored block, unchanged').toEqual(before)
      expect(before).toEqual({ defaultPolicy: 'cli_only' })
    })

    it('U12i (B8) on an apiserver that ignores strict validation, the pruned ceiling is not stored, with what is live', async () => {
      const fake = createSectionFake(
        { defaultPolicy: 'cli_only' },
        { crd: 'v0.12.1', ignoresStrictFieldValidation: true }
      )
      const base = baseOf(fake)
      const outcome = await saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'auto'
            d.policy = 'channel_users'
          })
        )
      )

      expect(outcome).toEqual({
        kind: 'not_stored',
        fields: ['modeCeiling'],
        live: { modeCeiling: null },
      })
      expect(writes(fake).map(entry => entry.applied)).toEqual([true])
      expect(storedApproval(fake)).toEqual({ defaultPolicy: 'channel_users' })
    })

    it('U12i (B8) the stored check covers every owned setting: a pruned Teams switch is not stored, with what is live', async () => {
      // The v0.12.1 CRD declares no `teams`, so the apiserver drops the whole
      // channel block, and Teams reads its default (on) again. The ceiling the
      // PUT leaves alone is stored.
      const fake = createSectionFake(
        { defaultPolicy: 'cli_only' },
        { crd: 'v0.12.1', ignoresStrictFieldValidation: true }
      )
      const base = baseOf(fake)
      const outcome = await saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.channels.teams.allowModeChange = false
          })
        )
      )

      expect(sentApproval(writes(fake)[0]), 'what the PUT sent').toEqual({
        defaultPolicy: 'cli_only',
        channels: { teams: { allowModeChange: false } },
      })
      expect(outcome).toEqual({
        kind: 'not_stored',
        fields: ['channels.teams.allowModeChange'],
        live: { 'channels.teams.allowModeChange': true },
      })
      expect(writes(fake).map(entry => entry.applied)).toEqual([true])
      expect(storedApproval(fake)).toEqual({ defaultPolicy: 'cli_only', channels: {} })
    })
  })

  describe('PUT built from the fresh read (D2)', () => {
    it("D2 tools and shellClassifierModel are the fresh read's, not the base's", async () => {
      const fake = createSectionFake({
        modeCeiling: 'auto',
        shellClassifierModel: 'judge-a',
        tools: { shell_exec: true },
      })
      const base = baseOf(fake)
      fake.writeExternal('foo', spec => {
        approvalOf(spec).tools = { shell_exec: false }
        approvalOf(spec).shellClassifierModel = 'judge-b'
      })
      const outcome = await saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'manual'
          })
        )
      )

      expect(outcome).toMatchObject({ kind: 'saved', via: 'response' })
      expect(storedApproval(fake)).toEqual({
        modeCeiling: 'manual',
        shellClassifierModel: 'judge-b',
        tools: { shell_exec: false },
      })
    })

    it('U13 (B9) a PUT abandoned at 10 s and applied after another write is refused', async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const saving = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'allow_all'
          })
        )
      )
      await put.arrived
      put.hang()
      clock.advance(10_000)
      expect(await saving).toEqual({ kind: 'maybe', message: MAYBE })
      fake.writeExternal('foo', spec => {
        spec.contextRef = 'c2'
      })
      put.applyNow()
      await vi.waitFor(() => expect(writes(fake)[0].response?.status).toBe(409))

      expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([[false, false]])
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'auto' })
      expect(fake.stored('foo').spec.contextRef).toBe('c2')
    })

    it('U13 (B9) a PUT abandoned at 10 s and applied with nothing written since lands holding the confirmed draft', async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      const input = cardSave(
        base,
        draftFrom(base, d => {
          d.highestMode = 'allow_all'
        })
      )
      expect(input.confirmedLines, 'the dialog confirmed the raise').not.toEqual([])
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const saving = saveSettings(input)
      await put.arrived
      put.hang()
      clock.advance(10_000)
      expect(await saving).toEqual({ kind: 'maybe', message: MAYBE })
      put.applyNow()
      await vi.waitFor(() => expect(writes(fake)[0].applied).toBe(true))

      expect(writes(fake).map(entry => [entry.response?.status, entry.delivered])).toEqual([
        [200, false],
      ])
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'allow_all' })
    })

    it('U15 (B11) a model with a name and no provider refuses the save field by field', async () => {
      const fake = createSectionFake(
        { modeCeiling: 'auto' },
        { spec: { model: { name: 'claude-sonnet-4-6' } } }
      )
      const base = baseOf(fake)
      const outcome = await saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'manual'
          })
        )
      )

      const answer = writes(fake)[0].response?.body as {
        errors: Array<{ field: string; message: string }>
      }
      expect(outcome).toEqual({ kind: 'refused', errors: answer.errors })
      expect(answer.errors.map(error => error.field)).toEqual(['spec.model.provider'])
      expect(reads(fake), 'reads: no re-read').toHaveLength(1)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'auto' })
    })
  })

  describe('U32 (B21, D13) each single-setting draft stores exactly that setting', () => {
    type Case = {
      base: Record<string, unknown>
      change: (draft: SettingsDraft) => void
      sent: Record<string, unknown>
      stored: Record<string, unknown>
    }
    const cases: Array<[string, Case]> = [
      [
        'highest mode Manual',
        {
          base: { modeCeiling: 'auto' },
          change: d => {
            d.highestMode = 'manual'
          },
          sent: { modeCeiling: 'manual' },
          stored: { modeCeiling: 'manual' },
        },
      ],
      [
        'highest mode Auto',
        {
          base: { modeCeiling: 'manual' },
          change: d => {
            d.highestMode = 'auto'
          },
          sent: { modeCeiling: 'auto' },
          stored: { modeCeiling: 'auto' },
        },
      ],
      [
        'highest mode Allow all',
        {
          base: { modeCeiling: 'auto' },
          change: d => {
            d.highestMode = 'allow_all'
          },
          sent: { modeCeiling: 'allow_all' },
          stored: { modeCeiling: 'allow_all' },
        },
      ],
      [
        'highest mode Allow all in Telegram, Slack and Teams only (no modeCeiling)',
        {
          base: { modeCeiling: 'auto' },
          change: d => {
            d.highestMode = 'fixed_channels_only'
          },
          sent: {},
          stored: {},
        },
      ],
      [
        "Telegram's switch off",
        {
          base: {},
          change: d => {
            d.channels.telegram.allowModeChange = false
          },
          sent: { channels: { telegram: { allowModeChange: false } } },
          stored: { channels: { telegram: { allowModeChange: false } } },
        },
      ],
      [
        "email's switch on",
        {
          base: {},
          change: d => {
            d.channels.email.allowModeChange = true
          },
          sent: { channels: { email: { allowModeChange: true } } },
          stored: { channels: { email: { allowModeChange: true } } },
        },
      ],
      [
        "Slack's switch off",
        {
          base: {},
          change: d => {
            d.channels.slack.allowModeChange = false
          },
          sent: { channels: { slack: { allowModeChange: false } } },
          stored: { channels: { slack: { allowModeChange: false } } },
        },
      ],
      [
        "Teams' switch on",
        {
          base: { channels: { teams: { allowModeChange: false } } },
          change: d => {
            d.channels.teams.allowModeChange = true
          },
          sent: { channels: { teams: { allowModeChange: true } } },
          stored: { channels: { teams: { allowModeChange: true } } },
        },
      ],
      [
        'policy Everyone',
        {
          base: { defaultPolicy: 'cli_only' },
          change: d => {
            d.policy = 'channel_users'
          },
          sent: { defaultPolicy: 'channel_users' },
          stored: { defaultPolicy: 'channel_users' },
        },
      ],
      [
        'policy Only listed people',
        {
          base: {},
          change: d => {
            d.policy = 'designated_approvers'
          },
          sent: { defaultPolicy: 'designated_approvers' },
          stored: { defaultPolicy: 'designated_approvers' },
        },
      ],
      [
        'policy Nobody (Desktop only)',
        {
          base: { defaultPolicy: 'designated_approvers' },
          change: d => {
            d.policy = 'cli_only'
          },
          sent: { defaultPolicy: 'cli_only' },
          stored: { defaultPolicy: 'cli_only' },
        },
      ],
      [
        'an added person (the CRD fills in the switch)',
        {
          base: {
            defaultPolicy: 'designated_approvers',
            channels: { slack: { approvers: ['U1'] } },
          },
          change: d => {
            d.channels.slack.approvers = ['U1', 'U2']
          },
          sent: {
            defaultPolicy: 'designated_approvers',
            channels: { slack: { approvers: ['U1', 'U2'] } },
          },
          stored: {
            defaultPolicy: 'designated_approvers',
            channels: { slack: { approvers: ['U1', 'U2'], allowModeChange: true } },
          },
        },
      ],
      [
        'listed people in the order typed',
        {
          base: {
            defaultPolicy: 'designated_approvers',
            channels: { slack: { approvers: ['U1'] } },
          },
          change: d => {
            d.channels.slack.approvers = ['U3', 'U1', 'U2']
          },
          sent: {
            defaultPolicy: 'designated_approvers',
            channels: { slack: { approvers: ['U3', 'U1', 'U2'] } },
          },
          stored: {
            defaultPolicy: 'designated_approvers',
            channels: { slack: { approvers: ['U3', 'U1', 'U2'], allowModeChange: true } },
          },
        },
      ],
      [
        'a removed person',
        {
          base: {
            defaultPolicy: 'designated_approvers',
            channels: { slack: { approvers: ['U1', 'U2'], allowModeChange: true } },
          },
          change: d => {
            d.channels.slack.approvers = ['U1']
          },
          sent: {
            defaultPolicy: 'designated_approvers',
            channels: { slack: { approvers: ['U1'], allowModeChange: true } },
          },
          stored: {
            defaultPolicy: 'designated_approvers',
            channels: { slack: { approvers: ['U1'], allowModeChange: true } },
          },
        },
      ],
      [
        'a list the admin emptied (approvers: [])',
        {
          base: {
            defaultPolicy: 'designated_approvers',
            channels: { telegram: { approvers: ['123'], allowModeChange: true } },
          },
          change: d => {
            d.channels.telegram.approvers = []
          },
          sent: {
            defaultPolicy: 'designated_approvers',
            channels: { telegram: { approvers: [], allowModeChange: true } },
          },
          stored: {
            defaultPolicy: 'designated_approvers',
            channels: { telegram: { approvers: [], allowModeChange: true } },
          },
        },
      ],
      [
        'Unblock (no enabled key)',
        {
          base: {
            defaultPolicy: 'designated_approvers',
            channels: { teams: { enabled: false, approvers: ['U1'], allowModeChange: true } },
          },
          change: d => {
            d.channels.teams.enabled = true
          },
          sent: {
            defaultPolicy: 'designated_approvers',
            channels: { teams: { approvers: ['U1'], allowModeChange: true } },
          },
          stored: {
            defaultPolicy: 'designated_approvers',
            channels: { teams: { approvers: ['U1'], allowModeChange: true } },
          },
        },
      ],
    ]

    it.each(cases)('%s', async (_name, { base: block, change, sent, stored }) => {
      const fake = createSectionFake(block)
      const base = baseOf(fake)
      const outcome = await saveSettings(cardSave(base, draftFrom(base, change)))

      expect(outcome).toEqual({
        kind: 'saved',
        stored: fake.stored('foo'),
        via: 'response',
        warnings: [],
      })
      expect(writes(fake)).toHaveLength(1)
      expect(sentApproval(writes(fake)[0]), 'what the PUT sent').toEqual(sent)
      expect(storedApproval(fake), 'what the cluster stored').toEqual(stored)
    })

    it('no channel block appears for a channel the draft did not change', async () => {
      const fake = createSectionFake({
        modeCeiling: 'auto',
        channels: { slack: { allowModeChange: true } },
      })
      const base = baseOf(fake)
      const outcome = await saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'manual'
            d.channels.teams.allowModeChange = false
          })
        )
      )

      expect(outcome).toMatchObject({ kind: 'saved', via: 'response' })
      const { channels } = storedApproval(fake) as { channels: Record<string, unknown> }
      expect(Object.keys(channels).sort(), 'channel blocks stored').toEqual(['slack', 'teams'])
      expect(channels).toEqual({
        slack: { allowModeChange: true },
        teams: { allowModeChange: false },
      })
    })

    it('the card never writes enabled: false: a draft that lowers it sends no enabled key, and the stored check reports it', async () => {
      // No card control lowers `enabled` (spec §6.2); a caller that passes
      // such a draft gets it reported, not written.
      const block = {
        defaultPolicy: 'designated_approvers',
        channels: { slack: { approvers: ['U1'], allowModeChange: true } },
      }
      const fake = createSectionFake(block)
      const base = baseOf(fake)
      const outcome = await saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.channels.slack.enabled = false
          })
        )
      )

      expect(writes(fake), 'the PUT was sent').toHaveLength(1)
      expect(sentApproval(writes(fake)[0]), 'what the PUT sent').toEqual(block)
      expect(outcome).toEqual({
        kind: 'not_stored',
        fields: ['channels.slack.enabled'],
        live: { 'channels.slack.enabled': true },
      })
      expect(storedApproval(fake)).toEqual(block)
    })
  })

  describe('C1: retries and timers', () => {
    it('three 409s end gave_up with the exact message', async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      const puts = [1, 2, 3].map(nth => fake.hold({ method: 'PUT', path: FOO_PATH, nth }))
      const saving = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'manual'
          })
        )
      )
      for (const put of puts) {
        await put.arrived
        fake.bumpVersion('foo', 'status')
        put.deliverNow()
      }
      const outcome = await saving

      expect(outcome).toEqual({ kind: 'gave_up', message: GAVE_UP })
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([409, 409, 409])
      expect(reads(fake), 'one read per attempt, none after the last').toHaveLength(3)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'auto' })
    })

    it('a hung PUT ends at 10 s on the virtual clock and re-reads', async () => {
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const saving = track(
        saveSettings(
          cardSave(
            base,
            draftFrom(base, d => {
              d.highestMode = 'manual'
            })
          )
        )
      )
      await put.arrived
      // control-api applies the write; its answer never comes.
      put.hang()
      put.applyNow()
      await vi.waitFor(() => expect(writes(fake)[0].applied).toBe(true))
      clock.advance(9_999)
      await flush()
      expect(saving.settled, 'settled before 10 s').toBe(false)
      expect(reads(fake), 'reads before 10 s').toHaveLength(1)
      clock.advance(1)
      await vi.waitFor(() => expect(reads(fake)).toHaveLength(2), { timeout: 1_000 })
      const outcome = await saving.promise

      expect(outcome).toEqual({
        kind: 'saved',
        stored: fake.stored('foo'),
        via: 'reread',
        warnings: [],
      })
      expect(writes(fake).map(entry => entry.delivered)).toEqual([false])
      // The fresh read, the PUT and the re-read each ran on a 10 s virtual timer.
      expect(clock.delays).toEqual([10_000, 10_000, 10_000])
      expect(clock.pending(), 'timers left').toBe(0)
    })
  })

  describe('review focus', () => {
    it('RF1 a status bump between the read and the PUT costs one retry and lands a raise with no message', async () => {
      const fake = createSectionFake({ modeCeiling: 'manual' })
      const base = baseOf(fake)
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const saving = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'auto'
          })
        )
      )
      await put.arrived
      fake.bumpVersion('foo', 'status')
      put.deliverNow()
      const outcome = await saving

      expect(outcome).toEqual({
        kind: 'saved',
        stored: fake.stored('foo'),
        via: 'response',
        warnings: [],
      })
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([409, 200])
      expect(reads(fake)).toHaveLength(2)
      // A status write does not move the spec's generation.
      expect(
        (reads(fake)[1].response?.body as HostObject).metadata.generation,
        "the retry's generation"
      ).toBe(base.generation)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'auto' })
    })

    it('RF2 a non-mode ceiling is kept unless the highest mode changed', async () => {
      const fake = createSectionFake({ modeCeiling: 'bogus' })
      const base = baseOf(fake)
      expect(cardSettingsOf(base.block).highestMode, 'shown as').toBe('manual')
      const outcome = await saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.channels.slack.allowModeChange = false
          })
        )
      )

      expect(outcome).toMatchObject({ kind: 'saved', via: 'response' })
      expect(storedApproval(fake)).toEqual({
        modeCeiling: 'bogus',
        channels: { slack: { allowModeChange: false } },
      })
    })

    it('RF2 a draft of Auto replaces a non-mode ceiling, and its lines list the rise from Manual', async () => {
      const fake = createSectionFake({ modeCeiling: 'bogus' })
      const base = baseOf(fake)
      const input = cardSave(
        base,
        draftFrom(base, d => {
          d.highestMode = 'auto'
        }),
        { confirmedLines: [] }
      )
      const asked = await saveSettings(input)

      expect(asked.kind).toBe('reconfirm')
      const lines = asked.kind === 'reconfirm' ? asked.lines : []
      expect(lines).toContainEqual({ channel: 'rpc', owner: null, now: 'manual', after: 'auto' })
      expect(writes(fake), 'PUTs before confirming').toEqual([])
      const saved = await saveSettings({ ...input, confirmedLines: lines })
      expect(saved).toMatchObject({ kind: 'saved', via: 'response' })
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'auto' })
    })

    it("RF4 a save over a malformed channels value lists the other channels' rises; confirmed, it lands but does not hold the draft", async () => {
      // This seed exists only in the fake: the Host CRD types
      // `approval.channels` as an object, so no apiserver write stores 'x'.
      // A correct step 5 sends a request whose effective values differ from
      // the draft for two inputs: this seed, and a draft that lowers `enabled`
      // ("the card never writes enabled: false" above). Of the two, only this
      // one is reachable from the card's controls; no control lowers
      // `enabled`. Both tell step 9's compare with the draft (D9) from a
      // compare with the request. The message the card shows for this
      // outcome is Task 16's decision.
      const fake = createSectionFake({ channels: 'x' })
      const base = baseOf(fake)
      const draft = draftFrom(base, d => {
        d.channels.telegram.allowModeChange = true
      })
      const built = buildSettingsBlock(base.block, base, draft)

      expect(built).toEqual({ channels: { telegram: { allowModeChange: true } } })
      const risen = cardLooseningLines({ before: base.block, after: built }).map(
        line => line.channel
      )
      expect(risen).toEqual(expect.arrayContaining(['slack', 'teams']))
      // The save computes the same lines at the write and asks again.
      const asked: SettingsSaveOutcome = await saveSettings(
        cardSave(base, draft, { confirmedLines: [] })
      )
      expect(asked.kind).toBe('reconfirm')
      const lines = asked.kind === 'reconfirm' ? asked.lines : []
      expect(lines.map(line => line.channel)).toEqual(risen)
      expect(writes(fake), 'PUTs before confirming').toEqual([])

      // Confirmed, the save lands: Slack and Teams take their defaults (on),
      // and every enabled reads true again. The draft still has the values
      // the malformed block read as (off and blocked), so step 9 reports them.
      const outcome = await saveSettings(cardSave(base, draft, { confirmedLines: lines }))

      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [true, 200],
      ])
      expect(outcome).toEqual({
        kind: 'not_stored',
        fields: [
          'channels.telegram.enabled',
          'channels.email.enabled',
          'channels.slack.allowModeChange',
          'channels.slack.enabled',
          'channels.teams.allowModeChange',
          'channels.teams.enabled',
        ],
        live: {
          'channels.telegram.enabled': true,
          'channels.email.enabled': true,
          'channels.slack.allowModeChange': true,
          'channels.slack.enabled': true,
          'channels.teams.allowModeChange': true,
          'channels.teams.enabled': true,
        },
      })
      expect(storedApproval(fake)).toEqual({ channels: { telegram: { allowModeChange: true } } })
    })

    it('RF5 a 401 on the card PUT goes through the session path and is not saved', async () => {
      const onSessionExpired = vi.fn()
      setGlobalAuthErrorHandler(onSessionExpired)
      const fake = createSectionFake({ modeCeiling: 'auto' })
      const base = baseOf(fake)
      const put = fake.hold({ method: 'PUT', path: FOO_PATH })
      const saving = saveSettings(
        cardSave(
          base,
          draftFrom(base, d => {
            d.highestMode = 'manual'
          })
        )
      )
      await put.arrived
      // The session path reads the status only (apiSend), so the answer carries no body.
      put.respondWith(401, undefined)
      const outcome = await saving

      expect(onSessionExpired).toHaveBeenCalledTimes(1)
      expect(outcome).toEqual({ kind: 'error', message: new AuthExpiredError().message })
      expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([[false, true]])
      expect(reads(fake), 'reads: no re-read').toHaveLength(1)
      expect(storedApproval(fake)).toEqual({ modeCeiling: 'auto' })
    })
  })
})
