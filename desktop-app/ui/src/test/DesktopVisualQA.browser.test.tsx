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
          const rootIcon = rect('[data-testid="file-tree-root"] .da-file-explorer__icon')
          const longRootIcon = rect('[data-testid="file-tree-root-long"] .da-file-explorer__icon')
          const rootName = rect('[data-testid="file-tree-root"] .da-file-explorer__name')
          const longRootName = rect('[data-testid="file-tree-root-long"] .da-file-explorer__name')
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
            statusSpinner: Boolean(document.querySelector('.chat-state-indicator .ant-spin-dot')),
            menu: (() => {
              const element = document.querySelector<HTMLElement>('.composer-reference-menu-panel')!
              const bounds = element.getBoundingClientRect()
              return {
                left: bounds.left,
                right: bounds.right,
                width: bounds.width,
                scrollWidth: element.scrollWidth,
                clientWidth: element.clientWidth,
                borderRightWidth: getComputedStyle(element).borderRightWidth,
                labels: [...element.querySelectorAll('.ant-menu-title-content')].map(
                  item => item.textContent
                ),
              }
            })(),
            plusButton: (() => {
              const element = document.querySelector<HTMLElement>('.composer-reference-trigger')!
              const style = getComputedStyle(element)
              return { background: style.backgroundColor, borderColor: style.borderColor }
            })(),
            submenu: (() => {
              const element = document.querySelector<HTMLElement>(
                '.desktop-qa-submenu-probe .ant-menu'
              )!
              const wrapper = element.parentElement!
              const bounds = wrapper.getBoundingClientRect()
              return {
                left: bounds.left,
                right: bounds.right,
                width: bounds.width,
                scrollWidth: wrapper.scrollWidth,
                clientWidth: wrapper.clientWidth,
                borderRightWidth: getComputedStyle(element).borderRightWidth,
                labels: [...element.querySelectorAll('.ant-menu-title-content')].map(
                  item => item.textContent
                ),
              }
            })(),
            treeContent: { rootIcon, longRootIcon, rootName, longRootName },
            titlebarToggleDisplay: getComputedStyle(
              document.querySelector<HTMLElement>('.compact-navigation-toggle')!
            ).display,
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          }
        })

        expect.soft(geometry.dotContained).toBe(true)
        expect.soft(geometry.root.left).toBeLessThan(geometry.child.left)
        expect.soft(geometry.child.left - geometry.root.left).toBeGreaterThan(4)
        expect.soft(geometry.treeContent.longRootIcon.left).toBe(geometry.treeContent.rootIcon.left)
        expect.soft(geometry.treeContent.longRootName.left).toBe(geometry.treeContent.rootName.left)
        expect.soft(geometry.history.scrollHeight).toBeGreaterThan(geometry.history.clientHeight)
        expect.soft(geometry.composer.bottom).toBeLessThanOrEqual(geometry.surface.bottom + 1)
        expect
          .soft(geometry.surface.scrollHeight)
          .toBeLessThanOrEqual(geometry.surface.clientHeight + 1)
        expect
          .soft(geometry.surface.scrollWidth)
          .toBeLessThanOrEqual(geometry.surface.clientWidth + 1)
        expect.soft(geometry.overflowX).toBeLessThanOrEqual(1)
        expect.soft(geometry.status).toBe('Running')
        expect.soft(geometry.statusSpinner).toBe(true)
        expect.soft(geometry.statusDot).toBe(false)
        expect.soft(geometry.agent.left).toBeGreaterThanOrEqual(geometry.greeting.left)
        expect.soft(geometry.agent.left).toBeLessThan(geometry.greeting.right + 80)
        expect.soft(geometry.agentFontSize).toBe(geometry.greetingFontSize)
        expect
          .soft(Math.abs(geometry.composer.bottom - geometry.surface.bottom))
          .toBeLessThanOrEqual(2)
        expect.soft(geometry.menu.width).toBeGreaterThanOrEqual(200)
        expect.soft(geometry.menu.labels.some(label => label?.includes('Plugins'))).toBe(true)
        expect.soft(geometry.menu.labels).toContain('Upload Files')
        expect.soft(geometry.menu.scrollWidth).toBeLessThanOrEqual(geometry.menu.clientWidth + 1)
        expect.soft(geometry.menu.borderRightWidth).toBe('0px')
        expect.soft(geometry.plusButton.background).not.toBe('rgba(0, 0, 0, 0)')
        expect.soft(geometry.submenu.width).toBeGreaterThanOrEqual(200)
        expect.soft(geometry.submenu.labels).toContain('Long integration plugin option')
        expect
          .soft(geometry.submenu.scrollWidth)
          .toBeLessThanOrEqual(geometry.submenu.clientWidth + 1)
        expect.soft(geometry.submenu.borderRightWidth).toBe('0px')
        expect.soft(geometry.submenu.right).toBeLessThanOrEqual(width + 1)
        expect.soft(geometry.treeContent.rootIcon.left).toBe(geometry.treeContent.longRootIcon.left)
        expect.soft(geometry.titlebarToggleDisplay === 'none').toBe(width > 759)
        const runningStatus = page.locator(
          '.desktop-qa-status [role="status"][aria-label="Running"]'
        )
        await runningStatus.hover()
        await expect
          .poll(() => page.locator('[role="tooltip"]').first().textContent())
          .toContain('Running')
        await page.locator('.desktop-qa-submenu-probe').evaluate(element => {
          ;(element as HTMLElement).style.display = 'none'
        })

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
        expect.soft(drawerSurfaceStyle.background).toBe('rgba(0, 0, 0, 0)')
        expect.soft(drawerSurfaceStyle.agentFontSize).toBe(drawerSurfaceStyle.greetingFontSize)

        await page.locator('.chat-drawer .agent-title-selector-trigger--heading').click()
        const agentMenu = page
          .locator('.agent-title-selector-menu, [role="menu"] > .ant-card')
          .first()
        await expect
          .poll(() => agentMenu.evaluate(element => element.getBoundingClientRect().width > 0))
          .toBe(true)
        expect
          .soft(await agentMenu.evaluate(element => element.getBoundingClientRect().width))
          .toBeGreaterThanOrEqual(240)
        const longAgentOption = agentMenu.getByRole('menuitem', {
          name: 'A significantly longer agent name',
          exact: true,
        })
        await expect
          .poll(() =>
            longAgentOption.evaluate(element => element.getBoundingClientRect().width > 0)
          )
          .toBe(true)
        const agentLabelStarts = await agentMenu
          .locator('.agent-title-selector-row-label')
          .evaluateAll(elements => elements.map(element => element.getBoundingClientRect().left))
        expect.soft(new Set(agentLabelStarts).size).toBe(1)
        await page.keyboard.press('Escape')

        await switcher.click()
        await page.getByRole('option', { name: 'Second conversation' }).click()
        await expectSelectedConversation(page, 'two')
        const modelSelector = page.locator('.chat-drawer .model-selector')
        const modelTrigger = modelSelector.getByRole('combobox', { name: /Model —/ })
        await modelTrigger.click()
        const modelDropdown = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden)')
        const modelOption = modelDropdown.getByText('Opus 4.8', { exact: true })
        await expect
          .poll(() => modelOption.evaluate(element => element.getBoundingClientRect().width > 0))
          .toBe(true)
        await modelOption.click()
        await expect.poll(() => modelSelector.getAttribute('data-model')).toBe('claude-opus-4-8')
        await expect
          .poll(() => modelSelector.locator('.ant-select-content').textContent())
          .toContain('Opus 4.8')

        await page.getByRole('button', { name: 'Open environment selector' }).click()
        const environmentButton = page
          .locator(
            '#auth-runtime-dock-panel .runtime-config-option-button, #auth-runtime-dock-panel button[aria-pressed]'
          )
          .first()
        await expect
          .poll(() =>
            environmentButton.evaluate(element => element.getBoundingClientRect().width > 0)
          )
          .toBe(true)
        const environmentAlignment = await environmentButton.evaluate(element => {
          const button = element.getBoundingClientRect()
          const text = element
            .querySelector('.runtime-config-option-label')!
            .getBoundingClientRect()
          const style = getComputedStyle(element)
          return {
            buttonLeft: button.left,
            textLeft: text.left,
            justifyContent: style.justifyContent,
          }
        })
        expect.soft(environmentAlignment.textLeft).toBeGreaterThan(environmentAlignment.buttonLeft)
        expect.soft(environmentAlignment.justifyContent).toBe('flex-start')

        await page.getByRole('button', { name: 'Empty notifications probe' }).click()
        const notificationContent = page.locator('.notification-tray-content')
        await expect
          .poll(() =>
            notificationContent.evaluate(element => element.getBoundingClientRect().width > 0)
          )
          .toBe(true)
        const notificationSurface = await notificationContent.evaluate(element => {
          const style = getComputedStyle(element)
          return {
            background: style.backgroundColor,
            borderWidth: style.borderWidth,
            boxShadow: style.boxShadow,
          }
        })
        expect.soft(notificationSurface.background).toBe('rgba(0, 0, 0, 0)')
        expect.soft(notificationSurface.borderWidth).toBe('0px')
        expect.soft(notificationSurface.boxShadow).toBe('none')
        expect
          .soft(
            await notificationContent.evaluate(element => getComputedStyle(element).backgroundColor)
          )
          .toBe('rgba(0, 0, 0, 0)')
      })
    }
  )
})

async function expectSelectedConversation(page: Page, expected: string) {
  await page.getByTestId('selected-conversation').getByText(expected).waitFor()
}
