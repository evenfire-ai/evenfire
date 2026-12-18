/**
 * E2E -- Approvals tab: per-tool overrides, the off switch, the version rule and the
 * Modes and channels card
 *
 * Drives the Approvals tab of the agent page (`/hosts/<name>/approval-settings`):
 *   HAT0. Sign in through the UI (session cookie); the old `/approvals` link redirects.
 *   HAT1. http_request -> Skip loosens approval: the confirmation dialog shows, and the
 *         confirmed save stores `tools.http_request: false`.
 *   HAT2. http_request back to Default clears the override.
 *   HAT3. Cancel discards an in-flight shell_exec change.
 *   HAT4. "Set to Manual now" stores `modeCeiling: manual` on a Host with approval settings of
 *         its own (or reports "Already Manual"); an absent ceiling is not Manual (#1828).
 *   HAT5. The version rule: a Host PUT without `resourceVersion` that changes
 *         `spec.approval` is refused with 409 `approval_requires_version`; the same body
 *         with the stored version is accepted.
 *   HAT6. The Modes and channels card: Manual to Auto raises, so Save opens the
 *         confirmation dialog; the confirmed save stores Auto, and the read view shows
 *         each Result line the dialog listed under "After save".
 *   HAT7. Two synchronous clicks on the card's Save, and on its dialog's confirm, send
 *         one PUT each: counted in the browser and in control-api's Host write events.
 *         Both put the Host's highest mode back as they found it.
 *
 * Auth: the admin session cookie set by the UI sign-in. API calls go through
 * `page.request` and the Control UI proxy (`/control-api`), so they reuse that cookie.
 *
 * Prerequisites:
 *   1. A reachable Control UI (CONTROL_UI_URL, default http://localhost:3000)
 *   2. Admin credentials: ADMIN_USER and ADMIN_PASSWORD (or the E2E_ variants)
 *   3. A host named E2E_HOST_NAME (default "chatllm") exists in the cluster
 *
 * Lane: the `chromium` project of `control-ui/playwright.config.ts` (testDir
 * `./e2e`), run with `npx playwright test e2e/host-approval-tools-e2e.spec.ts`
 * from `control-ui` against a running cluster. This test changes the named host's
 * `spec.approval`.
 */
import { type Page, type Request, expect, test } from '@playwright/test'
import {
  type ApiResult,
  CONTROL_UI_URL,
  adminCredentials,
  api,
  loginThroughUi,
} from './qa-recorder-helpers'

const HOST_NAME = process.env.E2E_HOST_NAME || 'chatllm'
const HOST_PATH = `/api/v1/admin/hosts/${encodeURIComponent(HOST_NAME)}`

type ApprovalBlock = Record<string, unknown> & { tools?: Record<string, boolean> }
type HostBody = {
  metadata?: { namespace?: string; resourceVersion?: string }
  spec?: Record<string, unknown> & { approval?: ApprovalBlock }
}

async function readHost(page: Page): Promise<HostBody> {
  const { status, data } = await api<HostBody>(page.request, 'GET', HOST_PATH)
  expect(status, `GET ${HOST_PATH}`).toBe(200)
  return data
}

/**
 * A versioned Host PUT. The version comes from a fresh read, and a 409
 * `resource_changed` (the host's status moved between the read and the write)
 * is retried once from a new read: the status churns while the agent rolls.
 */
async function putWithVersion(
  page: Page,
  buildSpec: (host: HostBody) => Record<string, unknown>
): Promise<ApiResult> {
  let result: ApiResult | undefined
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const host = await readHost(page)
    const version = host.metadata?.resourceVersion
    expect(version, 'the host read carries a resourceVersion').toBeTruthy()
    result = await api(page.request, 'PUT', HOST_PATH, {
      metadata: { resourceVersion: version },
      spec: buildSpec(host),
    })
    const reason = (result.data as { reason?: string }).reason
    if (!(result.status === 409 && reason === 'resource_changed')) break
  }
  return result as ApiResult
}

/**
 * Start a scenario from a known state: the host has its own approval block (so the
 * tab never opens the first-save dialog) with no per-tool overrides. The write
 * carries a version, as the version rule requires.
 */
async function resetApprovalTools(page: Page): Promise<void> {
  const { status } = await putWithVersion(page, host => {
    const spec = host.spec ?? {}
    const { tools: _removed, ...approval } = spec.approval ?? {}
    return { ...spec, approval: { defaultPolicy: 'channel_users', ...approval } }
  })
  expect(status).toBe(200)
}

async function openApprovalsTab(page: Page): Promise<void> {
  await page.goto(`${CONTROL_UI_URL}/hosts/${encodeURIComponent(HOST_NAME)}/approval-settings`)
  await expect(page.getByRole('tab', { name: 'Approvals', exact: true })).toBeVisible({
    timeout: 30_000,
  })
  await expect(page.getByRole('heading', { name: 'Per-tool overrides' })).toBeVisible({
    timeout: 30_000,
  })
}

async function editTools(page: Page): Promise<void> {
  // The Modes and channels card has an Edit of its own: scope to the per-tool section.
  await page
    .locator('#approval-per-tool-overrides')
    .getByRole('button', { name: 'Edit', exact: true })
    .click()
  await expect(page.locator('#approval-http_request')).toBeVisible({ timeout: 10_000 })
}

const sectionActions = (page: Page) => page.locator('.cu-host-approval-section__actions')

// ── The Modes and channels card (HAT6, HAT7) ───────────────────────────────

/** The card: a section named by its heading. Its Edit and Save carry `data-card-action`. */
const modesCard = (page: Page) => page.getByRole('region', { name: 'Modes and channels' })

const CARD_SAVE = '[data-card-action="save"]'

/** The dialog the card and the per-tool section share for a save that loosens approval. */
const looseningDialog = (page: Page) =>
  page.getByRole('alertdialog', { name: 'Confirm looser approval' })

/**
 * Store `modeCeiling` on the Host, keeping the rest of its approval block (a
 * versioned write, as the version rule requires).
 */
async function setModeCeiling(page: Page, ceiling: 'manual' | 'auto'): Promise<void> {
  const { status } = await putWithVersion(page, host => {
    const spec = host.spec ?? {}
    return {
      ...spec,
      approval: { defaultPolicy: 'channel_users', ...spec.approval, modeCeiling: ceiling },
    }
  })
  expect(status).toBe(200)
}

/**
 * Put `modeCeiling` back as a test found it: the value it read before changing it, or
 * no key when the Host had none. A versioned write that keeps the rest of the block.
 */
async function restoreModeCeiling(page: Page, original: unknown): Promise<void> {
  const { status } = await putWithVersion(page, host => {
    const spec = host.spec ?? {}
    const { modeCeiling: _changed, ...approval } = spec.approval ?? {}
    return {
      ...spec,
      approval: original === undefined ? approval : { ...approval, modeCeiling: original },
    }
  })
  expect(status).toBe(200)
}

/** Open the card's edit view and choose a highest mode. */
async function editCardHighestMode(page: Page, mode: 'Manual' | 'Auto'): Promise<void> {
  const card = modesCard(page)
  await card.locator('[data-card-action="edit"]').click()
  await card.getByRole('radio', { name: mode, exact: true }).check()
  await expect(card.locator(CARD_SAVE)).toBeEnabled({ timeout: 10_000 })
}

/** The card's Result lines, by chat type label ("Desktop", "Telegram", ...). */
async function cardResultLines(page: Page): Promise<Record<string, string>> {
  const rows = modesCard(page).locator(
    '.cu-host-approvals-tab__card-result > .cu-host-approvals-tab__row'
  )
  const lines: Record<string, string> = {}
  for (const row of await rows.all()) {
    const label = (await row.locator('dt').innerText()).trim()
    lines[label] = (await row.locator('.cu-host-approvals-tab__value').innerText()).trim()
  }
  return lines
}

/** The card dialog's rows: each chat type's "After save" line. */
async function dialogAfterSaveLines(page: Page): Promise<Record<string, string>> {
  const rows = looseningDialog(page).locator('.cu-host-approvals-tab__dialog-table tbody tr')
  const lines: Record<string, string> = {}
  for (const row of await rows.all()) {
    const label = (await row.locator('th').innerText()).trim()
    // Each row holds two lines: "Now", then "After save".
    const after = row.locator('.cu-host-approvals-tab__dialog-line').nth(1)
    lines[label] = (await after.innerText()).trim()
  }
  return lines
}

/** Records the browser's PUTs to the Host through the Control UI proxy until stopped. */
function recordHostPuts(page: Page): { stop: () => Array<number | null> } {
  const statuses: Array<number | null> = []
  const wanted = `/control-api${HOST_PATH}`
  const onRequest = (request: Request) => {
    if (request.method() !== 'PUT' || new URL(request.url()).pathname !== wanted) return
    const index = statuses.push(null) - 1
    void request.response().then(
      response => {
        statuses[index] = response?.status() ?? null
      },
      // A request that never answers keeps null in its slot: the caller counts it
      // and its status check reports it.
      () => undefined
    )
  }
  page.on('request', onRequest)
  return {
    stop: () => {
      page.off('request', onRequest)
      return [...statuses]
    },
  }
}

type AdminEvent = { streamSequence?: string; eventType?: string; outcome?: string }

/**
 * The Host's administrative events control-api recorded in the last hour, newest
 * first. control-api records one `host_mutation` / `attempted` event for each Host
 * write request that reaches its write path, 409s included.
 */
async function hostEvents(page: Page, namespace: string): Promise<AdminEvent[]> {
  const now = Date.now()
  const query = new URLSearchParams({
    families: 'administrative',
    targetRef: `${namespace}/${HOST_NAME}`,
    occurredFrom: new Date(now - 60 * 60 * 1000).toISOString(),
    occurredTo: new Date(now + 60 * 60 * 1000).toISOString(),
    order: 'latest',
    limit: '200',
  })
  const { status, data } = await api<{ events?: AdminEvent[] }>(
    page.request,
    'GET',
    `/api/v1/admin/tracing/events?${query.toString()}`
  )
  expect(status, 'GET /api/v1/admin/tracing/events').toBe(200)
  return data.events ?? []
}

/** The newest event sequence for the Host, or 0 when it has none. */
async function latestHostEventSequence(page: Page, namespace: string): Promise<bigint> {
  let latest = BigInt(0)
  for (const event of await hostEvents(page, namespace)) {
    const sequence = BigInt(event.streamSequence ?? '0')
    if (sequence > latest) latest = sequence
  }
  return latest
}

/**
 * The Host write attempts control-api recorded after `after`, read until two reads a
 * second apart agree: the events of a write that just answered may still be on their
 * way in.
 */
async function hostWriteAttemptsAfter(
  page: Page,
  namespace: string,
  after: bigint
): Promise<number> {
  const attempts = async () =>
    (await hostEvents(page, namespace)).filter(
      event =>
        event.eventType === 'host_mutation' &&
        event.outcome === 'attempted' &&
        BigInt(event.streamSequence ?? '0') > after
    ).length
  let previous = await attempts()
  for (let read = 0; read < 10; read += 1) {
    await page.waitForTimeout(1_000)
    const current = await attempts()
    if (current === previous) return current
    previous = current
  }
  return previous
}

/**
 * Two synchronous `click()` calls on one button, in one task: React renders nothing
 * between them, so the second click finds the button as the first left it. The
 * button is the only one that matches `selector` and, when given, has the text
 * `text`. Returns how many matched, and whether the button was still enabled after
 * both clicks, so the second click was a real activation and not one a disabled
 * button ignored.
 */
async function clickTwiceSynchronously(
  page: Page,
  target: { selector: string; text?: string }
): Promise<{ matches: number; enabledAfterClicks: boolean }> {
  return page.evaluate(({ selector, text }) => {
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(selector)].filter(
      button => text === undefined || button.textContent?.trim() === text
    )
    if (buttons.length !== 1) return { matches: buttons.length, enabledAfterClicks: false }
    const [button] = buttons
    button.click()
    button.click()
    return { matches: 1, enabledAfterClicks: !button.disabled }
  }, target)
}

test.describe('Approvals tab E2E -- per-tool overrides, off switch, version rule, card', () => {
  test.describe.configure({ mode: 'serial' })

  let page: Page

  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage()
  })

  test.afterAll(async () => {
    await page?.close()
  })

  test('HAT0. Admin signs in through the UI; the old approvals link redirects', async () => {
    await loginThroughUi(page, adminCredentials())
    const session = (await page.context().cookies()).find(
      cookie => cookie.name === 'control_ui_admin_session'
    )
    expect(session, 'the session cookie is set').toBeDefined()

    await page.goto(`${CONTROL_UI_URL}/agents/${encodeURIComponent(HOST_NAME)}/approvals`)
    await expect(page).toHaveURL(/\/approval-settings$/, { timeout: 30_000 })
  })

  test('HAT1. http_request to Skip asks for confirmation, then the override is stored', async () => {
    await resetApprovalTools(page)
    await openApprovalsTab(page)
    await editTools(page)

    await page.selectOption('#approval-http_request', 'skip')
    await sectionActions(page).getByRole('button', { name: 'Save', exact: true }).click()

    // Skip on a tool that asks by default loosens approval: the save waits for a confirmation.
    const dialog = page.getByRole('alertdialog', { name: 'Confirm looser approval' })
    await expect(dialog).toBeVisible({ timeout: 10_000 })
    await dialog.getByRole('button', { name: 'Save these changes' }).click()

    await expect(page.getByText('Per-tool overrides saved.')).toBeVisible({ timeout: 20_000 })

    const stored = await readHost(page)
    expect(stored.spec?.approval?.tools?.http_request).toBe(false)
  })

  test('HAT2. http_request back to Default clears the override', async () => {
    await openApprovalsTab(page)
    await editTools(page)
    await expect(page.locator('#approval-http_request')).toHaveValue('skip')

    await page.selectOption('#approval-http_request', 'default')
    await sectionActions(page).getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('Per-tool overrides saved.')).toBeVisible({ timeout: 20_000 })

    const stored = await readHost(page)
    expect(Object.hasOwn(stored.spec?.approval?.tools ?? {}, 'http_request')).toBe(false)
  })

  test('HAT3. Cancel discards a shell_exec change without saving', async () => {
    await resetApprovalTools(page)
    await openApprovalsTab(page)
    await editTools(page)
    const before = await page.locator('#approval-shell_exec').inputValue()

    await page.selectOption('#approval-shell_exec', 'skip')
    await expect(
      sectionActions(page).getByRole('button', { name: 'Save', exact: true })
    ).toBeEnabled()
    await sectionActions(page).getByRole('button', { name: 'Cancel', exact: true }).click()

    // Back in the read view; editing again shows the stored value, not the draft.
    await editTools(page)
    await expect(page.locator('#approval-shell_exec')).toHaveValue(before)
    const stored = await readHost(page)
    expect(Object.hasOwn(stored.spec?.approval?.tools ?? {}, 'shell_exec')).toBe(false)
  })

  test('HAT4. "Set to Manual now" stores Manual', async () => {
    // A Host with approval settings of its own (resetApprovalTools keeps the
    // block), so the switch writes Manual into it and creates none.
    await resetApprovalTools(page)
    await openApprovalsTab(page)
    await page.getByRole('button', { name: 'Set to Manual now', exact: true }).click()
    await expect(page.getByText(/Manual is saved\./)).toBeVisible({ timeout: 30_000 })

    // An absent ceiling runs Telegram, Slack and Teams at allow_all, so the
    // switch stores manual itself.
    const stored = await readHost(page)
    expect(stored.spec?.approval?.modeCeiling).toBe('manual')
  })

  test('HAT5. A version-less PUT that changes spec.approval is refused with 409', async () => {
    const host = await readHost(page)
    const spec = host.spec ?? {}
    const changed = {
      ...spec,
      approval: {
        ...(spec.approval ?? {}),
        tools: { ...spec.approval?.tools, http_request: true },
      },
    }

    const refused = await api<{ error?: string; reason?: string }>(page.request, 'PUT', HOST_PATH, {
      spec: changed,
    })
    expect(refused.status).toBe(409)
    expect(refused.data).toMatchObject({ error: 'conflict', reason: 'approval_requires_version' })

    // Positive partner: the same change with a stored version is accepted.
    const accepted = await putWithVersion(page, fresh => {
      const freshSpec = fresh.spec ?? {}
      return {
        ...freshSpec,
        approval: {
          ...(freshSpec.approval ?? {}),
          tools: { ...freshSpec.approval?.tools, http_request: true },
        },
      }
    })
    expect(accepted.status).toBe(200)

    await resetApprovalTools(page)
  })

  test('HAT6. A card raise asks in its dialog; the confirm stores Auto as shown', async () => {
    await resetApprovalTools(page)
    // The ceiling this test found: put back when it ends, even when an assertion fails.
    const foundCeiling = (await readHost(page)).spec?.approval?.modeCeiling
    try {
      await setModeCeiling(page, 'manual')
      const before = await readHost(page)
      await openApprovalsTab(page)
      await editCardHighestMode(page, 'Auto')

      await modesCard(page).locator(CARD_SAVE).click()
      const dialog = looseningDialog(page)
      await expect(dialog).toBeVisible({ timeout: 10_000 })
      const shown = await dialogAfterSaveLines(page)
      // Manual to Auto raises Desktop at least, and nothing is sent before the confirm.
      expect(Object.keys(shown)).toContain('Desktop')
      expect((await readHost(page)).spec?.approval?.modeCeiling, 'before the confirm').toBe(
        'manual'
      )
      await dialog.getByRole('button', { name: 'Save these changes', exact: true }).click()

      await expect(page.getByText('Modes and channels saved.').first()).toBeVisible({
        timeout: 20_000,
      })
      await expect(modesCard(page).locator('[data-card-action="edit"]')).toBeVisible()

      const stored = await readHost(page)
      expect(stored.spec?.approval?.modeCeiling).toBe('auto')
      // Only the highest mode changed: the policy and the channels are as before.
      expect(stored.spec?.approval?.defaultPolicy).toEqual(before.spec?.approval?.defaultPolicy)
      expect(stored.spec?.approval?.channels).toEqual(before.spec?.approval?.channels)
      // The read view shows each Result line the dialog listed under "After save".
      const lines = await cardResultLines(page)
      for (const [channel, after] of Object.entries(shown)) {
        expect(lines[channel], `${channel} Result line`).toBe(after)
      }
    } finally {
      await restoreModeCeiling(page, foundCeiling)
    }
  })

  test('HAT7. Two synchronous clicks on card Save, then on its confirm: one PUT each', async () => {
    await resetApprovalTools(page)
    // The ceiling this test found: put back when it ends, even when an assertion fails.
    const foundCeiling = (await readHost(page)).spec?.approval?.modeCeiling
    try {
      await setModeCeiling(page, 'auto')
      const namespace = (await readHost(page)).metadata?.namespace ?? 'mcp-host'
      const editButton = modesCard(page).locator('[data-card-action="edit"]')

      // Save: Auto to Manual lowers, so no dialog stands between Save and the write.
      await openApprovalsTab(page)
      await editCardHighestMode(page, 'Manual')
      let sequence = await latestHostEventSequence(page, namespace)
      let puts = recordHostPuts(page)
      const saveClicks = await clickTwiceSynchronously(page, { selector: CARD_SAVE })
      expect(saveClicks).toEqual({ matches: 1, enabledAfterClicks: true })
      await expect(editButton).toBeVisible({ timeout: 30_000 })
      await expect(looseningDialog(page)).toHaveCount(0)
      expect((await readHost(page)).spec?.approval?.modeCeiling).toBe('manual')
      // A second save would start at once; leave it time to show up in both counts.
      await page.waitForTimeout(2_000)
      expect(puts.stop(), 'browser PUTs after two clicks on Save').toEqual([200])
      expect(
        await hostWriteAttemptsAfter(page, namespace, sequence),
        'control-api Host write attempts after two clicks on Save'
      ).toBe(1)

      // Confirm: Manual to Auto raises, so Save opens the dialog, and its confirm sends.
      await openApprovalsTab(page)
      await editCardHighestMode(page, 'Auto')
      await modesCard(page).locator(CARD_SAVE).click()
      await expect(looseningDialog(page)).toBeVisible({ timeout: 10_000 })
      sequence = await latestHostEventSequence(page, namespace)
      puts = recordHostPuts(page)
      const confirmClicks = await clickTwiceSynchronously(page, {
        selector: '[role="alertdialog"] button',
        text: 'Save these changes',
      })
      expect(confirmClicks).toEqual({ matches: 1, enabledAfterClicks: true })
      await expect(editButton).toBeVisible({ timeout: 30_000 })
      expect((await readHost(page)).spec?.approval?.modeCeiling).toBe('auto')
      await page.waitForTimeout(2_000)
      expect(puts.stop(), 'browser PUTs after two clicks on the confirm').toEqual([200])
      expect(
        await hostWriteAttemptsAfter(page, namespace, sequence),
        'control-api Host write attempts after two clicks on the confirm'
      ).toBe(1)

      await resetApprovalTools(page)
    } finally {
      await restoreModeCeiling(page, foundCeiling)
    }
  })
})
