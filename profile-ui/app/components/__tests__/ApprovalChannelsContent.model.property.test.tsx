import React from 'react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import fc, { type AsyncCommand, type Scheduler } from 'fast-check'
import type {
  ApprovalChannelTarget,
  WorkflowApprovalMediumAccount,
} from '@/app/types/approvalChannels'
import type {
  NotificationPreferenceMedium,
  NotificationPreferences,
  UpdateNotificationPreferencesInput,
} from '@/app/types/profile'
import { ApprovalChannelsContent } from '../../settings/ApprovalChannelsContent'

/*
 * Model-based oracle for the approval channels page. It drives the real page
 * (with the real CheckboxField, SingleValueEditDialog and DialogShell) with
 * generated user events and events from other devices, while `fc.scheduler()`
 * decides when every network answer lands. A fake server applies the
 * preferences PUT rules in the server's order, including the opt-in rule
 * (`channel_fallback_opt_in_required`). At rest the page is compared against a
 * small reference model of what the page sent and what it was answered.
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

const STALE_SETTINGS_MESSAGE =
  'Your notification settings changed since this page loaded. Cancel, refresh the page, and try again.'
const FALLBACK_LABEL = /^Also send plugin notifications to my external channel/

// ── Fake server ─────────────────────────────────────────────────────────────

interface ServerAccount {
  id: string
  medium: NotificationPreferenceMedium
  disabled: boolean
}

interface Server {
  medium: NotificationPreferenceMedium | null
  accountId: string | null
  fallback: boolean
  accounts: ServerAccount[]
}

const ACCOUNT_IDS = ['account-telegram', 'account-slack'] as const

function freshServer(): Server {
  return {
    medium: null,
    accountId: null,
    fallback: false,
    accounts: [
      { id: ACCOUNT_IDS[0], medium: 'telegram', disabled: false },
      { id: ACCOUNT_IDS[1], medium: 'slack', disabled: false },
    ],
  }
}

/** The server's read: only usable values are reported. */
function serverView(server: Server): NotificationPreferences {
  const active = server.accounts.filter(account => !account.disabled)
  const verifiedMedia = [...new Set(active.map(account => account.medium))]
  return {
    preferredMedium: server.medium && verifiedMedia.includes(server.medium) ? server.medium : null,
    preferredAccountId: active.some(account => account.id === server.accountId)
      ? server.accountId
      : null,
    channelFallbackEnabled: server.fallback,
    verifiedMedia,
  }
}

function apiError(status: number, statusText: string, code: string) {
  return new ProfileApiError(status, code, `${status} ${statusText} - ${code}`)
}

/** The PUT rules, in the server's order. Returns the view or throws. */
function applyPut(server: Server, body: Record<string, unknown>): NotificationPreferences {
  if (body.channelFallbackOptIn !== undefined && typeof body.channelFallbackOptIn !== 'boolean') {
    throw apiError(400, 'Bad Request', 'invalid_channel_fallback_opt_in')
  }
  const active = server.accounts.filter(account => !account.disabled)
  const accountId = body.preferredAccountId
  if (accountId !== undefined && accountId !== null) {
    if (!active.some(account => account.id === accountId)) {
      throw apiError(400, 'Bad Request', 'preferred_account_not_found')
    }
  }
  const medium = body.preferredMedium as NotificationPreferenceMedium | null
  if (medium !== null && !active.some(account => account.medium === medium)) {
    throw apiError(400, 'Bad Request', 'preferred_medium_not_verified')
  }
  if (
    body.channelFallbackEnabled === true &&
    body.channelFallbackOptIn !== true &&
    server.fallback !== true
  ) {
    throw apiError(409, 'Conflict', 'channel_fallback_opt_in_required')
  }
  server.medium = medium
  if ('preferredAccountId' in body) server.accountId = (accountId as string | null) ?? null
  server.fallback = body.channelFallbackEnabled as boolean
  return serverView(server)
}

// ── World and reference model ───────────────────────────────────────────────

type SendKind = 'toggle' | 'dialog'

interface SentPut {
  kind: SendKind
  body: Record<string, unknown>
  heldAtSend: NotificationPreferences
}

interface Model {
  lastOk: NotificationPreferences | null
  inFlight: number
  maxInFlight: number
  acceptedClicks: number
  acceptedRefreshes: number
  putBodies: SentPut[]
  rejected409: number
  externalFallbackAfterLastOk: boolean
  lastDialogResult: 'ok' | '409' | 'other' | null
  lastDialogHeld: NotificationPreferences | null
  enabledToggleClicks: number
  okPuts: number
  lossyPutRan: boolean
  hungPutRan: boolean
}

interface World {
  s: Scheduler
  server: Server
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

let rejected409AcrossRuns = 0
let runsWith409 = 0
let staleDialogChecks = 0
let convergenceChecks = 0
let togglePuts = 0
let dialogPuts = 0

function freshModel(): Model {
  return {
    lastOk: null,
    inFlight: 0,
    maxInFlight: 0,
    acceptedClicks: 0,
    acceptedRefreshes: 0,
    putBodies: [],
    rejected409: 0,
    externalFallbackAfterLastOk: false,
    lastDialogResult: null,
    lastDialogHeld: null,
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
      w.model.putBodies.push({ kind: send.kind, body: { ...body }, heldAtSend: send.held })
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
          let view: NotificationPreferences
          try {
            view = applyPut(w.server, body)
          } catch (err) {
            if (err instanceof ProfileApiError && err.status === 409) {
              w.model.rejected409 += 1
            }
            throw err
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
        .then(
          view => {
            if (send.kind === 'dialog') w.model.lastDialogResult = 'ok'
            return view
          },
          (err: unknown) => {
            if (send.kind === 'dialog') {
              w.model.lastDialogResult =
                err instanceof ProfileApiError && err.status === 409 ? '409' : 'other'
              w.model.lastDialogHeld = send.held
            }
            throw err
          }
        )
        .finally(() => {
          w.model.inFlight -= 1
        })
    },
    listAccounts() {
      return w.s.schedule(Promise.resolve(), 'list-accounts').then(() =>
        w.server.accounts.map(account => ({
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
      )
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
  async run(m: Model) {
    if (dialogOpen()) return
    const edit = screen.queryByRole('button', { name: 'Edit preferred channel' })
    if (!edit) return
    if (userClick(edit)) m.lastDialogResult = null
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
  async run(m: Model) {
    const dialog = dialogOpen()
    if (!dialog) return
    if (userClick(within(dialog).getByRole('button', { name: 'Cancel' }))) {
      m.lastDialogResult = null
    }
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
    const account = w.server.accounts.find(candidate => candidate.id === this.accountId)!
    account.disabled = true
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
    const account = w.server.accounts.find(candidate => candidate.id === this.accountId)!
    account.disabled = false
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
    w.server.fallback = this.value
    m.externalFallbackAfterLastOk = true
  }
  toString() {
    return `ExternalSetFallback(${this.value})`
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

// Weighted draw: a 409 needs the page to hold `true` while the server holds
// `false` (ExternalSetFallback(false) after an opt-in) and then a dirty dialog
// save and its answer, so those commands are drawn often. A hung PUT disables
// the page for the rest of the run, so it is drawn rarely.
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
    weighted(12, cmd(new ExternalSetFallback(false))),
    weighted(3, cmd(new ExternalSetFallback(true))),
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

  // N7: what every body carries.
  for (const { kind, body, heldAtSend } of m.putBodies) {
    if (kind === 'toggle') {
      expect('preferredAccountId' in body).toBe(false)
      expect(body.preferredMedium).toBe(heldAtSend.preferredMedium)
      expect('channelFallbackOptIn' in body).toBe(body.channelFallbackEnabled === true)
      if (body.channelFallbackEnabled === true) expect(body.channelFallbackOptIn).toBe(true)
    } else {
      expect(body.channelFallbackEnabled).toBe(heldAtSend.channelFallbackEnabled)
      expect('channelFallbackOptIn' in body).toBe(false)
    }
  }

  // N8 / L4: the checkbox shows the last successful answer.
  const checkbox = fallbackCheckbox()
  if (checkbox) {
    expect(m.lastOk).not.toBeNull()
    expect(checkbox.checked).toBe(m.lastOk!.channelFallbackEnabled)
  }
  // L4: one success toast per successful PUT answer.
  expect(w.toasts).toHaveLength(m.okPuts)

  // R83: a stale echo refused with 409 keeps the dialog open with the message.
  const dialog = dialogOpen()
  if (m.lastDialogResult === '409' && dialog) {
    staleDialogChecks += 1
    expect(within(dialog).getByText(STALE_SETTINGS_MESSAGE)).toBeInTheDocument()
    expect(m.lastOk!.channelFallbackEnabled).toBe(m.lastDialogHeld!.channelFallbackEnabled)
  }

  // K1: one PUT per accepted click, one GET per mount and accepted refresh.
  expect(w.putCalls).toBe(m.acceptedClicks)
  expect(w.getCalls).toBe(1 + m.acceptedRefreshes)

  // Convergence of the fallback value, unless a lost answer, a hung request
  // or another device's write after the page's last answer intervened.
  if (!m.lossyPutRan && !m.hungPutRan && !m.externalFallbackAfterLastOk) {
    convergenceChecks += 1
    expect(m.lastOk!.channelFallbackEnabled).toBe(w.server.fallback)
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
  it(
    'page preferences controller model',
    async () => {
      rejected409AcrossRuns = 0
      runsWith409 = 0
      staleDialogChecks = 0
      convergenceChecks = 0
      togglePuts = 0
      dialogPuts = 0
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
              rejected409AcrossRuns += w.model.rejected409
              if (w.model.rejected409 > 0) runsWith409 += 1
              togglePuts += w.model.putBodies.filter(put => put.kind === 'toggle').length
              dialogPuts += w.model.putBodies.filter(put => put.kind === 'dialog').length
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
          `${dialogPuts} dialog PUTs, ${runsWith409} runs reached a 409, ` +
          `${rejected409AcrossRuns} 409 answers in total, ` +
          `${staleDialogChecks} stale-dialog checks at rest, ` +
          `${convergenceChecks} convergence checks at rest\n`
      )
      // The fake server's opt-in rule fired in generated runs, so the R83 and
      // N7 checks were reached with a stale page.
      expect(rejected409AcrossRuns).toBeGreaterThan(0)
    },
    PROPERTY_TIME_LIMIT_MS + 30_000
  )
})
