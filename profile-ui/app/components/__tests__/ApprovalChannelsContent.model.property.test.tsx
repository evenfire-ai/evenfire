import React from 'react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import fc, { type AsyncCommand, type Scheduler } from 'fast-check'
import { preferredAccountOptionLabel } from '@lib/approvalChannels'
import type {
  ApprovalChannelTarget,
  WorkflowApprovalMediumAccount,
} from '@/app/types/approvalChannels'
import type { NotificationPreferenceMedium, NotificationPreferences } from '@/app/types/profile'
import { ApprovalChannelsContent } from '../../settings/ApprovalChannelsContent'
import {
  type FakeServer,
  SERVER_ACCOUNT_ID_RE,
  activeAccounts,
  applyPut,
  disconnectAccount,
  reconnectAccount,
  serverView,
} from './__fixtures__/notificationPreferencesFakeServer'

/*
 * Model-based oracle for the approval channels page. It drives the real page
 * (with the real CheckboxField, SingleValueEditDialog and DialogShell) with
 * generated user events and events from other devices, while `fc.scheduler()`
 * decides when every network answer lands. The fake server
 * (`__fixtures__/notificationPreferencesFakeServer.ts`) applies the server's
 * preferences rules, including the opt-in rule
 * (`channel_fallback_opt_in_required`); its contract test pins it to the PUT
 * case table. At rest the page is compared against a small reference model of
 * what the page sent and what it was answered.
 *
 * Only the network boundary is fake: `@lib/api` preferences calls and
 * `listWorkflowApprovalMediums`. The other mocks are framework shims.
 */

// ── Network boundary: delegates to the world of the current run ─────────────

const network = vi.hoisted(() => ({
  world: null as unknown,
  getNotificationPreferences: () => (network.world as { get: () => Promise<unknown> }).get(),
  updateNotificationPreferences: (body: unknown) =>
    (network.world as { put: (body: unknown) => Promise<unknown> }).put(body),
  listWorkflowApprovalMediums: () =>
    (network.world as { listAccounts: () => Promise<unknown> }).listAccounts(),
  refreshApprovalTargets: () =>
    (network.world as { refreshTargets: () => Promise<void> }).refreshTargets(),
  showToast: (message: string) => (network.world as { toast: (m: string) => void }).toast(message),
}))

const target: ApprovalChannelTarget = {
  id: 'target-1',
  medium: 'slack',
  agentName: 'Support agent',
  channelName: 'approvals',
  channelNamespace: 'default',
  botLabel: 'Evenfire',
  botUsername: null,
  botDeepLink: null,
  status: 'ready',
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
}))

vi.mock('next/link', () => ({
  default: ({
    children,
    href,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))

vi.mock('@components/ProfileShell', () => ({
  ProfileShell: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock('@components/ProfileBodySkeleton', () => ({
  ProfileBodySkeleton: () => null,
}))

vi.mock('@components/ReleaseLabel', () => ({
  ReleaseLabel: () => null,
}))

vi.mock('@components/ProfileAccessContext', () => ({
  useProfileAccess: () => ({
    approvalTargets: [target],
    approvalTargetsLoading: false,
    refreshApprovalTargets: network.refreshApprovalTargets,
  }),
}))

vi.mock('@components/Toast', () => ({
  useToast: () => ({ showToast: network.showToast }),
}))

vi.mock('@lib/api', async importOriginal => {
  const original = await importOriginal<typeof import('@lib/api')>()
  return {
    ProfileApiError: original.ProfileApiError,
    getNotificationPreferences: network.getNotificationPreferences,
    isSilentApiError: () => false,
    updateNotificationPreferences: network.updateNotificationPreferences,
  }
})

vi.mock('@lib/approvalChannels', async importOriginal => {
  const original = await importOriginal<typeof import('@lib/approvalChannels')>()
  return { ...original, listWorkflowApprovalMediums: network.listWorkflowApprovalMediums }
})

const { ProfileApiError } = await vi.importActual<typeof import('@lib/api')>('@lib/api')

const AUTOMATIC_LABEL = 'Automatic (most recent channel)'
const FALLBACK_LABEL = /^Also send plugin notifications to my external channel/

// ── Fake server ─────────────────────────────────────────────────────────────

const ACCOUNT_IDS = [
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000003',
] as const
const TEAMS_ACCOUNT_ID = ACCOUNT_IDS[2]

/** A user with one active account of each medium and no preferences row. */
function freshServer(): FakeServer {
  return {
    row: null,
    accounts: [
      { id: ACCOUNT_IDS[0], medium: 'telegram', disabled: false },
      { id: ACCOUNT_IDS[1], medium: 'slack', disabled: false },
      { id: TEAMS_ACCOUNT_ID, medium: 'teams', disabled: false },
    ],
  }
}

function apiError(status: number, statusText: string, code: string) {
  return new ProfileApiError(status, code, `${status} ${statusText} - ${code}`)
}

// ── World and reference model ───────────────────────────────────────────────

type SendKind = 'toggle' | 'dialog'

type PreferenceField = 'preferredMedium' | 'preferredAccountId' | 'channelFallbackEnabled'

// The preference fields a control does not target (S3 makes them the fields
// its body does not name). S1/S5: a PUT leaves them as stored.
const UNTARGETED_FIELDS: Record<SendKind, PreferenceField[]> = {
  toggle: ['preferredMedium', 'preferredAccountId'],
  dialog: ['channelFallbackEnabled'],
}

interface SentPut {
  kind: SendKind
  body: Record<string, unknown>
}

interface Model {
  lastOk: NotificationPreferences | null
  inFlight: number
  maxInFlight: number
  acceptedClicks: number
  acceptedRefreshes: number
  putBodies: SentPut[]
  externalFallbackAfterLastOk: boolean
  /** The accounts list the page last received (its label lookup reads it). */
  lastAccounts: WorkflowApprovalMediumAccount[]
  staleUntargetedPuts: number
  enabledToggleClicks: number
  okPuts: number
  lossyPutRan: boolean
  hungPutRan: boolean
}

interface World {
  s: Scheduler
  server: FakeServer
  model: Model
  getCalls: number
  putCalls: number
  toasts: string[]
  violations: string[]
  pendingSend: { kind: SendKind; held: NotificationPreferences } | null
  failNextPut: boolean
  applyThenFailNextPut: boolean
  hangNextPut: boolean
  get: () => Promise<NotificationPreferences>
  put: (body: unknown) => Promise<NotificationPreferences>
  listAccounts: () => Promise<WorkflowApprovalMediumAccount[]>
  refreshTargets: () => Promise<void>
  toast: (message: string) => void
}

let convergenceChecks = 0
let labelChecks = 0
let togglePuts = 0
let dialogPuts = 0
let teamsDialogPuts = 0
let staleUntargetedPuts = 0

function freshModel(): Model {
  return {
    lastOk: null,
    inFlight: 0,
    maxInFlight: 0,
    acceptedClicks: 0,
    acceptedRefreshes: 0,
    putBodies: [],
    externalFallbackAfterLastOk: false,
    lastAccounts: [],
    staleUntargetedPuts: 0,
    enabledToggleClicks: 0,
    okPuts: 0,
    lossyPutRan: false,
    hungPutRan: false,
  }
}

function startRequest(m: Model) {
  m.inFlight += 1
  m.maxInFlight = Math.max(m.maxInFlight, m.inFlight)
}

/**
 * S3: the toggle names only the fallback, plus the marker exactly when it turns
 * the fallback on; the dialog names exactly the medium and the account.
 */
function s3Violation(kind: SendKind, body: Record<string, unknown>): string | null {
  const keys = Object.keys(body).sort()
  const expected =
    kind === 'dialog'
      ? ['preferredAccountId', 'preferredMedium']
      : body.channelFallbackEnabled === true
        ? ['channelFallbackEnabled', 'channelFallbackOptIn']
        : ['channelFallbackEnabled']
  const markerOk =
    kind === 'dialog' || body.channelFallbackEnabled !== true || body.channelFallbackOptIn === true
  if (JSON.stringify(keys) === JSON.stringify(expected) && markerOk) return null
  return `S3: ${kind} body ${JSON.stringify(body)} has keys ${JSON.stringify(keys)}, expected ${JSON.stringify(expected)}`
}

/**
 * S3b: the dialog names the medium of the account it names, or no medium with
 * no account. The reference is the fake server's account catalog, disabled
 * accounts included: an account's medium is set when the catalog is built and
 * never changes, while the list the page last received can be older than a
 * disconnect the page has not rendered yet.
 */
function s3bViolation(server: FakeServer, body: Record<string, unknown>): string | null {
  const accountId = body.preferredAccountId
  if (accountId === null) {
    return body.preferredMedium === null
      ? null
      : `S3b: dialog body ${JSON.stringify(body)} names a medium with no account`
  }
  const account = server.accounts.find(candidate => candidate.id === accountId)
  if (!account) {
    return `S3b: dialog body ${JSON.stringify(body)} names an account the catalog does not hold`
  }
  if (body.preferredMedium === account.medium) return null
  return (
    `S3b: dialog body ${JSON.stringify(body)} names account ${JSON.stringify(account.id)} ` +
    `of medium ${JSON.stringify(account.medium)} with medium ${JSON.stringify(body.preferredMedium)}`
  )
}

function createWorld(s: Scheduler): World {
  const w: World = {
    s,
    server: freshServer(),
    model: freshModel(),
    getCalls: 0,
    putCalls: 0,
    toasts: [],
    violations: [],
    pendingSend: null,
    failNextPut: false,
    applyThenFailNextPut: false,
    hangNextPut: false,
    // The answer is computed when the scheduler releases the request, so
    // events from other devices between send and answer are seen.
    get() {
      w.getCalls += 1
      startRequest(w.model)
      return w.s
        .schedule(Promise.resolve(), 'get-preferences')
        .then(() => {
          const view = serverView(w.server)
          w.model.lastOk = view
          w.model.externalFallbackAfterLastOk = false
          return view
        })
        .finally(() => {
          w.model.inFlight -= 1
        })
    },
    put(rawBody) {
      w.putCalls += 1
      const body = rawBody as Record<string, unknown>
      const send = w.pendingSend
      w.pendingSend = null
      if (!send) {
        w.violations.push(`PUT without an accepted click: ${JSON.stringify(body)}`)
        return new Promise<NotificationPreferences>(() => undefined)
      }
      w.model.putBodies.push({ kind: send.kind, body: { ...body } })
      const s3 = s3Violation(send.kind, body)
      if (s3) w.violations.push(s3)
      if (send.kind === 'dialog') {
        const s3b = s3bViolation(w.server, body)
        if (s3b) w.violations.push(s3b)
      }
      startRequest(w.model)
      if (w.hangNextPut) {
        // Never answered (apiSend has no timeout): stays in flight.
        w.hangNextPut = false
        w.model.hungPutRan = true
        return new Promise<NotificationPreferences>(() => undefined)
      }
      const fail = w.failNextPut
      const applyThenFail = w.applyThenFailNextPut
      w.failNextPut = false
      w.applyThenFailNextPut = false
      return w.s
        .schedule(Promise.resolve(), `put-${send.kind}`)
        .then(() => {
          if (fail) throw apiError(500, 'Internal Server Error', 'internal_error')
          // Snapshot when the scheduler releases the PUT: other devices' writes
          // between send and release are in it.
          const before = serverView(w.server)
          const untargeted = UNTARGETED_FIELDS[send.kind]
          const stale = untargeted.some(field => send.held[field] !== before[field])
          const view = applyPut(w.server, body)
          if (stale) w.model.staleUntargetedPuts += 1
          // S1/S5: the PUT changed no field its control does not target, so a
          // value another device wrote after this page's read survives it.
          for (const field of untargeted) {
            if (view[field] !== before[field]) {
              w.violations.push(
                `S1/S5: ${send.kind} PUT ${JSON.stringify(body)} changed ${field} from ` +
                  `${JSON.stringify(before[field])} to ${JSON.stringify(view[field])} ` +
                  `(held ${JSON.stringify(send.held[field])})`
              )
            }
          }
          if (applyThenFail) {
            w.model.lossyPutRan = true
            throw new TypeError('Failed to fetch')
          }
          w.model.lastOk = view
          w.model.externalFallbackAfterLastOk = false
          w.model.okPuts += 1
          return view
        })
        .finally(() => {
          w.model.inFlight -= 1
        })
    },
    listAccounts() {
      return w.s.schedule(Promise.resolve(), 'list-accounts').then(() => {
        const accounts = w.server.accounts.map(account => ({
          id: account.id,
          userId: 'user-1',
          medium: account.medium,
          providerUserId: `provider-${account.id}`,
          providerWorkspaceId: null,
          providerChannelId: `channel-${account.id}`,
          displayName: account.id,
          disabledAt: account.disabled ? '2026-12-01T00:00:00.000Z' : null,
          targets: [target],
        }))
        w.model.lastAccounts = accounts
        return accounts
      })
    },
    refreshTargets() {
      return w.s.schedule(Promise.resolve(), 'refresh-targets')
    },
    toast(message) {
      w.toasts.push(message)
    },
  }
  return w
}

// ── DOM helpers ─────────────────────────────────────────────────────────────

// A browser dispatches no user click to a disabled form control. jsdom's
// synthetic click still toggles a disabled checkbox and React then fires its
// onChange, so every command clicks through here: the command always clicks,
// and the control's own `disabled` decides whether the click lands.
function userClick(element: HTMLElement): boolean {
  if ((element as HTMLInputElement | HTMLButtonElement).disabled) return false
  fireEvent.click(element)
  return true
}

const dialogOpen = () => screen.queryByRole('dialog', { name: 'Edit preferred approval channel' })
const fallbackCheckbox = () =>
  screen.queryByRole('checkbox', { name: FALLBACK_LABEL }) as HTMLInputElement | null

async function flush() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

/** Rest: every scheduled answer landed; only a hung PUT may stay in flight. */
async function rest(w: World) {
  for (let pass = 0; pass < 500; pass += 1) {
    if (w.s.count() > 0) {
      await act(async () => {
        await w.s.waitOne()
      })
      continue
    }
    await flush()
    if (w.s.count() === 0) return
  }
  throw new Error('the page did not come to rest within 500 passes')
}

// ── Commands ────────────────────────────────────────────────────────────────

type Cmd = AsyncCommand<Model, World>

abstract class PageEvent implements Cmd {
  check() {
    return true
  }
  abstract run(m: Model, w: World): Promise<void>
  abstract toString(): string
}

class ClickToggle extends PageEvent {
  async run(m: Model, w: World) {
    if (dialogOpen()) return
    const checkbox = fallbackCheckbox()
    if (!checkbox) return
    if (!checkbox.disabled && m.lastOk) {
      w.pendingSend = { kind: 'toggle', held: m.lastOk }
    }
    if (userClick(checkbox)) {
      m.acceptedClicks += 1
      m.enabledToggleClicks += 1
    }
    w.pendingSend = null
    await flush()
  }
  toString() {
    return 'ClickToggle'
  }
}

class OpenEdit extends PageEvent {
  async run() {
    if (dialogOpen()) return
    const edit = screen.queryByRole('button', { name: 'Edit preferred channel' })
    if (!edit) return
    userClick(edit)
    await flush()
  }
  toString() {
    return 'OpenEdit'
  }
}

class DialogSave extends PageEvent {
  constructor(readonly accountId: string) {
    super()
  }
  async run(m: Model, w: World) {
    const dialog = dialogOpen()
    if (!dialog) return
    const select = within(dialog).getByRole('combobox', { name: 'Preferred channel' })
    const values = Array.from((select as HTMLSelectElement).options).map(option => option.value)
    if (values.includes(this.accountId)) {
      fireEvent.change(select, { target: { value: this.accountId } })
    }
    const save = within(dialog).getByRole('button', { name: /^(Save|Saving…)$/ })
    if (!(save as HTMLButtonElement).disabled && m.lastOk) {
      w.pendingSend = { kind: 'dialog', held: m.lastOk }
    }
    if (userClick(save)) m.acceptedClicks += 1
    w.pendingSend = null
    await flush()
  }
  toString() {
    return `DialogSave(${JSON.stringify(this.accountId)})`
  }
}

class DialogDismiss extends PageEvent {
  async run() {
    const dialog = dialogOpen()
    if (!dialog) return
    userClick(within(dialog).getByRole('button', { name: 'Cancel' }))
    await flush()
  }
  toString() {
    return 'DialogDismiss'
  }
}

class ClickRefresh extends PageEvent {
  async run(m: Model) {
    if (dialogOpen()) return
    const refresh = screen.queryByRole('button', { name: /^Refresh(ing)? approval channels$/ })
    if (!refresh) return
    if (userClick(refresh)) m.acceptedRefreshes += 1
    await flush()
  }
  toString() {
    return 'ClickRefresh'
  }
}

class ExternalDisconnect extends PageEvent {
  constructor(readonly accountId: string) {
    super()
  }
  async run(_m: Model, w: World) {
    disconnectAccount(w.server, this.accountId)
  }
  toString() {
    return `ExternalDisconnect(${this.accountId})`
  }
}

class ExternalReconnect extends PageEvent {
  constructor(readonly accountId: string) {
    super()
  }
  async run(_m: Model, w: World) {
    reconnectAccount(w.server, this.accountId)
  }
  toString() {
    return `ExternalReconnect(${this.accountId})`
  }
}

class ExternalSetFallback extends PageEvent {
  constructor(readonly value: boolean) {
    super()
  }
  async run(m: Model, w: World) {
    // Another surface's PUT: turning the fallback on carries the marker.
    applyPut(
      w.server,
      this.value
        ? { channelFallbackEnabled: true, channelFallbackOptIn: true }
        : { channelFallbackEnabled: false }
    )
    m.externalFallbackAfterLastOk = true
  }
  toString() {
    return `ExternalSetFallback(${this.value})`
  }
}

class ExternalSetMedium extends PageEvent {
  constructor(readonly medium: NotificationPreferenceMedium | null) {
    super()
  }
  async run(_m: Model, w: World) {
    // Another surface's PUT naming only the medium. It offers only a medium the
    // user has an active account for, so the server accepts it.
    if (
      this.medium !== null &&
      !activeAccounts(w.server).some(account => account.medium === this.medium)
    ) {
      return
    }
    applyPut(w.server, { preferredMedium: this.medium })
  }
  toString() {
    return `ExternalSetMedium(${JSON.stringify(this.medium)})`
  }
}

class ExternalSetAccount extends PageEvent {
  constructor(readonly accountId: string | null) {
    super()
  }
  async run(_m: Model, w: World) {
    // Another surface's PUT naming only the account. It offers only an active
    // account, so the server accepts it.
    if (
      this.accountId !== null &&
      !activeAccounts(w.server).some(account => account.id === this.accountId)
    ) {
      return
    }
    applyPut(w.server, { preferredAccountId: this.accountId })
  }
  toString() {
    return `ExternalSetAccount(${JSON.stringify(this.accountId)})`
  }
}

class FailNextPut extends PageEvent {
  async run(_m: Model, w: World) {
    w.failNextPut = true
  }
  toString() {
    return 'FailNextPut'
  }
}

class ApplyThenFailNextPut extends PageEvent {
  async run(_m: Model, w: World) {
    w.applyThenFailNextPut = true
  }
  toString() {
    return 'ApplyThenFailNextPut'
  }
}

class HangNextPut extends PageEvent {
  async run(_m: Model, w: World) {
    w.hangNextPut = true
  }
  toString() {
    return 'HangNextPut'
  }
}

class ResolveOne extends PageEvent {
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

const accountId = fc.constantFrom<string>(...ACCOUNT_IDS)
const cmd = (command: Cmd) => fc.constant(command)

// Weighted draw: a stale untargeted field needs another device's write to the
// field a control does not target between the page's last answer and the
// release of that control's PUT, so the external writes and the two controls
// are drawn often. A hung PUT disables the page for the rest of the run, so it
// is drawn rarely.
const weighted = (weight: number, arbitrary: fc.Arbitrary<Cmd>) => ({ weight, arbitrary })
const commands: fc.Arbitrary<Cmd>[] = [
  fc.oneof(
    weighted(20, cmd(new ClickToggle())),
    weighted(30, cmd(new ResolveOne())),
    weighted(15, cmd(new OpenEdit())),
    weighted(
      25,
      fc.constantFrom<string>('', ...ACCOUNT_IDS).map(id => new DialogSave(id) as Cmd)
    ),
    weighted(5, cmd(new DialogDismiss())),
    weighted(5, cmd(new ClickRefresh())),
    weighted(
      3,
      accountId.map(id => new ExternalDisconnect(id) as Cmd)
    ),
    weighted(
      3,
      accountId.map(id => new ExternalReconnect(id) as Cmd)
    ),
    weighted(8, cmd(new ExternalSetFallback(false))),
    weighted(4, cmd(new ExternalSetFallback(true))),
    weighted(
      6,
      fc
        .constantFrom<NotificationPreferenceMedium | null>(null, 'telegram', 'slack', 'teams')
        .map(medium => new ExternalSetMedium(medium) as Cmd)
    ),
    weighted(
      6,
      fc
        .constantFrom<string | null>(null, ...ACCOUNT_IDS)
        .map(id => new ExternalSetAccount(id) as Cmd)
    ),
    weighted(3, cmd(new FailNextPut())),
    weighted(3, cmd(new ApplyThenFailNextPut())),
    weighted(1, cmd(new HangNextPut()))
  ),
]

// ── Checks at rest ──────────────────────────────────────────────────────────

function checkAtRest(w: World) {
  const m = w.model
  expect(w.violations).toEqual([])

  // N6: one preferences request in flight at most.
  expect(m.maxInFlight).toBeLessThanOrEqual(1)

  // S3 (the key set of every body), S3b (the dialog's medium is its account's)
  // and S1/S5 (no untargeted field changed by a PUT) are checked when each PUT
  // is sent and released; their failures are in `w.violations` above.

  // N8 / L1: the checkbox shows the last successful answer.
  const checkbox = fallbackCheckbox()
  if (checkbox) {
    expect(m.lastOk).not.toBeNull()
    expect(checkbox.checked).toBe(m.lastOk!.channelFallbackEnabled)
  }

  // L1: the preferred channel label shows the last successful answer, judged
  // against the accounts list the page last received. Excluded: an answer
  // naming an account that list does not hold active (R58, or a list older
  // than the answer), and a medium with no account (R60). Every account here
  // carries the page's only approval target, so none is outside the targets.
  const edit = screen.queryByRole('button', { name: 'Edit preferred channel' })
  if (edit && m.lastOk) {
    const heldId = m.lastOk.preferredAccountId
    const named =
      heldId === null
        ? null
        : (m.lastAccounts.find(account => account.id === heldId && !account.disabledAt) ?? null)
    const excluded =
      (heldId !== null && named === null) || (m.lastOk.preferredMedium !== null && heldId === null)
    if (!excluded) {
      labelChecks += 1
      const label = edit.parentElement?.querySelector('span')
      expect(label?.textContent).toBe(named ? preferredAccountOptionLabel(named) : AUTOMATIC_LABEL)
    }
  }

  // L4: one success toast per successful PUT answer.
  expect(w.toasts).toHaveLength(m.okPuts)

  // K1: one PUT per accepted click, one GET per mount and accepted refresh.
  expect(w.putCalls).toBe(m.acceptedClicks)
  expect(w.getCalls).toBe(1 + m.acceptedRefreshes)

  // Convergence of the fallback value, unless a lost answer, a hung request
  // or another device's write after the page's last answer intervened.
  if (!m.lossyPutRan && !m.hungPutRan && !m.externalFallbackAfterLastOk) {
    convergenceChecks += 1
    expect(m.lastOk!.channelFallbackEnabled).toBe(serverView(w.server).channelFallbackEnabled)
  }

  // Liveness: an enabled toggle click reached the network.
  if (m.enabledToggleClicks > 0) expect(w.putCalls).toBeGreaterThan(0)
}

// ── Property ────────────────────────────────────────────────────────────────

const RUNS = Number(process.env.PROFILE_PREFERENCES_ORACLE_RUNS ?? 300)
// Fixed by default so every run of the suite explores the same cases;
// PROFILE_PREFERENCES_ORACLE_SEED picks another, and `random` a fresh one.
const SEED_SETTING = process.env.PROFILE_PREFERENCES_ORACLE_SEED ?? '20261202'
const SEED = SEED_SETTING === 'random' ? undefined : Number(SEED_SETTING)
const PROPERTY_TIME_LIMIT_MS = 200_000

afterEach(() => {
  cleanup()
  network.world = null
})

describe('ApprovalChannelsContent — model-based oracle', () => {
  it('feeds the fake account ids the server accepts', () => {
    for (const id of ACCOUNT_IDS) expect(id).toMatch(SERVER_ACCOUNT_ID_RE)
  })

  it(
    'page preferences controller model',
    async () => {
      convergenceChecks = 0
      labelChecks = 0
      togglePuts = 0
      dialogPuts = 0
      teamsDialogPuts = 0
      staleUntargetedPuts = 0
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.commands(commands, { maxCommands: 40, size: 'max' }),
          async (s, cmds) => {
            const w = createWorld(s)
            network.world = w
            try {
              await act(async () => {
                render(<ApprovalChannelsContent />)
              })
              await rest(w)
              await fc.asyncModelRun(() => ({ model: w.model, real: w }), cmds)
              await rest(w)
              checkAtRest(w)
              staleUntargetedPuts += w.model.staleUntargetedPuts
              togglePuts += w.model.putBodies.filter(put => put.kind === 'toggle').length
              dialogPuts += w.model.putBodies.filter(put => put.kind === 'dialog').length
              teamsDialogPuts += w.model.putBodies.filter(
                put => put.kind === 'dialog' && put.body.preferredAccountId === TEAMS_ACCOUNT_ID
              ).length
            } finally {
              cleanup()
              network.world = null
            }
          }
        ),
        {
          numRuns: RUNS,
          seed: SEED,
          verbose: 1,
          interruptAfterTimeLimit: PROPERTY_TIME_LIMIT_MS,
          markInterruptAsFailure: true,
        }
      )
      process.stdout.write(
        `profile preferences oracle: ${RUNS} runs, ${togglePuts} toggle PUTs, ` +
          `${dialogPuts} dialog PUTs (${teamsDialogPuts} naming the Teams account), ` +
          `${staleUntargetedPuts} PUTs released over ` +
          `an untargeted field another device changed, ${labelChecks} label checks ` +
          `at rest, ${convergenceChecks} convergence checks at rest\n`
      )
      // Witnesses: both controls sent PUTs, S3b saw a Teams pick, the label
      // check ran, and S1/S5 were checked on PUTs whose page held an older
      // value of an untargeted field.
      expect(togglePuts).toBeGreaterThan(0)
      expect(dialogPuts).toBeGreaterThan(0)
      expect(teamsDialogPuts).toBeGreaterThan(0)
      expect(labelChecks).toBeGreaterThan(0)
      expect(staleUntargetedPuts).toBeGreaterThan(0)
    },
    PROPERTY_TIME_LIMIT_MS + 30_000
  )
})
