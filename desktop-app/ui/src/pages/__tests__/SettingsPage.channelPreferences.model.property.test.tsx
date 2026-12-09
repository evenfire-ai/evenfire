// @vitest-environment jsdom
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import fc, { type AsyncCommand, type Scheduler } from 'fast-check'
import { isDeepStrictEqual } from 'node:util'
import type {
  UpdateNotificationPreferencesInput,
  UserNotificationPreferences,
} from '../../../../src/types'
import { AuthContext } from '../../contexts/AuthContext'
import { useChannelNotificationPreferencesController } from '../../hooks/domain/useChannelNotificationPreferencesController'
import { installAntdDomEnvironment } from '../../test/antdDomEnvironment'
import { SettingsPage } from '../SettingsPage'
import {
  type FakeStoredRow,
  type FakeView,
  type NotificationPreferencesFakeServer,
  createNotificationPreferencesFakeServer,
  rejection,
} from './__fixtures__/notificationPreferencesFakeServer'
import { defaultSettingsProps, makeAuthValue } from './__fixtures__/settingsPageProps'

/**
 * Model test of the Desktop channel preference Save: the real
 * `useChannelNotificationPreferencesController` drives the real `SettingsPage`
 * against an in-memory server (`notificationPreferencesFakeServer`, pinned to
 * the shared PUT case table by its contract test). `fc.commands` generates
 * user edits, Saves, writes from another surface and failed requests;
 * `fc.scheduler()` decides when each GET and PUT answer arrives.
 *
 * Checked on every Save PUT the server applies:
 * - S3: the body names exactly the fields whose draft differed from the held
 *   copy when the user clicked Save, and turning the fallback on carries the
 *   opt-in marker;
 * - S1/S5: a stored field the user did not change is the same before and after
 *   the PUT, even when the held copy is stale (another surface changed it);
 * - S2: a stored `false` (or no row) becomes `true` only with the marker.
 * Checked on every medium pick:
 * - S-e: the select shows the medium the user picked, so a Save never sends
 *   a medium the user did not pick (a Teams pick is never saved as `null`).
 * Checked at rest:
 * - L2: after a successful Save the form shows the saved answer and offers no
 *   Save;
 * - Q1: at most one PUT is in flight;
 * - every failed Save is reported with one error toast.
 */

const TELEGRAM_ACCOUNT = '00000000-0000-4000-8000-000000000001'
const SLACK_ACCOUNT = '00000000-0000-4000-8000-000000000002'
const TEAMS_ACCOUNT = '00000000-0000-4000-8000-000000000003'
const ACTIVE = [
  { id: TELEGRAM_ACCOUNT, medium: 'telegram' as const },
  { id: SLACK_ACCOUNT, medium: 'slack' as const },
  { id: TEAMS_ACCOUNT, medium: 'teams' as const },
]

const SEED = 1766
const GENERATED_RUNS = 60
const TEST_TIMEOUT_MS = 180_000

type DraftMedium = 'telegram' | 'slack' | 'teams' | null
type FailureKind = '409' | '400' | 'network'

type ClickContext = {
  mediumChanged: boolean
  fallbackChanged: boolean
  stale: boolean
}

type World = {
  s: Scheduler
  srv: NotificationPreferencesFakeServer
  container: HTMLElement
  update: ReturnType<typeof vi.fn<(body: UpdateNotificationPreferencesInput) => Promise<unknown>>>
  pushToast: ReturnType<typeof vi.fn<(message: string, tone: string) => void>>
  user: ReturnType<typeof userEvent.setup>
  held: UserNotificationPreferences
  clickContext: ClickContext | null
  failNext: FailureKind | null
  expectL2: FakeView | null
  inFlight: number
  maxInFlight: number
  failures: number
  violations: string[]
  unmount: () => void
}

type Model = Record<string, never>
type Cmd = AsyncCommand<Model, World>

const totals = {
  savePuts: 0,
  staleUntargetedPuts: 0,
  fallbackOnPuts: 0,
  hiddenSaveClicks: 0,
  inFlightSaveClicks: 0,
}

const NO_ROW: FakeStoredRow = { medium: null, account: null, fallback: false }

function failureResult(kind: '409' | '400') {
  return kind === '409'
    ? { status: 409 as const, error: 'channel_fallback_opt_in_required' }
    : { status: 400 as const, error: 'preferred_medium_not_verified' }
}

function Harness({ w, auth }: { w: World; auth: ReturnType<typeof makeAuthValue> }) {
  const controller = useChannelNotificationPreferencesController({
    isAuthenticated: true,
    pushToast: w.pushToast,
  })
  w.held = controller.channelNotificationPreferences
  return (
    <AuthContext.Provider value={auth}>
      <SettingsPage
        {...defaultSettingsProps}
        channelNotificationPreferences={controller.channelNotificationPreferences}
        channelNotificationPreferencesLoading={controller.channelNotificationPreferencesLoading}
        channelNotificationPreferencesSaving={controller.channelNotificationPreferencesSaving}
        onSaveChannelNotificationPreferences={controller.saveChannelNotificationPreferences}
      />
    </AuthContext.Provider>
  )
}

const channelSection = (w: World) => {
  const heading = w.container.querySelector<HTMLElement>('#settings-channel-fallback-heading')
  const section = heading?.closest<HTMLElement>('.ant-card')
  if (!section) throw new Error('the Channel fallback section is not rendered')
  return section
}
const mediumSelect = (w: World) => {
  const select = channelSection(w).querySelector<HTMLElement>('#settings-preferred-medium')
  if (!select) throw new Error('the preferred channel select is not rendered')
  return select
}
const fallbackCheckbox = (w: World) => {
  const checkbox = channelSection(w).querySelector<HTMLInputElement>('input[type="checkbox"]')
  if (!checkbox) throw new Error('the fallback checkbox is not rendered')
  return checkbox
}
const saveButton = (w: World) => channelSection(w).querySelector<HTMLButtonElement>('button')

const draftMedium = (w: World): DraftMedium => {
  const label = channelSection(w).querySelector<HTMLElement>('.ant-select-content')?.textContent
  if (label === 'Most recently verified channel' || label === 'No verified channel') return null
  if (label === 'Telegram') return 'telegram'
  if (label === 'Slack') return 'slack'
  if (label === 'Teams') return 'teams'
  throw new Error(`unexpected preferred channel label ${label}`)
}

const mediumSelectDisabled = (w: World) =>
  mediumSelect(w).closest('.ant-select')?.classList.contains('ant-select-disabled') ?? false

beforeEach(() => installAntdDomEnvironment())

async function mountWorld(s: Scheduler, stored: FakeStoredRow | null): Promise<World> {
  const srv = createNotificationPreferencesFakeServer({ stored, active: ACTIVE })
  const w = {
    s,
    srv,
    pushToast: vi.fn<(message: string, tone: string) => void>(),
    user: userEvent.setup(),
    held: { preferredMedium: null, channelFallbackEnabled: false, verifiedMedia: [] },
    clickContext: null,
    failNext: null,
    expectL2: null,
    inFlight: 0,
    maxInFlight: 0,
    failures: 0,
    violations: [],
  } as unknown as World

  w.update = vi.fn((body: UpdateNotificationPreferencesInput) => {
    const context = w.clickContext
    w.clickContext = null
    if (!context) w.violations.push(`PUT ${JSON.stringify(body)} sent without a Save click`)
    w.inFlight += 1
    w.maxInFlight = Math.max(w.maxInFlight, w.inFlight)
    return s.schedule(Promise.resolve(null), `put ${JSON.stringify(body)}`).then(() => {
      w.inFlight -= 1
      const failure = w.failNext
      w.failNext = null
      if (failure === 'network') {
        w.failures += 1
        throw new TypeError('fetch failed')
      }
      if (failure) {
        w.failures += 1
        throw rejection(failureResult(failure))
      }
      const before = srv.storedRow() ?? NO_ROW
      const result = srv.put({ ...body })
      if (result.status !== 200) {
        w.failures += 1
        throw rejection(result)
      }
      const after = srv.storedRow() ?? NO_ROW
      const label = `PUT ${JSON.stringify(body)} over ${JSON.stringify(before)}`
      if (context && !context.mediumChanged && after.medium !== before.medium) {
        w.violations.push(`S1/S5: ${label} changed the medium the user did not change`)
      }
      if (after.account !== before.account) {
        w.violations.push(`S1/S5: ${label} changed the stored account`)
      }
      if (context && !context.fallbackChanged && after.fallback !== before.fallback) {
        w.violations.push(`S1/S5: ${label} changed the fallback the user did not change`)
      }
      if (!before.fallback && after.fallback && body.channelFallbackOptIn !== true) {
        w.violations.push(`S2: ${label} turned the fallback on without the opt-in marker`)
      }
      totals.savePuts += 1
      if (context?.stale) totals.staleUntargetedPuts += 1
      if (body.channelFallbackEnabled === true) totals.fallbackOnPuts += 1
      w.expectL2 = result.view
      return result.view as unknown as UserNotificationPreferences
    })
  })

  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      notificationPreferences: {
        get: vi.fn(() => s.schedule(Promise.resolve(null), 'get').then(() => srv.view())),
        update: w.update,
      },
      socialChannels: {
        getSummary: vi.fn(async () => ({ targets: [], accounts: [] })),
      },
      auth: {
        getDesktopAppInfo: vi.fn(async () => ({
          appName: 'Evenfire',
          version: '0.1.249',
          isPackaged: false,
        })),
        getDesktopReleaseStatus: vi.fn(async () => ({ checked: false })),
        getDependenciesHealth: vi.fn(async () => ({
          externalRestApi: { ok: true },
          rpcProxy: { ok: true },
        })),
      },
    },
  })

  const auth = makeAuthValue()
  let rendered!: ReturnType<typeof render>
  await act(async () => {
    rendered = render(<Harness w={w} auth={auth} />)
  })
  w.container = rendered.container
  w.unmount = rendered.unmount
  const tab = screen.getByRole('tab', { name: 'Notifications' })
  await act(async () => {
    fireEvent.click(tab)
  })
  return w
}

async function unmountWorld(w: World) {
  await act(async () => {
    w.unmount()
  })
  cleanup()
  delete (window as { clerum?: unknown }).clerum
}

/** Rest: no GET or PUT answer pending and nothing left for React to do. */
async function rest(w: World) {
  for (let pass = 0; pass < 200; pass += 1) {
    if (w.s.count() > 0) {
      await act(async () => {
        await w.s.waitOne()
      })
      continue
    }
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    if (w.s.count() === 0) return
  }
  throw new Error('the Settings page never came to rest')
}

function checkAtRest(w: World) {
  expect(w.violations).toStrictEqual([])
  expect(w.maxInFlight).toBeLessThanOrEqual(1)
  const errorToasts = w.pushToast.mock.calls.filter(([, tone]) => tone === 'error')
  expect(errorToasts).toHaveLength(w.failures)
  if (w.expectL2) {
    expect(draftMedium(w)).toBe(w.expectL2.preferredMedium)
    expect(fallbackCheckbox(w).checked).toBe(w.expectL2.channelFallbackEnabled)
    expect(saveButton(w)).toBeNull()
  }
}

class SetMediumDraft implements Cmd {
  constructor(readonly medium: DraftMedium) {}
  check() {
    return true
  }
  async run(_m: Model, w: World) {
    const select = mediumSelect(w)
    if (mediumSelectDisabled(w)) return
    w.expectL2 = null
    await w.user.click(select)
    const label = this.medium
      ? this.medium[0]!.toUpperCase() + this.medium.slice(1)
      : w.held.verifiedMedia.length > 1
        ? 'Most recently verified channel'
        : 'No verified channel'
    await w.user.click(screen.getByRole('option', { name: label }))
    if (draftMedium(w) !== this.medium) {
      w.violations.push(`S-e: picked ${this.medium}, the select shows ${draftMedium(w)}`)
    }
  }
  toString() {
    return `SetMediumDraft(${this.medium})`
  }
}

class ToggleFallbackDraft implements Cmd {
  check() {
    return true
  }
  async run(_m: Model, w: World) {
    const checkbox = fallbackCheckbox(w)
    if (checkbox.disabled) return
    w.expectL2 = null
    await act(async () => {
      fireEvent.click(checkbox)
    })
  }
  toString() {
    return 'ToggleFallbackDraft'
  }
}

class ClickSave implements Cmd {
  check() {
    return true
  }
  async run(_m: Model, w: World) {
    const callsBefore = w.update.mock.calls.length
    const medium = draftMedium(w)
    const fallback = fallbackCheckbox(w).checked
    const held = w.held
    const mediumChanged = medium !== held.preferredMedium
    const fallbackChanged = fallback !== held.channelFallbackEnabled
    const button = saveButton(w)
    if (!button) {
      // R46: the form offers no Save only when nothing differs from the held copy.
      if (mediumChanged || fallbackChanged) {
        w.violations.push(
          `L2: no Save offered for drafts ${JSON.stringify({ medium, fallback })} over ${JSON.stringify(held)}`
        )
      }
      totals.hiddenSaveClicks += 1
      return
    }
    if (button.disabled) {
      await act(async () => {
        fireEvent.click(button)
      })
      if (w.update.mock.calls.length !== callsBefore) {
        w.violations.push('Q1: a Save in flight accepted another click')
      }
      totals.inFlightSaveClicks += 1
      return
    }
    const stored = w.srv.storedRow() ?? NO_ROW
    const expected: UpdateNotificationPreferencesInput = {
      ...(mediumChanged ? { preferredMedium: medium } : {}),
      ...(fallbackChanged
        ? fallback
          ? { channelFallbackEnabled: true, channelFallbackOptIn: true }
          : { channelFallbackEnabled: false }
        : {}),
    }
    w.clickContext = {
      mediumChanged,
      fallbackChanged,
      stale:
        (!mediumChanged && held.preferredMedium !== stored.medium) ||
        (!fallbackChanged && held.channelFallbackEnabled !== stored.fallback),
    }
    w.expectL2 = null
    await act(async () => {
      fireEvent.click(button)
    })
    if (w.update.mock.calls.length !== callsBefore + 1) {
      w.violations.push(
        `Save sent ${w.update.mock.calls.length - callsBefore} PUTs for drafts ${JSON.stringify({ medium, fallback })}`
      )
      w.clickContext = null
      return
    }
    const sent = w.update.mock.calls.at(-1)![0]
    if (!isDeepStrictEqual(sent, expected)) {
      w.violations.push(
        `S3: Save sent ${JSON.stringify(sent)}, expected ${JSON.stringify(expected)} over held ${JSON.stringify(held)}`
      )
    }
  }
  toString() {
    return 'ClickSave'
  }
}

class ExternalSetMedium implements Cmd {
  constructor(readonly medium: DraftMedium) {}
  check() {
    return true
  }
  async run(_m: Model, w: World) {
    const result = w.srv.put({ preferredMedium: this.medium })
    if (result.status !== 200) throw new Error(`external medium write refused: ${result.error}`)
  }
  toString() {
    return `ExternalSetMedium(${this.medium})`
  }
}

class ExternalSetFallback implements Cmd {
  constructor(readonly enabled: boolean) {}
  check() {
    return true
  }
  async run(_m: Model, w: World) {
    const result = w.srv.put(
      this.enabled
        ? { channelFallbackEnabled: true, channelFallbackOptIn: true }
        : { channelFallbackEnabled: false }
    )
    if (result.status !== 200) throw new Error(`external fallback write refused: ${result.error}`)
  }
  toString() {
    return `ExternalSetFallback(${this.enabled})`
  }
}

class FailNextPut implements Cmd {
  constructor(readonly kind: FailureKind) {}
  check() {
    return true
  }
  async run(_m: Model, w: World) {
    w.failNext = this.kind
  }
  toString() {
    return `FailNextPut(${this.kind})`
  }
}

class ResolveOne implements Cmd {
  check() {
    return true
  }
  async run(_m: Model, w: World) {
    if (w.s.count() === 0) return
    await act(async () => {
      await w.s.waitOne()
    })
  }
  toString() {
    return 'ResolveOne'
  }
}

const mediumArb = fc.constantFrom<DraftMedium>(null, 'telegram', 'slack', 'teams')
const times = (count: number, arbitrary: fc.Arbitrary<Cmd>) =>
  Array.from({ length: count }, () => arbitrary)

const events: fc.Arbitrary<Cmd>[] = [
  ...times(
    3,
    mediumArb.map(medium => new SetMediumDraft(medium) as Cmd)
  ),
  ...times(2, fc.constant(new ToggleFallbackDraft() as Cmd)),
  ...times(3, fc.constant(new ClickSave() as Cmd)),
  mediumArb.map(medium => new ExternalSetMedium(medium) as Cmd),
  fc.boolean().map(enabled => new ExternalSetFallback(enabled) as Cmd),
  fc.constantFrom<FailureKind>('409', '400', 'network').map(kind => new FailNextPut(kind) as Cmd),
  ...times(3, fc.constant(new ResolveOne() as Cmd)),
]

const storedArb: fc.Arbitrary<FakeStoredRow | null> = fc.option(
  fc
    .record({ medium: mediumArb, fallback: fc.boolean() })
    .map(row => ({ ...row, account: row.medium === 'telegram' ? TELEGRAM_ACCOUNT : null })),
  { nil: null }
)

const exampleScheduler = () => fc.sample(fc.scheduler(), { seed: SEED, numRuns: 1 })[0]!

type Example = [FakeStoredRow | null, Cmd[]]

const EXAMPLES: Record<string, Example> = {
  // R41: another surface turned the fallback off after the load; the user
  // changes only the medium. The stale held `true` is not written back, the
  // Save succeeds and the checkbox shows `false` (L2 after a medium Save).
  R41: [
    { medium: 'telegram', account: TELEGRAM_ACCOUNT, fallback: true },
    [
      new ResolveOne(),
      new ExternalSetFallback(false),
      new SetMediumDraft('slack'),
      new ClickSave(),
      new ResolveOne(),
    ],
  ],
  // R42: another surface turned the fallback on after the load; a medium-only
  // Save keeps the stored `true` and the checkbox shows it (L2).
  R42: [
    { medium: 'telegram', account: TELEGRAM_ACCOUNT, fallback: false },
    [
      new ResolveOne(),
      new ExternalSetFallback(true),
      new SetMediumDraft('slack'),
      new ClickSave(),
      new ResolveOne(),
    ],
  ],
  // R43: another surface changed the medium; a fallback-only Save leaves it
  // untouched and the select shows the server's medium.
  R43: [
    { medium: 'telegram', account: TELEGRAM_ACCOUNT, fallback: false },
    [
      new ResolveOne(),
      new ExternalSetMedium('slack'),
      new ToggleFallbackDraft(),
      new ClickSave(),
      new ResolveOne(),
    ],
  ],
  // R46: a second click while the Save is in flight sends nothing (Q1).
  R46: [
    { medium: 'telegram', account: TELEGRAM_ACCOUNT, fallback: false },
    [
      new ResolveOne(),
      new SetMediumDraft('slack'),
      new ClickSave(),
      new ClickSave(),
      new ResolveOne(),
    ],
  ],
  // Turning the fallback on over no row carries the opt-in marker (S2).
  fallbackOnOverNoRow: [
    null,
    [new ResolveOne(), new ToggleFallbackDraft(), new ClickSave(), new ResolveOne()],
  ],
  // Drafts back at the held copy offer no Save and send nothing.
  noChanges: [
    { medium: 'slack', account: null, fallback: false },
    [new ResolveOne(), new ToggleFallbackDraft(), new ToggleFallbackDraft(), new ClickSave()],
  ],
  // A refused Save keeps the held copy and reports the error.
  failedSave: [
    { medium: 'telegram', account: TELEGRAM_ACCOUNT, fallback: false },
    [
      new ResolveOne(),
      new SetMediumDraft('slack'),
      new FailNextPut('409'),
      new ClickSave(),
      new ResolveOne(),
      new ClickSave(),
      new ResolveOne(),
    ],
  ],
}

describe('SettingsPage channel preference Save (model)', () => {
  afterAll(() => {
    // Witnesses that the generated and example runs reached the paths the
    // invariants judge.
    expect(totals.savePuts).toBeGreaterThan(0)
    expect(totals.staleUntargetedPuts).toBeGreaterThan(0)
    expect(totals.fallbackOnPuts).toBeGreaterThan(0)
    expect(totals.hiddenSaveClicks).toBeGreaterThan(0)
    expect(totals.inFlightSaveClicks).toBeGreaterThan(0)
  })

  it.each(Object.entries(EXAMPLES))(
    'example %s holds S1, S2, S3, S5, S-e, L2 and Q1 at rest',
    async (_name, [stored, commands]) => {
      const w = await mountWorld(exampleScheduler(), stored)
      try {
        await fc.asyncModelRun(() => ({ model: {} as Model, real: w }), commands)
        await rest(w)
        checkAtRest(w)
        // Liveness: the example's GET answered and the form is loaded.
        expect(mediumSelectDisabled(w)).toBe(false)
      } finally {
        await unmountWorld(w)
      }
    }
  )

  it(
    'generated edits, Saves, external writes and failures hold S1, S2, S3, S5, S-e, L2 and Q1',
    async () => {
      const before = { ...totals }
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          storedArb,
          fc.commands(events, { maxCommands: 20 }),
          async (s, stored, commands) => {
            const w = await mountWorld(s, stored)
            try {
              await fc.asyncModelRun(() => ({ model: {} as Model, real: w }), commands)
              await rest(w)
              checkAtRest(w)
            } finally {
              await unmountWorld(w)
            }
          }
        ),
        { numRuns: GENERATED_RUNS, seed: SEED }
      )
      // Witnesses that the generated runs, not only the examples, reached
      // applied Saves, stale held copies and the fallback opt-in.
      expect(totals.savePuts).toBeGreaterThan(before.savePuts)
      expect(totals.staleUntargetedPuts).toBeGreaterThan(before.staleUntargetedPuts)
      expect(totals.fallbackOnPuts).toBeGreaterThan(before.fallbackOnPuts)
    },
    TEST_TIMEOUT_MS
  )
})
