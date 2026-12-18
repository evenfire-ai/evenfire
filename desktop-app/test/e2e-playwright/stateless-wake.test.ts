/// <reference path="../../src/renderer.d.ts" />
// Desktop wake-on-selection and recovery UX for a suspended stateless host.
//
// This spec is the final Playwright phase of scripts/e2e/e2e-stateless-suspend-wake.sh.
// It drives the real Desktop app through the existing authenticated route and
// verifies that the session list leaves the host asleep, the wake on selection,
// conversation continuity, branch-aware wake/retry
// handling, and composer recovery. The bash phase owns the Kubernetes
// suspended-host precondition before Electron starts; this spec must run through
// that combined gate rather than being reported as a standalone cold-start test.
//
// One Electron app is shared by the serial scenarios of a pass (worker-scoped
// fixtures below), so a pass logs in through the UI once. control-api charges
// every password attempt, successful ones included, against a 5-per-15-minutes
// budget (control-api/src/services/auth/passwordAdmissionState.ts): pass 1
// spends global setup + this login + the Scenario 4 re-login = 3, pass 2 = 2.
//
// Chat identity uses the contracts this renderer exposes: a chat is renamed to
// a run-scoped title through the sidebar, reopened with its `Open <title>`
// row, recognised as active by `.nav-latest-session.active`, and mapped to its
// chat id through the renderer bridge (`window.clerum.chat.list`), the same id
// the host lists in `rpc.listSessions`. This renderer does not keep cached
// sessions visible during a catalog refresh, so no scenario asserts it; that
// behaviour is tracked by #827 (with #1109).
import { type ElectronApplication, type Page, type TestInfo, test as base } from '@playwright/test'
import { expect, launchFreshElectron, loginAs } from './fixtures.js'
import { agentDisplayName } from './helpers/agentIdentity.js'
import { startAgentChatFromFleet } from './helpers/agentNavigation.js'
import { fleetRowHostRefs } from './helpers/fleetRowHostRefs.js'
import { openAgentsPage } from './navigationHelpers.js'

const HOST_REF =
  process.env.E2E_STATELESS_HOST_REF || process.env.E2E_HOST_REF || 'chatllm-stateless'

// The seeded Desktop user reused for the logout/login continuity leg (§15.5
// step 10). Same historical env name the fixtures use; the leg drives the
// visible email/password screen via loginAs() — no Keychain, no storage injection.
const E2E_EMAIL = process.env.E2E_DEV_LOGIN_EMAIL || 'test@clerum.io'

// One app and one UI login per pass (see the header). `dialogs` stays
// test-scoped: each scenario records the dialogs raised during its own journey
// and removes its listener, so listeners do not pile up on the shared page.
const test = base.extend<{ dialogs: string[] }, { sharedApp: ElectronApplication; appPage: Page }>({
  sharedApp: [
    async ({}, use) => {
      const app = await launchFreshElectron()
      try {
        // Before the login, so the boot's own calls are recorded too.
        await recordHostIpc(app)
        await use(app)
      } finally {
        await app.close()
      }
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  appPage: [
    async ({ sharedApp }, use) => {
      const page = await sharedApp.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await loginAs(page, E2E_EMAIL)
      await use(page)
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  dialogs: async ({ appPage }, use) => {
    const seen: string[] = []
    const onDialog = (dialog: import('@playwright/test').Dialog) => {
      seen.push(dialog.message())
      void dialog.dismiss()
    }
    appPage.on('dialog', onDialog)
    try {
      await use(seen)
    } finally {
      appPage.off('dialog', onDialog)
    }
  },
})

// Scenario 4 names its two chats with a run id shared by both passes, so the
// second pass (a new Electron process) finds the same chats. The bash gate
// passes its RUN_ID to both passes.
function sessionTitle(label: 'A' | 'B'): string {
  const runId = process.env.E2E_STATELESS_RUN_ID
  if (!runId) {
    throw new Error(
      '[stateless-wake] E2E_STATELESS_RUN_ID is not set — scripts/e2e/e2e-stateless-suspend-wake.sh ' +
        'passes the same id to both Playwright passes so cycle 2 can find the cycle-1 chats.'
    )
  }
  return `stateless-wake ${runId} ${label}`
}

// Which suspend/wake cycle this Playwright pass is proving. The bash gate runs
// the spec twice: cycle 1 (every scenario except the repeat-cycle one) and,
// after a second force_idle_and_suspend, cycle 2 (only the repeat-cycle scenario,
// selected by grep). §15.5 step 11 excludes a one-shot cache artifact.
const STATELESS_CYCLE = process.env.E2E_STATELESS_CYCLE || '1'

// UUID shape used to validate visible chat identities before asserting on them.
const CHAT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// Suite-level record of which wake branch each scenario actually took, so a
// fully-warm pass (no scenario ever hit replicas 0 under an active suspend
// precondition) FAILS loudly instead of passing silently (N1). resolveWakeOutcome
// feeds this through recordMode; the afterAll below is the gate.
const recordedWakeModes: Array<{ scenario: string; mode: 'warm' | 'cold' }> = []

// A defensive wake/retry can still occur if readiness changes during a send.
// Give that visible state and response one bounded deadline; never poll.
const WAKE_VISIBLE_TIMEOUT = 270_000
// A single LLM turn (after the host is warm) — used for retry-then-reply and
// composer-recovery waits so a targeted assertion fails before the outer
// test.setTimeout, giving a precise failure rather than a blanket timeout.
const TURN_TIMEOUT = 120_000
const CATALOG_WAKE_TIMEOUT = 90_000
// Scenario 0 samples the wake-free status probe for this long while only the
// session list is shown: a host the list woke would answer within it.
const SCENARIO0_ASLEEP_WINDOW_MS = 60_000
const SCENARIO0_SAMPLE_INTERVAL_MS = 5_000
// Scenario 4 re-suspends the host in-spec before its cold burst: Scenario 0
// ends by selecting a chat of the agent, which wakes it and consumes the bash
// gate's one-shot suspended precondition, so the cold contract needs a fresh
// replicas-0 state. A FIXED bounded idle at the
// ceiling (no early probe — a probe is itself a wake that would burn the cold
// state) lets the aggressive HCC test cadences (idle floor 1m + drain + poll,
// set by the bash gate) scale the host to 0. Deterministic over fast, per the
// realism-over-speed directive.
const SCENARIO4_IDLE_RESUSPEND_MS = 180_000

test.describe.configure({ mode: 'serial' })

type HostRuntimeSignal = {
  hostRef: string
  ready: boolean
  agentState: string | null
  observedAt: string | null
  error: string | null
}

// The row shows only the agent's display name, so the hostRef is addressed by
// its `data-agent-ref` attribute.
const statelessAgentRow = (appPage: import('@playwright/test').Page) =>
  appPage.locator(`.agents-table-row-clickable[data-agent-ref=${JSON.stringify(HOST_REF)}]`)

// The chat the bash phase's turns wrote on HOST_REF, and a token only the
// input of its last turn carries. The bash gate passes both, so Scenario 0 can
// require that exact session in the list and open it.
function seededSession(): { chatId: string; marker: string } {
  const chatId = process.env.E2E_STATELESS_SEEDED_CHAT_ID
  const marker = process.env.E2E_STATELESS_SEEDED_MARKER
  if (!chatId || !marker) {
    throw new Error(
      '[stateless-wake] E2E_STATELESS_SEEDED_CHAT_ID / E2E_STATELESS_SEEDED_MARKER are not set — ' +
        'scripts/e2e/e2e-stateless-suspend-wake.sh passes the thread its turns wrote and the token ' +
        'of its last input.'
    )
  }
  return { chatId, marker }
}

const seededSessionRow = (appPage: Page, chatId: string) =>
  appPage.locator(
    `[data-testid="latest-session-row"][data-agent-ref=${JSON.stringify(HOST_REF)}]` +
      `[data-chat-id=${JSON.stringify(chatId)}]`
  )

async function openStatelessAgent(appPage: import('@playwright/test').Page): Promise<void> {
  await openAgentsPage(appPage)
  const agentLink = statelessAgentRow(appPage)
  const emptyState = appPage.locator('text=No agents available')
  await expect(agentLink.or(emptyState)).toBeVisible({ timeout: 20_000 })
  if (await emptyState.isVisible()) {
    throw new Error(
      `[stateless-wake] No agents available for the E2E user — the stateless host "${HOST_REF}" ` +
        `is not associated. Run scripts/e2e/seed-stateless-host.sh before this spec.`
    )
  }

  const agentRow = agentLink
  await expect(
    agentRow,
    `[stateless-wake] Expected authorized agent row for "${HOST_REF}" in Desktop Agents.`
  ).toBeVisible({ timeout: 20_000 })

  await startAgentChatFromFleet(appPage, HOST_REF)
}

// The bash phase establishes the FIRST suspended-host precondition before
// Electron starts: E2E_STATELESS_SUSPENDED is set only after the enclosing bash
// gate has proved state=suspended, replicas=0, and no running host pod. The
// session list comes from the session catalog and does not wake any host;
// Scenario 0 ends by selecting a chat of the agent, which legitimately WAKES the
// host and consumes that one-shot cold state. Scenario 4 therefore re-establishes a
// fresh replicas-0 state in-spec with a deliberate FIXED bounded idle (see
// SCENARIO4_IDLE_RESUSPEND_MS) — mirroring the real user journey (idle → the host
// suspends under the aggressive HCC test cadences → the user returns and bursts).
// This spec still never queries Kubernetes: the cold burst's own wake response
// (probeStatelessWake → 202 'wake-requested', control-api Postgres-backed) is the
// authoritative replicas-0 proof, not a K8s read. resolveWakeOutcome still drives the
// message retry/response verification in Scenario 4 and Scenario 5, but is no longer
// the mode oracle. Desktop wakes the host when the user selects one of its chats.
function requireSuspendPrecondition(): void {
  if (process.env.E2E_STATELESS_SUSPENDED !== '1') {
    throw new Error(
      '[stateless-wake] E2E_STATELESS_SUSPENDED!=1 — the bash phase must scale the stateless ' +
        'host to 0 and confirm the >=1-minute idle floor before this measured journey runs. ' +
        'Refusing to run a journey that would race the idle floor and silently take a warm path.'
    )
  }
}

type HostIpcCall = { channel: string; hostRef: string; at: number }

// The renderer bridge is frozen by the context bridge, so the calls that reach
// a host are recorded in main: the handlers of the two host channels the old
// session list used are wrapped where Electron keeps them.
const RECORDED_HOST_CHANNELS = ['rpc:listSessions', 'rpc:wakeHost'] as const

async function recordHostIpc(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ ipcMain }, channels) => {
    const handlers = (
      ipcMain as unknown as {
        _invokeHandlers?: Map<string, (event: unknown, ...args: unknown[]) => unknown>
      }
    )._invokeHandlers
    if (!handlers) throw new Error('[stateless-wake] ipcMain handlers are not reachable')
    const calls: Array<{ channel: string; hostRef: string; at: number }> = []
    ;(globalThis as { __hostIpcCalls?: typeof calls }).__hostIpcCalls = calls
    for (const channel of channels) {
      const handler = handlers.get(channel)
      if (!handler) throw new Error(`[stateless-wake] no handler for ${channel}`)
      handlers.set(channel, (event, ...args) => {
        const first = args[0]
        const hostRef =
          typeof first === 'string'
            ? first
            : String((first as { hostRef?: unknown } | undefined)?.hostRef ?? '')
        calls.push({ channel, hostRef, at: Date.now() })
        return handler(event, ...args)
      })
    }
  }, RECORDED_HOST_CHANNELS)
}

async function hostIpcCalls(app: ElectronApplication): Promise<HostIpcCall[]> {
  return app.evaluate(() => {
    const calls = (globalThis as { __hostIpcCalls?: HostIpcCall[] }).__hostIpcCalls
    // A missing recorder must not read as "no host was called".
    if (!calls) throw new Error('[stateless-wake] the host-call recorder is not installed')
    return calls.slice()
  })
}

/** The agent of the active row of the session list, if any. */
async function activeSessionAgent(appPage: Page): Promise<string | null> {
  return appPage
    .locator('.nav-latest-session.active')
    .first()
    .getAttribute('data-agent-ref', { timeout: 1_000 })
    .catch(() => null)
}

/**
 * Every agent whose chat the boot auto-select opened, once the selection held
 * still for three samples. The session the bash phase's turns wrote must be on
 * screen first: without it the scenario would watch a host sleep with nothing
 * shown that could wake it, and any other agent's row would stand in for it.
 */
async function settledBootSelection(appPage: Page, seededChatId: string): Promise<Set<string>> {
  const opened = new Set<string>()
  await expect(
    seededSessionRow(appPage, seededChatId),
    `[stateless-wake] The session list must show the session the bash phase wrote on "${HOST_REF}" ` +
      `(${seededChatId}) before Scenario 0 can claim that showing it leaves the host asleep.`
  ).toBeVisible({ timeout: 30_000 })
  let previous = await activeSessionAgent(appPage)
  if (previous) opened.add(previous)
  let stable = 0
  for (let sample = 0; sample < 30 && stable < 3; sample += 1) {
    await appPage.waitForTimeout(2_000)
    const current = await activeSessionAgent(appPage)
    if (current) opened.add(current)
    stable = current === previous ? stable + 1 : 0
    previous = current
  }
  return opened
}

async function visibleAgentHostRefs(appPage: import('@playwright/test').Page): Promise<string[]> {
  return appPage.locator('.agents-table-row-clickable').evaluateAll(fleetRowHostRefs)
}

async function readHostRuntimeSignal(
  appPage: import('@playwright/test').Page,
  hostRef: string,
  hostRefs: string[]
): Promise<HostRuntimeSignal> {
  return appPage.evaluate(
    async args => {
      try {
        const status = await window.clerum.rpc.getHostStatus(args.hostRef, args.hostRefs)
        const observedAt = typeof status.observedAt === 'string' ? status.observedAt : null
        const agentState = typeof status.agent?.state === 'string' ? status.agent.state : null
        const matchesRequestedHost = status.hostRef === args.hostRef
        return {
          hostRef: status.hostRef || args.hostRef,
          ready: Boolean(matchesRequestedHost && observedAt),
          agentState,
          observedAt,
          error: matchesRequestedHost
            ? null
            : `unexpected status hostRef=${status.hostRef || '<empty>'}`,
        }
      } catch (error) {
        return {
          hostRef: args.hostRef,
          ready: false,
          agentState: null,
          observedAt: null,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
    { hostRef, hostRefs }
  )
}

test('Scenario 0 — the session list leaves a suspended agent asleep until a chat is selected', async ({
  appPage,
  sharedApp,
}, testInfo) => {
  test.setTimeout(240_000)
  requireSuspendPrecondition()

  // The app starts on a chat tab, and the session list's auto-select may open
  // the newest catalog chat. Opening a chat wakes its host by design: if it
  // belongs to the stateless agent, its "suspended" samples cannot measure
  // anything, so they stop asserting, the window still runs in full for the
  // other hosts, and the scenario ends as skipped once their calls are
  // asserted, instead of passing without a measurement. Playwright still exits
  // 0 on a skip; the bash gate reads its JSON report and prints the scenario as
  // SKIPPED (not measured), never as PASSED.
  const seeded = seededSession()
  const bootOpened = await settledBootSelection(appPage, seeded.chatId)
  const statelessChatOpenedReason =
    `[stateless-wake] The session list auto-selected a chat of "${HOST_REF}", which wakes it by ` +
    'design: Scenario 0 cannot observe that host asleep in this run.'

  const agentNames = await test.step('open Agents without selecting a stateless chat', async () => {
    await openAgentsPage(appPage)
    await expect(appPage.getByRole('heading', { name: /^Agents$/ })).toBeVisible({
      timeout: 20_000,
    })
    await expect(
      statelessAgentRow(appPage),
      `[stateless-wake] Expected authorized agent row for "${HOST_REF}" before any stateless chat interaction.`
    ).toBeVisible({ timeout: 20_000 })
    const names = await visibleAgentHostRefs(appPage)
    expect(names, 'Agents page should expose at least one visible authorized agent').toContain(
      HOST_REF
    )
    return names
  })

  // The list is read from the session catalog, which never touches a host: no
  // wake and no host session listing happen for it. The wake-free status probe
  // is the observable — a suspended host stays unreachable for the whole window.
  const samples: HostRuntimeSignal[] = []
  await test.step('the stateless host stays suspended while only the list is shown', async () => {
    const deadline = Date.now() + SCENARIO0_ASLEEP_WINDOW_MS
    let statelessChatNoted = false
    while (Date.now() < deadline) {
      const signal = await readHostRuntimeSignal(appPage, HOST_REF, agentNames)
      samples.push(signal)
      // An auto-select that lands late still opens a chat: its agent is
      // excluded from the attribution below, like the boot's.
      const active = await activeSessionAgent(appPage)
      if (active) bootOpened.add(active)
      // Its host is then awake by design, so its samples stop asserting; the
      // window still runs to its end, because the attribution below must cover
      // every other host for the full window, not just until this chat opened.
      if (bootOpened.has(HOST_REF)) {
        if (!statelessChatNoted) {
          statelessChatNoted = true
          testInfo.annotations.push({
            type: 'stateless-chat-opened',
            description: statelessChatOpenedReason,
          })
        }
      } else {
        expect(
          signal.ready,
          `The session list must not wake "${HOST_REF}" before a chat is selected (sample ${samples.length}).`
        ).toBe(false)
      }
      await appPage.waitForTimeout(SCENARIO0_SAMPLE_INTERVAL_MS)
    }
  })

  // Since launch: a host listing or a wake that reached a host whose chat was
  // never opened can only come from the list. The active row is sampled every
  // few seconds, so a chat opened and left between two samples would read as
  // the list's; nothing in this window opens chats besides the auto-select.
  const listCalls = (await hostIpcCalls(sharedApp)).filter(call => !bootOpened.has(call.hostRef))
  expect(
    listCalls,
    'The session list must not list sessions on, nor wake, any host before a chat is selected.'
  ).toEqual([])
  if (bootOpened.has(HOST_REF)) {
    await attachListNoWakeSamples(testInfo, agentNames, bootOpened, samples)
    test.skip(true, statelessChatOpenedReason)
  }

  await test.step('opening the seeded session from the list wakes its host', async () => {
    const row = seededSessionRow(appPage, seeded.chatId)
    await expect(row).toBeVisible({ timeout: 20_000 })
    await row.getByRole('button', { name: /^Open / }).click()
    await expect(
      appPage.locator(`.nav-latest-session.active[data-chat-id=${JSON.stringify(seeded.chatId)}]`),
      'the seeded session must become the open chat'
    ).toBeVisible({ timeout: 30_000 })
    await expect
      .poll(async () => (await readHostRuntimeSignal(appPage, HOST_REF, agentNames)).ready, {
        timeout: CATALOG_WAKE_TIMEOUT,
        intervals: [500, 1_000, 2_000],
        message: `Selecting a chat of "${HOST_REF}" must wake its host.`,
      })
      .toBe(true)
    // Positive control for the recorder: the empty list of host calls above
    // only counts if a call it should see is seen.
    await expect
      .poll(
        async () =>
          (await hostIpcCalls(sharedApp)).some(
            call => call.channel === 'rpc:wakeHost' && call.hostRef === HOST_REF
          ),
        {
          timeout: 10_000,
          message: `The host-call recorder must record the wake that selecting "${HOST_REF}" sent.`,
        }
      )
      .toBe(true)
    // The woken host serves the session's own transcript: its last input is
    // there once, in the open chat.
    const lastInput = appPage
      .getByTestId('message-list')
      .getByTestId('user-message')
      .filter({ hasText: seeded.marker })
    await expect(
      lastInput,
      `the transcript of the seeded session must show its last input (${seeded.marker})`
    ).toHaveCount(1, { timeout: WAKE_VISIBLE_TIMEOUT })
    await expect(lastInput).toBeVisible()
  })

  await attachListNoWakeSamples(testInfo, agentNames, bootOpened, samples)
})

async function attachListNoWakeSamples(
  testInfo: TestInfo,
  agentNames: string[],
  bootOpened: Set<string>,
  samples: HostRuntimeSignal[]
): Promise<void> {
  const payload = {
    host_ref: HOST_REF,
    agentNames,
    bootOpened: [...bootOpened],
    samples,
  }
  console.log(`[StatelessListNoWake] ${JSON.stringify(payload)}`)
  await testInfo.attach('stateless-list-no-wake', {
    body: JSON.stringify(payload, null, 2),
    contentType: 'application/json',
  })
}

// A send exercises exactly one of two real branches. We resolve which one by
// racing the delivered-response signal against the waking-state affordance,
// then — on the failed branch — clicking "Retry last send" and awaiting the
// delivered response. Returns the mode actually taken so the caller can record
// it (the journey must not be silently bimodal about which path it measured).
async function resolveWakeOutcome(
  appPage: import('@playwright/test').Page,
  marker: string
): Promise<'warm' | 'cold'> {
  const wakingState = appPage.getByTestId('waking-state')
  const markerResponse = appPage.getByTestId('agent-response').filter({ hasText: marker }).last()

  // Race the two mutually-exclusive first outcomes under a single bound.
  const outcome = await Promise.race([
    markerResponse
      .waitFor({ state: 'visible', timeout: WAKE_VISIBLE_TIMEOUT })
      .then(() => 'warm' as const),
    wakingState
      .waitFor({ state: 'visible', timeout: WAKE_VISIBLE_TIMEOUT })
      .then(() => 'cold' as const),
  ])

  if (outcome === 'cold') {
    // Failed wake: waking-state is up, the message was NOT delivered. The reply
    // only lands after a manual retry (no auto-retry exists). Scope the button
    // to the waking-state block — the non-waking error branch renders its own
    // "Retry last send", so an unscoped name lookup would be ambiguous.
    const retry = wakingState.getByRole('button', { name: /retry last send/i })
    await expect(retry).toBeEnabled({ timeout: TURN_TIMEOUT })
    await retry.click()
    await expect(markerResponse).toBeVisible({ timeout: WAKE_VISIBLE_TIMEOUT })
  }

  await expect(markerResponse).toContainText(marker, { timeout: TURN_TIMEOUT })
  return outcome
}

async function recordMode(
  testInfo: import('@playwright/test').TestInfo,
  scenario: string,
  mode: 'warm' | 'cold',
  // Optional raw evidence for the derived mode (e.g. the authoritative wake
  // response behind a Scenario-4 classification). Merged into the emitted
  // [StatelessWakeJourney] line so the orchestrator audit reads the raw signal
  // alongside the derived verdict.
  extra?: Record<string, unknown>
): Promise<void> {
  // The per-scenario line is observability; the suite-level aggregate this feeds
  // (the afterAll below) IS a gate — a pass where no scenario ever took the cold
  // (replicas-0) branch under an active suspend precondition fails loudly (N1).
  recordedWakeModes.push({ scenario, mode })
  const line = { scenario, host_ref: HOST_REF, mode, ...(extra ?? {}) }
  console.log(`[StatelessWakeJourney] ${JSON.stringify(line)}`)
  await testInfo.attach(`stateless-wake-${scenario}-mode`, {
    body: JSON.stringify(line, null, 2),
    contentType: 'application/json',
  })
}

// N1 — orchestrator-level gate. When the bash phase proved the suspend
// precondition (replicas 0 + idle floor, E2E_STATELESS_SUSPENDED=1), at least one
// scenario in this pass MUST have resolved through the cold wake branch. A
// fully-warm pass means the journey never actually exercised a wake and must
// fail rather than pass silently. Scenarios that never send (Scenario 0) record
// nothing; if no scenario recorded a mode at all, the per-scenario failures
// already surface, so this gate stays quiet in that case.
test.afterAll(() => {
  if (process.env.E2E_STATELESS_SUSPENDED !== '1') return
  if (recordedWakeModes.length === 0) return
  const cold = recordedWakeModes.filter(entry => entry.mode === 'cold')
  expect(
    cold.length,
    `[stateless-wake] No scenario took the cold (replicas-0) wake branch while ` +
      `E2E_STATELESS_SUSPENDED=1. A fully-warm pass does not prove a wake and must fail. ` +
      `Recorded modes: ${JSON.stringify(recordedWakeModes)}`
  ).toBeGreaterThanOrEqual(1)
})

async function expectComposerIdleReady(
  appPage: import('@playwright/test').Page,
  chatInput: import('@playwright/test').Locator
) {
  const idleSendButton = appPage.getByRole('button', { name: /^send message$/i })

  await expect(chatInput).toBeVisible({ timeout: TURN_TIMEOUT })
  await expect(chatInput).toBeEnabled({ timeout: TURN_TIMEOUT })
  await expect(idleSendButton).toBeVisible({ timeout: TURN_TIMEOUT })
  await expect(idleSendButton).toBeDisabled()

  return idleSendButton
}

async function expectComposerAcceptsFreshInput(
  appPage: import('@playwright/test').Page,
  chatInput: import('@playwright/test').Locator,
  draft: string
) {
  const idleSendButton = await expectComposerIdleReady(appPage, chatInput)
  await chatInput.fill(draft)
  await expect(idleSendButton).toBeEnabled()
  return idleSendButton
}

test('Scenario 1 — a stateless conversation woken by its selection continues', async ({
  appPage,
  dialogs,
}, testInfo) => {
  test.setTimeout(360_000)

  // N5 — cheap env guard before any expensive UI navigation.
  requireSuspendPrecondition()
  await openStatelessAgent(appPage)

  const chatInput = appPage.getByTestId('chat-input')
  const sendButton = appPage.getByRole('button', { name: /send message/i })

  const wakeMarker = `WAKE_S1_${Date.now()}`
  await chatInput.fill(`Reply with exactly: ${wakeMarker}`)

  // Business signal — the user's message lands in the thread.
  await sendButton.click()
  await expect(
    appPage.getByTestId('message-list').getByText(`Reply with exactly: ${wakeMarker}`).first()
  ).toBeVisible({ timeout: 30_000 })

  // Resolve warm/hold-success vs failed-then-retry; either way the marker reply
  // must ultimately render. recordMode makes the branch explicit in the report.
  const mode = await resolveWakeOutcome(appPage, wakeMarker)
  await recordMode(testInfo, 'scenario-1', mode)

  // Composer returns to idle and accepts fresh input. Empty drafts intentionally
  // keep the send button disabled; filling a real draft is the user-visible
  // signal that the composer recovered.
  await expectComposerAcceptsFreshInput(appPage, chatInput, 'Recovered after wake')

  expect(dialogs).toHaveLength(0)
})

test('Scenario 2 — wake/retry branch handling is safe; composer never gets stuck', async ({
  appPage,
  dialogs,
}, testInfo) => {
  test.setTimeout(360_000)

  // N5 — cheap env guard before any expensive UI navigation.
  requireSuspendPrecondition()
  await openStatelessAgent(appPage)

  const chatInput = appPage.getByTestId('chat-input')
  const sendButton = appPage.getByRole('button', { name: /send message/i })

  const firstMarker = `WAKE_S2_A_${Date.now()}`
  await chatInput.fill(`Reply with exactly: ${firstMarker}`)
  await sendButton.click()

  // The invariant that holds on BOTH branches: the composer must never surface
  // an unhandled error dialog, and the marker reply must ultimately render —
  // directly on the warm branch, or after the manual "Retry last send" on the
  // failed branch (resolveWakeOutcome performs the click). If the failed branch
  // is taken, this is exactly the assertion that the waking-state affordance is
  // usable rather than a dead end.
  const firstMode = await resolveWakeOutcome(appPage, firstMarker)
  await recordMode(testInfo, 'scenario-2-first', firstMode)
  expect(dialogs).toHaveLength(0)

  // The composer must recover and accept a second send on the SAME thread.
  const recoveryMarker = `WAKE_S2_B_${Date.now()}`
  await expectComposerAcceptsFreshInput(appPage, chatInput, `Reply with exactly: ${recoveryMarker}`)
  await sendButton.click()

  const secondMode = await resolveWakeOutcome(appPage, recoveryMarker)
  await recordMode(testInfo, 'scenario-2-second', secondMode)

  await expectComposerIdleReady(appPage, chatInput)
  expect(dialogs).toHaveLength(0)
})

test('Scenario 3 — end-to-end wake journey (observability probe, not a latency gate)', async ({
  appPage,
  dialogs,
}, testInfo) => {
  test.setTimeout(360_000)

  // N5 — cheap env guard before any expensive UI navigation.
  requireSuspendPrecondition()
  await openStatelessAgent(appPage)

  const chatInput = appPage.getByTestId('chat-input')
  const sendButton = appPage.getByRole('button', { name: /send message/i })

  const marker = `WAKE_S3_${Date.now()}`
  const prompt = `Reply with exactly: ${marker}`
  await chatInput.fill(prompt)

  // t0 = the user's send click. All timings are measured from this instant,
  // mirroring what a human perceives.
  //
  // NOTE: these timings are an OBSERVABILITY PROBE, not a latency gate. A wake
  // turn is ~99% LLM-provider latency (cold pod start + a full model turn), so
  // a hard time budget would flake on provider variance. We emit the numbers
  // for trend-watching (log line + report attachment) and only hard-assert the
  // ORDERING and the business/UI signals below.
  const t0 = Date.now()
  await sendButton.click()

  // (1) send -> waking-state visible, IF it appears. Absent on the warm branch
  // BY DESIGN (a 200 arrives, waking-state never renders). This watcher records
  // its own timestamp and resolves silently on the warm branch — it is a
  // conditional observation, not an error being masked. It is bounded by the
  // same deadline as the journey and intentionally not awaited; the load-bearing
  // waits are resolveWakeOutcome's hard-failing assertions.
  const wakingState = appPage.getByTestId('waking-state')
  let sendToWakingVisibleMs: number | null = null
  void wakingState.waitFor({ state: 'visible', timeout: WAKE_VISIBLE_TIMEOUT }).then(
    () => {
      sendToWakingVisibleMs = Date.now() - t0
    },
    () => {
      // waking-state never rendered inside the bound: warm-host journey.
    }
  )

  // UI signal — the user's message lands in the thread (web-first, bounded).
  await expect(appPage.getByTestId('message-list').getByText(prompt).first()).toBeVisible({
    timeout: 30_000,
  })

  // Resolve the branch and (on the failed branch) drive the manual retry, then
  // assert the marker reply. This is the load-bearing, hard-failing wait.
  const mode = await resolveWakeOutcome(appPage, marker)
  const sendToFirstContentMs = Date.now() - t0

  // (3) send -> response complete: the composer returns to its idle state,
  // which is the moment the user can act again. Hard-bounded.
  await expectComposerIdleReady(appPage, chatInput)
  const sendToCompleteMs = Date.now() - t0
  await chatInput.fill('Recovered after wake')
  await expect(sendButton).toBeEnabled()

  // Error-toast policy is branch-specific. Error toasts auto-dismiss after
  // ERROR_TOAST_DURATION_MS (6s), so an end-of-journey snapshot check is
  // defeated by timing and would be vacuous — we do NOT make that claim here.
  //   * warm branch: the controller pushes no error toast, so any error toast
  //     appearing WOULD be a real regression. We cannot reliably catch a
  //     6s-lived toast at the end, so instead we assert the failed-send error
  //     REGION never rendered at all across the resolved journey — a durable
  //     signal (it stays until dismissed/retried), unlike the toast.
  //   * cold branch: an error toast ("Agent is waking up — message not sent
  //     yet.") is expected and correct, so no "no error toast" claim applies.
  if (mode === 'warm') {
    await expect(appPage.getByTestId('waking-state')).toHaveCount(0)
  }

  expect(dialogs).toHaveLength(0)

  // Sanity on the measured ordering: content cannot render after "complete".
  expect(sendToFirstContentMs).toBeGreaterThan(0)
  expect(sendToCompleteMs).toBeGreaterThanOrEqual(sendToFirstContentMs)

  const journey = {
    scenario: 'scenario-3',
    marker,
    host_ref: HOST_REF,
    mode,
    send_to_waking_visible_ms: sendToWakingVisibleMs,
    send_to_first_content_ms: sendToFirstContentMs,
    send_to_complete_ms: sendToCompleteMs,
  }
  // Machine-parseable line for log scrapers + a structured attachment for the
  // Playwright report. Observational only (see the probe note above).
  console.log(`[StatelessWakeJourney] ${JSON.stringify(journey)}`)
  await testInfo.attach('stateless-wake-journey', {
    body: JSON.stringify(journey, null, 2),
    contentType: 'application/json',
  })
})

// Reads the host's own session list through its wake-capable RPC
// (`GET …/sessions`, `host:session:read` + `host:wake:write`, issue #791), not
// the session catalog the sidebar reads. Returns a structured result so a wake
// 403 or transport failure FAILS the caller loudly instead of collapsing to an
// empty list.
async function readStatelessSessionIds(
  appPage: import('@playwright/test').Page
): Promise<{ error: string | null; chatIds: string[] }> {
  return appPage.evaluate(async hostRef => {
    try {
      const result = await window.clerum.rpc.listSessions(hostRef)
      const items = (result?.items ?? []) as unknown as Array<{ chatId?: unknown }>
      const chatIds = items
        .map(item => (typeof item.chatId === 'string' ? item.chatId : ''))
        .filter((id: string) => id.length > 0)
      return { error: null, chatIds }
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : String(error),
        chatIds: [] as string[],
      }
    }
  }, HOST_REF)
}

// rpc-proxy's answers to a read that reaches a cold host, as the main-process
// RpcProxyClient projects them (`<op> failed (<status>): <body excerpt>`).
// A wake-capable read (listSessions carries host:wake:write) holds until the
// host is up or the hold deadline answers the structured 503 host_waking. A
// held read whose retry runs out of the remaining hold budget on a host that
// is up but slow gets the 504 instead (respondUpstreamUnavailable). Both apply
// to any read riding a hold.
const HOST_WAKING_REJECTION = /\(503\): \{"code":"host_waking"/
const HELD_RETRY_TIMEOUT = /\(504\): \{"error":"Gateway Timeout"\}/
// The chat-less model list deliberately carries no wake scope (it loads on
// mount and focus, which are not gestures that may wake the host). Before any
// wake entry exists rpc-proxy answers it with the pre-wake 502
// (respondUpstreamUnavailable); riding an existing hold it gets the 503.
const NO_WAKE_READ_REJECTION = /\(502\): \{"error":"Upstream host unavailable"\}/

// A read during a cold wake succeeds or gets the answer its scopes allow; null
// is success. A 401/403 or any other error fails the burst.
function isColdReadOutcome(error: string | null, wakeCapable: boolean): boolean {
  if (error === null || HOST_WAKING_REJECTION.test(error) || HELD_RETRY_TIMEOUT.test(error)) {
    return true
  }
  return !wakeCapable && NO_WAKE_READ_REJECTION.test(error)
}

// Loads the host-level model list with no chat (`GET …/models`, observation
// scope `host:session:read`, no wake scope). A structured error surfaces a 403;
// a `null` model list is a legitimate compat outcome, not a failure.
async function probeStatelessHostModels(
  appPage: import('@playwright/test').Page
): Promise<{ error: string | null; modelCount: number | null }> {
  return appPage.evaluate(async hostRef => {
    try {
      const result = await window.clerum.rpc.getHostModels(hostRef, '')
      const models = (result as unknown as { models?: unknown[] } | null)?.models
      return { error: null, modelCount: Array.isArray(models) ? models.length : null }
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : String(error),
        modelCount: null,
      }
    }
  }, HOST_REF)
}

// Fires the app's own wake op (window.clerum.rpc.wakeHost → POST …/wake) as a
// member of the cold burst, and returns its raw response. The 202 `wake-requested`
// status is control-api's Postgres-backed AUTHORITATIVE signal that the host was
// SUSPENDED at first touch — robust to the transparent sub-hold-deadline wakes that
// blind the UI waking-state oracle (a fast rpc-proxy wake-and-hold returns the LLM
// reply with no visible waking-state, so the affordance never renders). `active`
// (200) means the host was already warm. The probe asks with `fresh` so main's
// 60s wake cache cannot hand back an answer from before the idle window.
// `unavailable` (with its reason) or a missing status is INDETERMINATE — the
// caller MUST fail loud, never classify warm.
async function probeStatelessWake(appPage: import('@playwright/test').Page): Promise<{
  error: string | null
  status: string | null
}> {
  return appPage.evaluate(async hostRef => {
    try {
      const result = await window.clerum.rpc.wakeHost(hostRef, { fresh: true })
      return {
        // AppService.wakeHost resolves operational failures as `unavailable`
        // with a reason rather than throwing; surface that reason as the error
        // so the indeterminate diagnostics keep the real cause.
        error: result?.status === 'unavailable' ? `unavailable: ${result.reason}` : null,
        status:
          typeof result?.status === 'string' && result.status !== 'unavailable'
            ? result.status
            : null,
      }
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : String(error),
        status: null,
      }
    }
  }, HOST_REF)
}

// Leave the chat view for Agents, so a later check proves the sidebar still
// lists the sessions after navigating away and back. The sidebar renders on
// every route (SidebarNav), so the session rows stay reachable from here.
async function navigateAwayToAgents(appPage: import('@playwright/test').Page): Promise<void> {
  await openAgentsPage(appPage)
  await expect(appPage.getByRole('heading', { name: /^Agents$/ })).toBeVisible({ timeout: 20_000 })
}

// The chat id the renderer bridge stores for a titled chat on HOST_REF. Exactly
// one chat may carry the title, and its id must be a UUID: the same id
// rpc.listSessions reports for the host's session.
async function chatIdForTitle(
  appPage: import('@playwright/test').Page,
  title: string
): Promise<string> {
  let ids: string[] = []
  await expect
    .poll(
      async () => {
        const chats = await appPage.evaluate(hostRef => window.clerum.chat.list(hostRef), HOST_REF)
        ids = chats.filter(chat => chat.title === title).map(chat => chat.id)
        return ids.length
      },
      { timeout: 20_000, message: `exactly one local chat titled "${title}" on ${HOST_REF}` }
    )
    .toBe(1)
  const [chatId] = ids
  if (!chatId || !CHAT_UUID_RE.test(chatId)) {
    throw new Error(`[stateless-wake] chat "${title}" did not expose a UUID chat identity`)
  }
  return chatId
}

// Name the active chat and return its identity. The active sidebar row must be
// a HOST_REF session; after the rename its `Open <title>` button is that row's.
async function nameActiveChat(
  appPage: import('@playwright/test').Page,
  title: string
): Promise<string> {
  const row = appPage.locator('.nav-latest-session.active')
  await expect(row).toHaveCount(1, { timeout: TURN_TIMEOUT })
  // The row's visible agent label is its display name, so its identity is read
  // from `data-agent-ref`.
  await expect(row).toHaveAttribute('data-agent-ref', HOST_REF)
  // Rename is visually hidden until the row is hovered or holds keyboard focus.
  await row.hover()
  await row.getByRole('button', { name: /^Rename / }).click()
  const input = appPage.getByRole('textbox', { name: 'Rename session', exact: true })
  await expect(input).toBeVisible()
  await input.fill(title)
  await input.press('Enter')
  await expect(row.getByRole('button', { name: `Open ${title}`, exact: true })).toBeVisible({
    timeout: 30_000,
  })
  return chatIdForTitle(appPage, title)
}

// B1 — a chat is visible in the sidebar session list as a HOST_REF session, not
// only reported by the RPC. The sidebar reads the session catalog, which does
// not touch the host, so the bound does not cover a wake.
async function expectSessionVisible(
  appPage: import('@playwright/test').Page,
  title: string
): Promise<void> {
  const button = appPage.getByRole('button', { name: `Open ${title}`, exact: true })
  await expect(
    button,
    `Session "${title}" must be visible in the sidebar session list`
  ).toHaveCount(1, { timeout: WAKE_VISIBLE_TIMEOUT })
  await expect(button).toBeVisible()
  const row = appPage.locator('.nav-latest-session', { has: button })
  await expect(row).toHaveAttribute('data-agent-ref', HOST_REF)
}

// Click a listed session and confirm it became the active chat: its row is the
// active one, the conversation breadcrumb shows the catalog name, and its title still
// maps to the same chat identity. The "Switch chat agent" selector is not used:
// the renderer shows it only on the new-chat landing (no active chat).
async function openExistingSession(
  appPage: import('@playwright/test').Page,
  title: string,
  chatId: string
): Promise<void> {
  await expectSessionVisible(appPage, title)
  const button = appPage.getByRole('button', { name: `Open ${title}`, exact: true })
  await expect(button).toBeEnabled()
  await button.click()
  await expect(
    appPage
      .locator('.nav-latest-session.active')
      .getByRole('button', { name: `Open ${title}`, exact: true })
  ).toBeVisible({ timeout: 30_000 })
  await expect(appPage.getByRole('navigation', { name: 'Chat breadcrumb' })).toContainText(
    await agentDisplayName(appPage, HOST_REF),
    { timeout: 30_000 }
  )
  expect(await chatIdForTitle(appPage, title), `"${title}" must keep its chat identity`).toBe(
    chatId
  )
}

// SF2 — transcript continuity through the visible UI: the earlier assistant reply
// carrying `marker` must still be rendered in the reopened chat's message-list.
async function expectAssistantMarkerRendered(
  appPage: import('@playwright/test').Page,
  marker: string
): Promise<void> {
  const response = appPage
    .getByTestId('message-list')
    .getByTestId('agent-response')
    .filter({ hasText: marker })
  await expect(
    response,
    `Assistant reply containing "${marker}" must still render in the reopened transcript`
  ).toHaveCount(1)
  await expect(response).toBeVisible({ timeout: TURN_TIMEOUT })
}

// SF3 — prove the model list is genuinely usable, not merely "did not 403". The
// composer's model chip only becomes an interactive button once the host served a
// usable model list (ModelSelector returns null until data loads and renders a
// non-interactive chip only when degraded), so a visible interactive picker with
// selectable options is itself the proof.
async function exerciseVisibleModelPicker(appPage: import('@playwright/test').Page): Promise<void> {
  const trigger = appPage.getByRole('button', { name: /^Model — / })
  await expect(
    trigger,
    'the composer model picker must render a selectable model chip'
  ).toBeVisible({ timeout: TURN_TIMEOUT })
  await trigger.click()
  const menu = appPage.getByRole('menu', { name: 'Select model' })
  await expect(menu).toBeVisible({ timeout: 10_000 })
  const options = menu.getByRole('menuitemradio')
  await expect(options.first()).toBeVisible({ timeout: 10_000 })
  expect(
    await options.count(),
    'the visible model picker must list at least one selectable model'
  ).toBeGreaterThan(0)
  // Close the picker without changing the selection (Escape closes it — see the
  // ModelSelector keydown handler — leaving the pending turn untouched).
  await appPage.keyboard.press('Escape')
  await expect(menu).toBeHidden({ timeout: 10_000 })
}

// Log out through the visible settings menu and confirm the login screen returns.
async function logoutViaUi(appPage: import('@playwright/test').Page): Promise<void> {
  const settingsMenu = appPage.getByTestId('nav-settings-menu')
  await expect(settingsMenu).toBeVisible({ timeout: 15_000 })
  await expect(settingsMenu).toBeEnabled()
  await settingsMenu.click()
  const logout = appPage.getByTestId('logout-btn')
  await expect(logout).toBeVisible({ timeout: 10_000 })
  await expect(logout).toBeEnabled()
  await logout.click()
  await expect(appPage.locator('#email-input')).toBeVisible({ timeout: 20_000 })
}

// §15.5 real-user journey (the spec-side steps the wake-scope change enables and
// that Scenarios 1–3 do not exercise): two distinct chats, the CONCURRENT
// list-sessions + load-models + send-message burst driven against the FIRST cold
// wake (chat A, replicas 0), the VISIBLE session list carrying both identities
// before and after navigation, VISIBLE transcript continuity, a usable model
// picker, and a logout/login continuity cycle. The session read carries
// host:wake:write and the chat-less model read only host:session:read; neither
// may 403, the session read must not fabricate an empty session list, and
// neither chat's identity may be lost across navigation or the auth cycle.
// The repeat suspend/wake cycle (step 11) is Scenario 5, driven by the
// bash gate's second pass after a fresh suspension.
test('Scenario 4 — concurrent session/model/message on a COLD wake, then two-chat continuity across nav + login', async ({
  appPage,
  dialogs,
}, testInfo) => {
  test.setTimeout(720_000)

  // N5 — cheap env guard before any expensive UI navigation.
  requireSuspendPrecondition()

  // Chat A — the first distinct conversation, driven as a CONCURRENT cold burst
  // against a genuinely replicas-0 host. Scenario 0's chat selection already woke
  // the host, so we first re-suspend it in-spec: open the agent composer (a wake),
  // then idle for a FIXED bounded window so the aggressive HCC test cadences scale
  // it back to 0. No early probe send during the idle — a probe is itself a wake
  // that would burn the cold state. SF1: the concurrent list-sessions +
  // load-models burst then runs against THIS in-flight cold wake, so the
  // session and model reads are exercised while the host is actually waking — not
  // against an already-warm host.
  await openStatelessAgent(appPage)
  const chatInput = appPage.getByTestId('chat-input')
  const sendButton = appPage.getByRole('button', { name: /send message/i })

  // Deliberate in-spec re-suspension (Option A). Log the window bounds so the
  // orchestrator audit can verify the idle actually elapsed. FIXED ceiling wait,
  // no early exit: deterministic over fast.
  const idleStartedAt = new Date().toISOString()
  console.log(
    `[StatelessWakeJourney] ${JSON.stringify({
      scenario: 'scenario-4-idle-resuspend',
      phase: 'start',
      host_ref: HOST_REF,
      idle_ms: SCENARIO4_IDLE_RESUSPEND_MS,
      at: idleStartedAt,
    })}`
  )
  await appPage.waitForTimeout(SCENARIO4_IDLE_RESUSPEND_MS)
  const idleEndedAt = new Date().toISOString()
  console.log(
    `[StatelessWakeJourney] ${JSON.stringify({
      scenario: 'scenario-4-idle-resuspend',
      phase: 'end',
      host_ref: HOST_REF,
      idle_ms: SCENARIO4_IDLE_RESUSPEND_MS,
      at: idleEndedAt,
    })}`
  )

  const markerA = `WAKE_S4_A_${Date.now()}`
  await chatInput.fill(`Reply with exactly: ${markerA}`)
  // FOUR concurrent ops as the first touch against the (now re-suspended) host: the
  // authoritative wake (wakeHost) + the session and model reads + the send. Keep
  // the click LAST so the explicit wake and reads race the send's own
  // server-side reactive wake (rpc-proxy wake-and-hold) — a strictly harder
  // exercise of the coordinator dedup (the Desktop mirror of bash Test 6). The
  // wake's status is the cold/warm oracle; the UI waking-state affordance is NOT
  // used for the mode because a transparent sub-hold-deadline wake never renders it.
  const [wakeDuringColdWake, sessionsDuringColdWake, modelsDuringColdWake] = await Promise.all([
    probeStatelessWake(appPage),
    readStatelessSessionIds(appPage),
    probeStatelessHostModels(appPage),
    sendButton.click(),
  ])
  // listSessions may outlast the wake hold (503 host_waking); the chat-less
  // model list cannot wake the host and may get the pre-wake 502. A 403 or any
  // other error still fails the burst, and both reads must succeed once the
  // host has answered the send (below).
  expect(
    isColdReadOutcome(sessionsDuringColdWake.error, true),
    `[stateless-wake] concurrent listSessions during the COLD wake must not 403/fail — ${sessionsDuringColdWake.error}`
  ).toBe(true)
  expect(
    isColdReadOutcome(modelsDuringColdWake.error, false),
    `[stateless-wake] concurrent getHostModels during the COLD wake must not 403/fail — ${modelsDuringColdWake.error}`
  ).toBe(true)

  // Authoritative cold/warm classification from the app's own wake response
  // (control-api Postgres-backed). 'wake-requested' (202) proves the host was
  // SUSPENDED at first touch; 'active' (200) proves it was already warm. An error
  // (including `unavailable`) or a missing/unknown status is INDETERMINATE
  // — fail loud naming the reason, never silently classify warm.
  // Every indeterminate throw below carries the FULL raw wake payload
  // (status + error) so a classification failure is
  // debuggable from the log alone, not just the single field that branched.
  const rawWakeA = JSON.stringify(wakeDuringColdWake)
  let modeA: 'warm' | 'cold'
  if (wakeDuringColdWake.error) {
    throw new Error(
      `[stateless-wake] Scenario 4 wake oracle errored (${wakeDuringColdWake.error}); ` +
        `cannot classify the cold burst. INDETERMINATE — not warm. Raw wake payload: ` +
        `${rawWakeA}. Idle window: ${idleStartedAt} → ${idleEndedAt}.`
    )
  } else if (wakeDuringColdWake.status === 'wake-requested') {
    modeA = 'cold'
  } else if (wakeDuringColdWake.status === 'active') {
    modeA = 'warm'
  } else {
    throw new Error(
      `[stateless-wake] Scenario 4 wake returned a non-classifiable status=` +
        `'${wakeDuringColdWake.status}' (expected 'wake-requested' | 'active'). INDETERMINATE. ` +
        `Raw wake payload: ${rawWakeA}.`
    )
  }
  // Audit trail: emit the RAW wake response alongside the derived mode.
  await recordMode(testInfo, 'scenario-4-chat-a-cold-burst', modeA, {
    wake: {
      status: wakeDuringColdWake.status,
      error: wakeDuringColdWake.error,
    },
  })
  // Await the marker reply for continuity (chatIdA + the transcript legs below need
  // the turn to complete). resolveWakeOutcome covers both the transparent-warm and
  // the visible-waking-state retry paths; its return value is intentionally NOT the
  // mode oracle — the wake status above is authoritative.
  await resolveWakeOutcome(appPage, markerA)
  // The host has answered the send, so it is up: the burst's reads now succeed.
  // Polled (bounded) so a read still settling behind the proof of life is not a
  // false red; a persistent failure, 403 included, still fails with its message.
  await expect
    .poll(async () => (await readStatelessSessionIds(appPage)).error, {
      message: '[stateless-wake] listSessions after the COLD wake must succeed',
      timeout: TURN_TIMEOUT,
    })
    .toBeNull()
  await expect
    .poll(async () => (await probeStatelessHostModels(appPage)).error, {
      message: '[stateless-wake] getHostModels after the COLD wake must succeed',
      timeout: TURN_TIMEOUT,
    })
    .toBeNull()
  // Scenario 4 is the runtime proof of THIS PR's core contract — a CONCURRENT
  // session/model/message burst against a SUSPENDED host (the wake-displacement
  // fix). A warm burst proves nothing about it, so fail loud rather than record a
  // silent warm degrade. The FIXED idle above should have re-suspended the host;
  // a warm outcome means it stayed up.
  expect(
    modeA,
    `[stateless-wake] Scenario 4 cold burst took the WARM branch (wake status=` +
      `'${wakeDuringColdWake.status}') after a fixed ` +
      `${Math.round(SCENARIO4_IDLE_RESUSPEND_MS / 1000)}s in-spec idle. This scenario ` +
      `must exercise the concurrent-on-COLD contract (replicas-0 wake-displacement). ` +
      `The aggressive HCC test cadences from the bash gate (idle floor 1m + drain + ` +
      `poll) must scale the host to 0 within that window; a warm burst means the host ` +
      `never re-suspended and the cold contract was NOT exercised. Idle window: ` +
      `${idleStartedAt} → ${idleEndedAt}.`
  ).toBe('cold')
  await expectComposerIdleReady(appPage, chatInput)
  const titleA = sessionTitle('A')
  const chatIdA = await nameActiveChat(appPage, titleA)

  // Chat B — a SECOND distinct conversation on the same agent (New chat again).
  // The host is warm now, so this send exercises the warm path.
  await openStatelessAgent(appPage)
  const markerB = `WAKE_S4_B_${Date.now()}`
  await chatInput.fill(`Reply with exactly: ${markerB}`)
  await sendButton.click()
  const modeB = await resolveWakeOutcome(appPage, markerB)
  await recordMode(testInfo, 'scenario-4-chat-b', modeB)
  await expectComposerIdleReady(appPage, chatInput)
  const titleB = sessionTitle('B')
  const chatIdB = await nameActiveChat(appPage, titleB)
  expect(chatIdA, 'the two chats must have distinct server identities').not.toBe(chatIdB)

  // B1 (a) — BEFORE the post-warm burst, assert BOTH chats are visible in the
  // sidebar session list (not only through the RPC read).
  await expectSessionVisible(appPage, titleA)
  await expectSessionVisible(appPage, titleB)

  // Keep the RPC session read as the transport-level no-403 + identity proof.
  const before = await readStatelessSessionIds(appPage)
  expect(
    before.error,
    `[stateless-wake] listSessions must not 403 on wake — ${before.error}`
  ).toBeNull()
  const idsBefore = new Set(before.chatIds)
  expect(
    idsBefore.has(chatIdA) && idsBefore.has(chatIdB),
    'both chat identities must surface in the server session list'
  ).toBe(true)

  // Reopen chat B from the sidebar so the composer + model picker are mounted
  // for the warm-path burst and the SF3 model proof.
  await openExistingSession(appPage, titleB, chatIdB)

  // SF3 — the model list must be genuinely usable, not merely "did not 403".
  // Assert a positive model count over the model-list RPC AND drive the visible
  // model picker to prove selectable options render.
  const modelsWarm = await probeStatelessHostModels(appPage)
  expect(
    modelsWarm.error,
    `[stateless-wake] warm getHostModels must not fail — ${modelsWarm.error}`
  ).toBeNull()
  expect(
    modelsWarm.modelCount ?? 0,
    'the stateless fixture host must expose at least one model on the warm path'
  ).toBeGreaterThan(0)
  await exerciseVisibleModelPicker(appPage)

  // Post-warm concurrent burst (kept — one warm turn): list sessions + load
  // models while a third send drives the composer, proving the session and model
  // reads stay 200 even while a send is in flight, and the send is not double-forwarded
  // (SF4).
  const markerC = `WAKE_S4_C_${Date.now()}`
  await chatInput.fill(`Reply with exactly: ${markerC}`)
  const [sessionsDuringWarm, modelsDuringWarm] = await Promise.all([
    readStatelessSessionIds(appPage),
    probeStatelessHostModels(appPage),
    sendButton.click(),
  ])
  expect(
    sessionsDuringWarm.error,
    `[stateless-wake] concurrent warm listSessions must not fail — ${sessionsDuringWarm.error}`
  ).toBeNull()
  expect(
    modelsDuringWarm.error,
    `[stateless-wake] concurrent warm getHostModels must not fail — ${modelsDuringWarm.error}`
  ).toBeNull()
  expect(
    new Set(sessionsDuringWarm.chatIds).size,
    'concurrent listSessions must not drop either chat identity'
  ).toBeGreaterThanOrEqual(2)

  const modeC = await resolveWakeOutcome(appPage, markerC)
  await recordMode(testInfo, 'scenario-4-concurrent-warm', modeC)
  await expectComposerIdleReady(appPage, chatInput)

  // SF4 — no duplicate: the user's prompt AND the assistant's reply each render
  // exactly once in chat B's thread.
  const chatBList = appPage.getByTestId('message-list')
  await expect(chatBList.getByText(`Reply with exactly: ${markerC}`)).toHaveCount(1)
  await expect(chatBList.getByTestId('agent-response').filter({ hasText: markerC })).toHaveCount(1)

  // Step 9 + B1 (b) — navigate away to Agents; assert BOTH chats are STILL
  // visible in the sidebar session list.
  await navigateAwayToAgents(appPage)
  await expectSessionVisible(appPage, titleA)
  await expectSessionVisible(appPage, titleB)
  const after = await readStatelessSessionIds(appPage)
  expect(
    after.error,
    `[stateless-wake] post-navigation listSessions must not 403/fail — ${after.error}`
  ).toBeNull()
  const idsAfter = new Set(after.chatIds)
  for (const id of [chatIdA, chatIdB]) {
    expect(
      idsAfter.has(id),
      `Session identity ${id} must survive navigating away to Agents and back.`
    ).toBe(true)
  }

  // SF2 — transcript continuity through the VISIBLE UI: reopen chat A, then chat
  // B, and assert each earlier assistant reply is still rendered in message-list
  // (not merely chatId set-membership).
  await openExistingSession(appPage, titleA, chatIdA)
  await expectAssistantMarkerRendered(appPage, markerA)
  await navigateAwayToAgents(appPage)
  await openExistingSession(appPage, titleB, chatIdB)
  await expectAssistantMarkerRendered(appPage, markerB)
  await expectAssistantMarkerRendered(appPage, markerC)

  // §15.5 step 10 (SF5) — logout/login continuity: log out through the visible
  // settings menu, log back in as the SAME seeded user through the visible
  // email/password screen (loginAs → no Keychain, no storage injection), and
  // assert both identities and their transcript content survive the auth cycle.
  await logoutViaUi(appPage)
  await loginAs(appPage, E2E_EMAIL)
  await expectSessionVisible(appPage, titleA)
  await expectSessionVisible(appPage, titleB)
  await openExistingSession(appPage, titleA, chatIdA)
  await expectAssistantMarkerRendered(appPage, markerA)
  await navigateAwayToAgents(appPage)
  await openExistingSession(appPage, titleB, chatIdB)
  await expectAssistantMarkerRendered(appPage, markerB)

  // No unhandled wake dialog across the entire journey.
  expect(dialogs).toHaveLength(0)
})

// §15.5 step 11 — repeat one suspend/wake cycle to exclude a one-shot cache
// artifact. This scenario runs ONLY in the bash gate's second Playwright pass
// (grep "second cycle" + E2E_STATELESS_CYCLE=2), after force_idle_and_suspend has
// suspended the host a SECOND time. On a fresh login it proves the chats created
// in the first pass survived the second suspension (visible session list +
// transcript) and that a fresh send wakes the host again and continues the same
// thread.
function requireSecondCyclePass(): void {
  if (STATELESS_CYCLE !== '2') {
    throw new Error(
      '[stateless-wake] E2E_STATELESS_CYCLE!=2 — the repeat suspend/wake cycle scenario must be ' +
        "driven by the bash gate's SECOND Playwright pass, after a second force_idle_and_suspend " +
        're-suspends the host. Running it in the first pass would race a still-warm host and prove ' +
        'nothing about a repeat cycle.'
    )
  }
}

test('Scenario 5 — repeat suspend/wake cycle keeps prior chats continuous (second cycle)', async ({
  appPage,
  dialogs,
}, testInfo) => {
  test.setTimeout(600_000)

  requireSecondCyclePass()
  requireSuspendPrecondition()

  // The chats from the first pass persist server-side across the second suspend.
  // The sidebar list comes from the session catalog, which does not depend on
  // the host: a re-suspended host must still be listed with both Scenario 4
  // chats, without a 403 or a false-empty list.
  const priorTitles = [sessionTitle('A'), sessionTitle('B')]
  const priorIds: string[] = []
  for (const title of priorTitles) {
    await expectSessionVisible(appPage, title)
    priorIds.push(await chatIdForTitle(appPage, title))
  }
  expect(
    new Set(priorIds).size,
    'the 2 chats created in the first cycle must survive a SECOND suspend/wake'
  ).toBe(2)

  const catalog = await readStatelessSessionIds(appPage)
  expect(
    catalog.error,
    `[stateless-wake] cycle-2 listSessions must not 403 on the re-suspended host — ${catalog.error}`
  ).toBeNull()
  expect(
    new Set(catalog.chatIds).size,
    "the host's own session list must still report both prior chats after a second suspend"
  ).toBeGreaterThanOrEqual(2)

  // Reopen the first prior chat: its transcript (a prior assistant reply) must
  // still render — continuity BEFORE the measured second wake. This reopen is a
  // wake-capable read, so it (and the direct host session read above) may leave
  // the host warm; the in-spec re-suspension below restores a genuine replicas-0
  // state before the measured cold burst.
  const [targetChatId] = priorIds
  if (!targetChatId) {
    throw new Error('[stateless-wake] cycle-2 session catalog exposed no prior chat to reopen')
  }
  await openExistingSession(appPage, priorTitles[0], targetChatId)
  const messageList = appPage.getByTestId('message-list')
  const priorResponse = messageList.getByTestId('agent-response').first()
  await expect(
    priorResponse,
    'a prior assistant reply must still render in the reopened chat after the second suspend'
  ).toBeVisible({ timeout: WAKE_VISIBLE_TIMEOUT })
  await expect(priorResponse).not.toHaveText('', { timeout: TURN_TIMEOUT })
  await expect(priorResponse).not.toHaveClass(/chat-bubble--error/)

  // Deliberate in-spec re-suspension, IDENTICAL to Scenario 4's established
  // pattern. The direct host session read and the reopen above legitimately woke
  // the host, and the Playwright preflight may already have warmed it, so
  // measuring the second wake right now would race a still-warm host (the cycle-2
  // warm-flake). Idle for a FIXED bounded window so the aggressive HCC test
  // cadences (idle floor 1m + drain + poll, set by the bash gate) scale the host
  // back to 0. No early probe send during the idle — a probe is itself a wake that
  // would burn the cold state. Log the window bounds so the orchestrator audit can
  // verify the idle actually elapsed. This makes the "repeat suspend/wake" cycle
  // the in-spec deterministic one, faithful to its own title.
  const idleStartedAt = new Date().toISOString()
  console.log(
    `[StatelessWakeJourney] ${JSON.stringify({
      scenario: 'scenario-5-idle-resuspend',
      phase: 'start',
      host_ref: HOST_REF,
      idle_ms: SCENARIO4_IDLE_RESUSPEND_MS,
      at: idleStartedAt,
    })}`
  )
  await appPage.waitForTimeout(SCENARIO4_IDLE_RESUSPEND_MS)
  const idleEndedAt = new Date().toISOString()
  console.log(
    `[StatelessWakeJourney] ${JSON.stringify({
      scenario: 'scenario-5-idle-resuspend',
      phase: 'end',
      host_ref: HOST_REF,
      idle_ms: SCENARIO4_IDLE_RESUSPEND_MS,
      at: idleEndedAt,
    })}`
  )

  // Drive the SECOND wake through the UI as a CONCURRENT cold burst on the FIRST
  // post-idle send into the SAME existing thread: the authoritative wake
  // (wakeHost) races the send's own server-side reactive wake, exactly like
  // Scenario 4. Keep the click LAST. The wake's 202 'wake-requested' is the
  // cold/warm oracle (control-api Postgres-backed); the UI waking-state affordance
  // is NOT used for the mode because a transparent sub-hold-deadline wake never
  // renders it.
  const chatInput = appPage.getByTestId('chat-input')
  const sendButton = appPage.getByRole('button', { name: /send message/i })
  const markerCycle2 = `WAKE_S5_${Date.now()}`
  await chatInput.fill(`Reply with exactly: ${markerCycle2}`)
  const [wakeSecondCycle] = await Promise.all([probeStatelessWake(appPage), sendButton.click()])

  // Authoritative cold/warm classification from the app's own wake response.
  // 'wake-requested' (202) proves the host was SUSPENDED at first touch; 'active'
  // (200) proves it was already warm. An error (including `unavailable`)
  // or a missing/unknown status is INDETERMINATE — fail loud naming the reason and
  // the full raw payload, never silently classify warm.
  const rawWake5 = JSON.stringify(wakeSecondCycle)
  let mode: 'warm' | 'cold'
  if (wakeSecondCycle.error) {
    throw new Error(
      `[stateless-wake] Scenario 5 wake oracle errored (${wakeSecondCycle.error}); ` +
        `cannot classify the second-cycle wake. INDETERMINATE — not warm. Raw wake ` +
        `payload: ${rawWake5}. Idle window: ${idleStartedAt} → ${idleEndedAt}.`
    )
  } else if (wakeSecondCycle.status === 'wake-requested') {
    mode = 'cold'
  } else if (wakeSecondCycle.status === 'active') {
    mode = 'warm'
  } else {
    throw new Error(
      `[stateless-wake] Scenario 5 wake returned a non-classifiable status=` +
        `'${wakeSecondCycle.status}' (expected 'wake-requested' | 'active'). INDETERMINATE. ` +
        `Raw wake payload: ${rawWake5}.`
    )
  }
  // Audit trail: emit the RAW wake response alongside the derived mode.
  await recordMode(testInfo, 'scenario-5-second-cycle', mode, {
    wake: {
      status: wakeSecondCycle.status,
      error: wakeSecondCycle.error,
    },
  })
  // Scenario 5 is the REPEAT suspend/wake proof: the second cycle must exercise a
  // genuine replicas-0 wake, not a warm no-op. Fail loud on a warm burst — it means
  // the fixed idle did not re-suspend the host and the repeat-cold contract was NOT
  // exercised.
  expect(
    mode,
    `[stateless-wake] Scenario 5 second-cycle burst took the WARM branch (wake status=` +
      `'${wakeSecondCycle.status}') after a fixed ` +
      `${Math.round(SCENARIO4_IDLE_RESUSPEND_MS / 1000)}s in-spec idle. The repeat cycle must ` +
      `exercise a second replicas-0 wake; a warm burst means the host never re-suspended and ` +
      `the repeat-cold contract was NOT exercised. Idle window: ${idleStartedAt} → ${idleEndedAt}.`
  ).toBe('cold')
  // resolveWakeOutcome drives the transparent-warm / visible-waking-state retry and
  // verifies the marker reply completed; its return value is intentionally NOT the
  // mode oracle — the wake status above is authoritative.
  await resolveWakeOutcome(appPage, markerCycle2)
  await expectComposerIdleReady(appPage, chatInput)

  // Identity survives the SECOND wake too — continuity AFTER the measured cold wake.
  const afterWake = await readStatelessSessionIds(appPage)
  expect(
    afterWake.error,
    `[stateless-wake] post-second-wake listSessions must not 403/fail — ${afterWake.error}`
  ).toBeNull()
  const afterIds = new Set(afterWake.chatIds)
  for (const id of priorIds.slice(0, 2)) {
    expect(afterIds.has(id), `chat ${id} must survive the second suspend/wake cycle`).toBe(true)
  }

  expect(dialogs).toHaveLength(0)
})
