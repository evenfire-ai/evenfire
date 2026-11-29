import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import { type Browser, type Page, chromium } from 'playwright'
import { build } from 'vite'

const UI_ROOT = path.resolve(__dirname, '../../ui/src')
let browser: Browser
let page: Page
let bundle: string
let pageErrors: string[]

const frames = (count = 8) =>
  page.evaluate(async count => {
    for (let index = 0; index < count; index += 1) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    }
  }, count)

async function mount(empty: boolean) {
  await page.evaluate(empty => {
    ;(window as any).agentTitleSelectorFocus.render(empty)
  }, empty)
  await frames()
}

describe('AgentTitleSelector focus ownership in Chromium', () => {
  beforeAll(async () => {
    const output = await build({
      configFile: path.resolve(__dirname, '../../ui/vite.config.ts'),
      logLevel: 'silent',
      define: { 'process.env.NODE_ENV': JSON.stringify('development') },
      build: {
        write: false,
        minify: false,
        lib: {
          entry: path.join(__dirname, '__fixtures__/agentTitleSelectorFocus.tsx'),
          name: 'AgentTitleSelectorFocusFixture',
          formats: ['iife'],
        },
      },
    })
    const result = Array.isArray(output) ? output[0] : output
    if (!result || !('output' in result)) throw new Error('Expected a bundled browser fixture')
    const chunk = result.output.find(item => item.type === 'chunk')
    if (!chunk || chunk.type !== 'chunk') throw new Error('Missing browser fixture')
    bundle = chunk.code
    browser = await chromium.launch({ headless: true })
  }, 30_000)

  beforeEach(async () => {
    page = await browser.newPage()
    pageErrors = []
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.setContent(
      '<html><body><button id="outside">Outside</button><div id="selector-fixture"></div></body></html>'
    )
    for (const file of ['styles/tokens.css', 'styles.css']) {
      await page.addStyleTag({ path: path.join(UI_ROOT, file) })
    }
    await page.addScriptTag({ content: bundle })
    await mount(false)
  })

  afterEach(async () => {
    await page?.close()
    expect(pageErrors).toEqual([])
  })

  afterAll(async () => {
    await browser?.close()
  })

  it('preserves pinned-dev trigger focus when the main menu opens', async () => {
    await page.getByRole('button', { name: 'Switch chat agent' }).click()
    await frames()
    const focused = await page
      .getByRole('button', { name: 'Switch chat agent' })
      .evaluate(node => node === document.activeElement)
    expect(focused).toBe(true)
  })

  it('preserves pinned-dev row-trigger focus when a route menu opens', async () => {
    await page.getByRole('button', { name: 'Switch chat agent' }).click()
    await frames()
    await page.getByRole('menuitem', { name: 'Open Alpha sections' }).click()
    await frames()
    const focused = await page
      .getByRole('menuitem', { name: 'Open Alpha sections' })
      .evaluate(node => node === document.activeElement)
    expect(focused).toBe(true)
  })

  it('keeps focus on the trigger when options are empty', async () => {
    await mount(true)
    await page.getByRole('button', { name: 'Switch chat agent' }).click()
    await frames()
    const focused = await page
      .getByRole('button', { name: 'Switch chat agent' })
      .evaluate(node => node === document.activeElement)
    const menus = page.getByRole('menu')
    const ownMenuItems = await menus.nth(1).getByRole('menuitem').count()
    const otherFocused = await page
      .getByRole('button', { name: 'Other popup target' })
      .evaluate(node => node === document.activeElement)
    expect(focused).toBe(true)
    expect(ownMenuItems).toBe(0)
    expect(otherFocused).toBe(false)
  })
})
