// @vitest-environment node
import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Page, chromium } from 'playwright'
import { type Plugin, createServer } from 'vite'

const UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const HARNESS_PATH = '/desktop-visual-qa.html'
const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Desktop visual QA</title></head>
  <body><div id="root"></div><script type="module" src="/src/test/DesktopVisualQAHarness.tsx"></script></body>
</html>`

const serveHarness: Plugin = {
  name: 'desktop-visual-qa-harness',
  configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      if (req.url?.split('?')[0] !== HARNESS_PATH) return next()
      const html = await server.transformIndexHtml(req.url, HARNESS_HTML)
      res.setHeader('Content-Type', 'text/html')
      res.end(html)
    })
  },
}

async function withDesktop(
  pageWidth: number,
  colorTheme: 'light' | 'dark',
  run: (page: Page) => Promise<void>
) {
  const vite = await createServer({
    configFile: path.join(UI_ROOT, 'vite.config.ts'),
    plugins: [serveHarness],
    server: { host: '127.0.0.1', port: 0, strictPort: false },
  })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    await vite.listen()
    const address = vite.httpServer?.address()
    if (!address || typeof address === 'string') throw new Error('Visual QA server did not bind')
    browser = await chromium.launch({ headless: true })
    const page = await browser.newPage({ viewport: { width: pageWidth, height: 860 } })
    const pageErrors: string[] = []
    page.on('pageerror', error => pageErrors.push(error.message))
    page.on('console', message => {
      if (message.type() === 'error') pageErrors.push(`console: ${message.text()}`)
    })
    page.on('requestfailed', request =>
      pageErrors.push(`request: ${request.url()} ${request.failure()?.errorText}`)
    )
    page.on('response', response => {
      if (response.status() >= 400)
        pageErrors.push(`response: ${response.status()} ${response.url()}`)
    })
    page.setDefaultTimeout(15_000)
    await page.goto(`http://127.0.0.1:${address.port}${HARNESS_PATH}?theme=${colorTheme}`)
    await page.waitForTimeout(500)
    if ((await page.getByTestId('message-history').count()) === 0) {
      throw new Error(
        `QA harness did not render; url=${page.url()}; errors=${pageErrors.join(' | ')}; resources=${JSON.stringify(await page.evaluate(() => performance.getEntriesByType('resource').map(entry => entry.name)))}; html=${(await page.locator('body').innerHTML()).slice(0, 500)}`
      )
    }
    await page.getByTestId('message-history').waitFor({ state: 'attached' })
    await run(page)
  } finally {
    await browser?.close()
    await vite.close()
  }
}

describe('Desktop presentation geometry in Chromium', () => {
  it.each([
    { theme: 'light' as const, width: 1280 },
    { theme: 'dark' as const, width: 1280 },
    { theme: 'light' as const, width: 420 },
    { theme: 'dark' as const, width: 420 },
  ])(
    'keeps drawer, sidebar, status, and notification geometry inside the $width px $theme viewport',
    async ({ theme, width }) => {
      await withDesktop(width, theme, async page => {
        const geometry = await page.evaluate(() => {
          const rect = (selector: string) => {
            const element = document.querySelector<HTMLElement>(selector)
            if (!element) throw new Error(`Missing ${selector}`)
            const bounds = element.getBoundingClientRect()
            return {
              left: bounds.left,
              right: bounds.right,
              top: bounds.top,
              bottom: bounds.bottom,
              width: bounds.width,
              height: bounds.height,
            }
          }
          const history = document.querySelector<HTMLElement>('[data-testid="message-history"]')!
          const surface = document.querySelector<HTMLElement>('.chat-drawer__surface')!
          const dot = document.querySelector<HTMLElement>(
            '.notification-bell-badge .ant-badge-dot'
          )!
          const bell = document.querySelector<HTMLElement>('[data-testid="notification-bell"]')!
          const root = rect('[data-testid="file-tree-root"]')
          const child = rect('[data-testid="file-tree-child"]')
          const composer = rect('[data-testid="composer-dock"]')
          const surfaceRect = surface.getBoundingClientRect()
          const dotRect = dot.getBoundingClientRect()
          const bellRect = bell.getBoundingClientRect()
          const greeting = rect('.agent-workspace-greeting')
          const agent = rect('.agent-title-selector-trigger--heading')
          const greetingFontSize = getComputedStyle(
            document.querySelector<HTMLElement>('.agent-workspace-greeting')!
          ).fontSize
          const agentFontSize = getComputedStyle(
            document.querySelector<HTMLElement>('.agent-title-selector-trigger--heading')!
          ).fontSize
          const drawerChain = [
            '.right-rail-shell',
            '.chat-drawer',
            '.ant-drawer',
            '.ant-drawer-content-wrapper',
            '.ant-drawer-content',
            '.ant-drawer-body',
            '.chat-drawer__surface',
          ].map(selector => {
            const element = document.querySelector<HTMLElement>(selector)
            if (!element) return { selector, missing: true }
            const bounds = element.getBoundingClientRect()
            const style = getComputedStyle(element)
            return {
              selector,
              top: bounds.top,
              bottom: bounds.bottom,
              height: bounds.height,
              display: style.display,
              flex: style.flex,
              minHeight: style.minHeight,
              overflowY: style.overflowY,
            }
          })
          return {
            root,
            child,
            composer,
            surface: {
              top: surfaceRect.top,
              bottom: surfaceRect.bottom,
              scrollHeight: surface.scrollHeight,
              clientHeight: surface.clientHeight,
              scrollWidth: surface.scrollWidth,
              clientWidth: surface.clientWidth,
            },
            history: {
              top: history.getBoundingClientRect().top,
              bottom: history.getBoundingClientRect().bottom,
              scrollHeight: history.scrollHeight,
              clientHeight: history.clientHeight,
            },
            dotContained:
              dotRect.left >= bellRect.left &&
              dotRect.right <= bellRect.right &&
              dotRect.top >= bellRect.top &&
              dotRect.bottom <= bellRect.bottom,
            greeting,
            agent,
            greetingFontSize,
            agentFontSize,
            drawerChain,
            viewportWidth: window.innerWidth,
            status: document
              .querySelector('[role="status"][aria-label="Running"]')
              ?.getAttribute('aria-label'),
            statusDot: Boolean(
              document.querySelector('.chat-state-indicator .ant-badge-status-dot')
            ),
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          }
        })

        if (geometry.history.scrollHeight <= geometry.history.clientHeight) {
          throw new Error(`chat geometry: ${JSON.stringify(geometry)}`)
        }

        expect(geometry.dotContained).toBe(true)
        expect(geometry.root.left).toBeLessThan(geometry.child.left)
        expect(geometry.child.left - geometry.root.left).toBeGreaterThan(4)
        expect(geometry.history.scrollHeight).toBeGreaterThan(geometry.history.clientHeight)
        expect(geometry.composer.bottom).toBeLessThanOrEqual(geometry.surface.bottom + 1)
        expect(geometry.surface.scrollHeight).toBeLessThanOrEqual(geometry.surface.clientHeight + 1)
        expect(geometry.surface.scrollWidth).toBeLessThanOrEqual(geometry.surface.clientWidth + 1)
        expect(geometry.overflowX).toBeLessThanOrEqual(1)
        expect(geometry.status).toBe('Running')
        expect(geometry.statusDot).toBe(true)
        expect(geometry.agent.left).toBeGreaterThanOrEqual(geometry.greeting.left)
        expect(geometry.agent.left).toBeLessThan(geometry.greeting.right + 80)
        expect(geometry.agentFontSize).toBe(geometry.greetingFontSize)
        expect(Math.abs(geometry.composer.bottom - geometry.surface.bottom)).toBeLessThanOrEqual(2)

        const history = page.getByTestId('message-history')
        const initialScrollTop = await history.evaluate(element => element.scrollTop)
        await history.evaluate(element => {
          element.scrollTop = 120
        })
        await expect
          .poll(() => history.evaluate(element => element.scrollTop))
          .toBeGreaterThan(initialScrollTop)

        const switcher = page.getByRole('combobox', { name: 'Open chats' })
        await switcher.click()
        await page.getByRole('option', { name: 'Second conversation' }).click()
        await expectSelectedConversation(page, 'two')
        await switcher.click()
        await page.locator('.ant-select-dropdown').getByRole('button', { name: 'New chat' }).click()
        await expectSelectedConversation(page, 'new chat')
        const drawerSurfaceStyle = await page
          .locator('.chat-drawer .agent-workspace-shell')
          .evaluate(element => ({
            background: getComputedStyle(element).backgroundColor,
            greetingFontSize: getComputedStyle(element.querySelector('.agent-workspace-greeting')!)
              .fontSize,
            agentFontSize: getComputedStyle(
              element.querySelector('.agent-title-selector-trigger--heading')!
            ).fontSize,
          }))
        expect(drawerSurfaceStyle.background).toBe('rgba(0, 0, 0, 0)')
        expect(drawerSurfaceStyle.agentFontSize).toBe(drawerSurfaceStyle.greetingFontSize)
      })
    }
  )
})

async function expectSelectedConversation(page: Page, expected: string) {
  await page.getByTestId('selected-conversation').getByText(expected).waitFor()
}
