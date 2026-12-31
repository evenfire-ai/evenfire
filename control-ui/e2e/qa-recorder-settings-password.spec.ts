// control-ui/e2e/qa-recorder-settings-password.spec.ts
//
// MUTATING QA recorder journey. Opt-in only: set QA_RECORDER_CONFIRM_MUTATIONS=1
// in .env.qa-recorder. Changes the logged-in admin's own password to a clearly
// temporary value, re-logs-in with it, then reverts the password BACK to the
// original from adminCredentials() afterwards so .env.qa-recorder keeps working.
//
// The temporary password is the original one with TEMPORARY_END behind it. So whoever
// has .env.qa-recorder knows it too, also when the way back fails, which this reports.
// With unified accounts it is also the password of the Desktop App.
import { type Page, expect, test } from '@playwright/test'
import {
  CONTROL_API_URL,
  CONTROL_UI_URL,
  SETTINGS_SUBTITLE,
  adminCredentials,
  assertAllowedTarget,
  awaitRecorderPasswordPace,
  loginThroughUi,
  requireRecorderConfirm,
  screenshotAndLog,
} from './qa-recorder-helpers'

const TEMPORARY_END = '-qa-recorder-temp'

async function changePassword(page: Page, from: string, to: string): Promise<void> {
  await page.goto(`${CONTROL_UI_URL}/settings`)
  await expect(page.getByText(SETTINGS_SUBTITLE)).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Change password', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Change password' })
  await expect(dialog).toBeVisible({ timeout: 20_000 })
  await dialog.getByLabel('Current password').fill(from)
  await dialog.getByLabel('New password').fill(to)
  await dialog.getByLabel('Confirm new password').fill(to)
  await awaitRecorderPasswordPace()
  await dialog.getByRole('button', { name: 'Save password', exact: true }).click()
  await expect(page.getByText('Password updated. Sign in again.', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Sign in$/ })).toBeVisible({ timeout: 20_000 })
}

test.describe('optional QA recorder: Control UI settings password', () => {
  let mayHaveChanged = false

  // Not in a `finally`: this has a time limit of its own when the journey has used up its own.
  test.afterEach(async ({ page }) => {
    if (!mayHaveChanged) return
    const original = adminCredentials()
    const temporary = { ...original, password: original.password + TEMPORARY_END }
    try {
      await page.context().clearCookies()
      await loginThroughUi(page, temporary)
      await changePassword(page, temporary.password, original.password)
    } catch (error) {
      // The change may never have happened, or this one has and its answer was lost.
      await page.context().clearCookies()
      await loginThroughUi(page, original).catch(() => {
        throw new Error(
          'The password of the recorder administrator was not set back. It is probably the ' +
            `one of .env.qa-recorder with "${TEMPORARY_END}" at its end. Change it back by hand.`,
          { cause: error }
        )
      })
    }
  })

  test('records change password and revert to original', async ({ page }, testInfo) => {
    requireRecorderConfirm(
      'QA_RECORDER_CONFIRM_MUTATIONS',
      'This journey changes the admin password to a temporary value, and reverts it afterwards.'
    )
    assertAllowedTarget('CONTROL_UI_URL', CONTROL_UI_URL)
    assertAllowedTarget('CONTROL_API_URL', CONTROL_API_URL)

    const original = adminCredentials()
    const temporary = { ...original, password: original.password + TEMPORARY_END }

    await loginThroughUi(page, original)
    mayHaveChanged = true
    await changePassword(page, original.password, temporary.password)
    await loginThroughUi(page, temporary)
    await screenshotAndLog(page, testInfo, 'control-ui-settings-password')
  })
})
