#!/usr/bin/env node
/**
 * Signs in on a page with a real browser, loads the page again, and says whether the
 * browser is still signed in. Used by scripts/e2e/unified-identity-cutover.sh.
 *
 *   browser-sign-in.mjs installed <chromium|firefox|webkit>
 *   browser-sign-in.mjs <control-ui|profile-ui> <chromium|firefox|webkit>
 *
 * The address of the page, the e-mail address and the password come as one JSON object
 * on the standard input, because arguments show in a process list.
 *
 * Exit codes: 0 yes, 1 no, 3 the browser is not installed.
 */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { text } from 'node:stream/consumers'

/** The field of the e-mail address, and the one of the password. */
const FIELDS = {
  'control-ui': ['#cu-login-user', '#cu-login-pass'],
  'profile-ui': ['#profile-login-email', '#profile-login-password'],
}
const TIMEOUT_MS = 60_000

function findBrowser(name) {
  const require = createRequire(new URL('../../tests/e2e/playwright/package.json', import.meta.url))
  try {
    const browser = require('@playwright/test')[name]
    return browser && existsSync(browser.executablePath()) ? browser : null
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return null
    throw error
  }
}

const [what, name] = process.argv.slice(2)
const browser = findBrowser(name)
if (!browser) process.exit(3)
if (what === 'installed') process.exit(0)

const { url, email, password } = JSON.parse(await text(process.stdin))
const [emailField, passwordField] = FIELDS[what]
const running = await browser.launch()
let step = 'open the page'
try {
  const page = await running.newPage()
  page.setDefaultTimeout(TIMEOUT_MS)
  await page.goto(url)
  step = 'sign in'
  await page.locator(emailField).fill(email)
  await page.locator(passwordField).fill(password)
  await page.locator(passwordField).press('Enter')
  await page.getByLabel('Main navigation').waitFor()
  // The page can show this from its memory. A cookie that the browser did not keep is
  // missed only now.
  step = 'stay signed in after the page was loaded again'
  await page.reload()
  await page.getByLabel('Main navigation').waitFor()
} catch (error) {
  // Not the error itself: Playwright writes into it what it has filled in.
  console.error(`${name} did not ${step} (${error.name})`)
  process.exitCode = 1
} finally {
  await running.close()
}
