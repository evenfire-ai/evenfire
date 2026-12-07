// @vitest-environment node
import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Locator, chromium } from 'playwright'
import { type Plugin, createServer } from 'vite'
import { AppService } from '../../../src/appService'
import type {
  AccessCatalog,
  RpcAllowedServersResult,
  WorkflowRecipeListResult,
} from '../../../src/types'
import {
  LONG_CONNECTOR_LABEL,
  LONG_PLUGIN_LABEL,
  connectorOptions,
  pluginOptions,
} from './ProductionComposerMenuFixtures'

const UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const route = '/production-composer-menu.html'
const html =
  '<!doctype html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/src/test/ProductionComposerMenuHarness.tsx"></script></body></html>'
let producerData: {
  catalog: AccessCatalog
  servers: RpcAllowedServersResult
  workflows: WorkflowRecipeListResult
}
const plugin: Plugin = {
  name: 'production-composer-menu',
  configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      if (req.url === '/production-composer-menu-data') {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(producerData))
        return
      }
      if (req.url?.split('?')[0] !== route) return next()
      res.setHeader('Content-Type', 'text/html')
      res.end(await server.transformIndexHtml(req.url, html))
    })
  },
}

// Inspect the text range, not only the containing element: a title can have a
// nonzero box while its text is painted underneath the following menu item.
async function readableRow(row: Locator) {
  return row.evaluate(element => {
    const title = element.querySelector<HTMLElement>('.ant-menu-title-content')
    if (!title) return false
    const range = document.createRange()
    range.selectNodeContents(title)
    const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0)
    const bounds = element.getBoundingClientRect()
    const style = getComputedStyle(title)
    return (
      style.visibility === 'visible' &&
      Number(style.opacity) > 0 &&
      rects.length > 0 &&
      rects.every(
        rect =>
          rect.left >= bounds.left - 1 &&
          rect.right <= bounds.right + 1 &&
          rect.top >= bounds.top - 1 &&
          rect.bottom <= bounds.bottom + 1
      )
    )
  })
}

// Computed Chromium colors are rgb()/rgba(); reject anything else rather than
// treating an unrecognized or transparent value as an opaque surface.
async function surfaceColor(locator: Locator) {
  return locator.evaluate(element => {
    const color = getComputedStyle(element).backgroundColor
    const channels = color.match(
      /^rgba?\(\s*([\d.]+)[, ]+\s*([\d.]+)[, ]+\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/
    )
    if (!channels) throw new Error(`Unexpected computed color: ${color}`)
    return {
      color,
      rgb: channels.slice(1, 4).map(Number),
      alpha: channels[4] === undefined ? 1 : Number(channels[4]),
    }
  })
}

async function rowVisuals(row: Locator, surface: number[]) {
  return row.evaluate((element, background) => {
    const title = element.querySelector<HTMLElement>('.ant-menu-title-content')!
    const label = element.querySelector<HTMLElement>('.composer-reference-menu-label') ?? title
    const icon = element.querySelector<HTMLElement>('.ant-menu-item-icon')
    const chevron = element.querySelector<HTMLElement>('.composer-reference-menu-chevron svg')
    const bounds = element.getBoundingClientRect()
    const labelBounds = label.getBoundingClientRect()
    const color = getComputedStyle(label).color
    const channels = color.match(
      /^rgba?\(\s*([\d.]+)[, ]+\s*([\d.]+)[, ]+\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/
    )
    if (!channels) throw new Error(`Unexpected text color: ${color}`)
    const alpha = channels[4] === undefined ? 1 : Number(channels[4])
    const fg = channels
      .slice(1, 4)
      .map((value, index) => Number(value) * alpha + (background[index] ?? 0) * (1 - alpha))
    const luminance = (rgb: number[]) =>
      rgb
        .map(channel => {
          const value = channel / 255
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
        })
        .reduce((sum, value, index) => sum + value * ([0.2126, 0.7152, 0.0722][index] ?? 0), 0)
    const a = luminance(fg),
      b = luminance(background)
    const box = (node: Element | null) => {
      if (!node) return null
      const rect = node.getBoundingClientRect()
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      }
    }
    return {
      contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
      icon: box(icon),
      chevron: box(chevron),
      row: { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom },
      label: { left: labelBounds.left, right: labelBounds.right },
    }
  }, surface)
}

describe('production ComposerPanel menu presentation', () => {
  it.each([
    ['standalone', 'light', 1280],
    ['standalone', 'dark', 1280],
    ['standalone', 'light', 420],
    ['standalone', 'dark', 420],
    ['drawer', 'light', 1280],
    ['drawer', 'dark', 1280],
    ['drawer', 'light', 420],
    ['drawer', 'dark', 420],
  ])('renders usable menus (%s, %s, %s px)', async (context, theme, width) => {
    // Exercise the same producer methods used by IPC; only their upstream
    // auth responses are synthetic, following AppService producer tests.
    const service = new AppService() as any
    service.sessionToken = 'fixture-session'
    service.me = { id: 'composer-menu-qa', teamId: null }
    service.bindCurrentChatStore = async () => undefined
    service.rpcTokenManager = { clear: () => undefined }
    service.authClient = {
      getMyContexts: async () => ({ contextIds: [] }),
      getMyAgents: async () => ({
        agentNames: ['qa-agent'],
        agents: [{ name: 'qa-agent', mcpServers: connectorOptions.map(name => ({ name })) }],
      }),
      listTeams: async () => ({ currentTeamId: '', items: [] }),
      listWorkflows: async () => ({
        items: pluginOptions.map(name => ({ metadata: { namespace: 'composer-menu-qa', name } })),
        count: pluginOptions.length,
      }),
    }
    producerData = {
      catalog: await service.refreshAccessCatalog(),
      workflows: await service.listWorkflows(),
      servers: await service.listAccessibleMcpServers(),
    }
    const vite = await createServer({
      configFile: path.join(UI_ROOT, 'vite.config.ts'),
      plugins: [plugin],
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    })
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    try {
      await vite.listen()
      const address = vite.httpServer?.address()
      if (!address || typeof address === 'string') throw new Error('Vite server did not bind')
      browser = await chromium.launch({ headless: true })
      const page = await browser.newPage({ viewport: { width: Number(width), height: 860 } })
      page.setDefaultTimeout(5_000)
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto(`http://127.0.0.1:${address.port}${route}?theme=${theme}&context=${context}`)

      const referenceTrigger = page.getByRole('button', { name: 'Options for QA reference file' })
      await referenceTrigger.click()
      const reference = page.locator('.da-gfs-resource-menu__panel')
      await reference.waitFor({ state: 'visible' })
      const referenceAction = reference.locator(
        '.da-gfs-resource-menu__action[data-gfs-action="preview"]'
      )
      await referenceAction.waitFor({ state: 'visible' })
      expect(await referenceAction.isVisible()).toBe(true)
      expect(await referenceAction.isEnabled()).toBe(true)
      const referenceColor = await surfaceColor(reference)
      expect(referenceColor.alpha).toBe(1)
      await page.keyboard.press('Escape')
      await reference.waitFor({ state: 'hidden' })

      const scope = page.getByTestId(
        context === 'standalone' ? 'standalone-composer' : 'drawer-composer'
      )
      const trigger = scope.getByRole('button', { name: 'Add context' })
      await trigger.click()
      const menu = scope.locator('.composer-reference-menu-panel')
      await menu.waitFor({ state: 'visible' })
      const surface = await surfaceColor(menu)
      expect(surface.alpha).toBe(1)
      const surfaceBounds = await menu.boundingBox()
      expect(surfaceBounds).toBeTruthy()
      expect(surfaceBounds!.x).toBeGreaterThanOrEqual(-1)
      expect(surfaceBounds!.x + surfaceBounds!.width).toBeLessThanOrEqual(Number(width) + 1)
      expect(surface.rgb).toEqual(referenceColor.rgb)

      for (const name of ['Plugins', 'Connectors', 'Upload Files']) {
        const row = menu.getByRole('menuitem', { name })
        expect(await row.count()).toBe(1)
        expect(await readableRow(row), `${name} text is outside its row`).toBe(true)
        expect(
          await row.locator('.ant-menu-item-icon svg, svg.ant-menu-item-icon').count()
        ).toBeGreaterThan(0)
        const visual = await rowVisuals(row, surface.rgb)
        expect(visual.contrast, `${name} contrast`).toBeGreaterThanOrEqual(4.5)
        expect(visual.icon).toBeTruthy()
        expect(visual.icon!.width).toBeGreaterThan(0)
        expect(visual.icon!.height).toBeGreaterThan(0)
        expect(visual.icon!.left).toBeGreaterThanOrEqual(visual.row.left - 1)
        expect(visual.icon!.right).toBeLessThanOrEqual(visual.label.left + 1)
        expect(visual.icon!.top).toBeGreaterThanOrEqual(visual.row.top - 1)
        expect(visual.icon!.bottom).toBeLessThanOrEqual(visual.row.bottom + 1)
      }
      for (const name of ['Plugins', 'Connectors']) {
        const row = menu.getByRole('menuitem', { name })
        expect(await row.getAttribute('aria-haspopup')).toBe('menu')
        expect(await row.locator('.composer-reference-menu-chevron svg').count()).toBe(1)
        const visual = await rowVisuals(row, surface.rgb)
        expect(visual.chevron!.width).toBeGreaterThan(0)
        expect(visual.chevron!.height).toBeGreaterThan(0)
        expect(visual.chevron!.left).toBeGreaterThanOrEqual(visual.label.right - 1)
        expect(visual.chevron!.right).toBeLessThanOrEqual(visual.row.right + 1)
        expect(visual.chevron!.top).toBeGreaterThanOrEqual(visual.row.top - 1)
        expect(visual.chevron!.bottom).toBeLessThanOrEqual(visual.row.bottom + 1)
      }

      // Use a row that does not open a flyout over itself for the hover check.
      const upload = menu.getByRole('menuitem', { name: 'Upload Files' })
      await upload.hover()
      expect(await upload.evaluate(element => element.matches(':hover'))).toBe(true)

      // Enter the actual Ant Design menu focus path with the pointer away.
      await page.mouse.move(0, 0)
      await trigger.focus()
      await page.keyboard.press('Tab')
      await page.keyboard.press('ArrowDown')
      await expect
        .poll(() =>
          menu.evaluate(element => {
            const active = document.activeElement
            return (
              !!active &&
              element.contains(active) &&
              active.getAttribute('role') === 'menuitem' &&
              active.matches(':focus-visible')
            )
          })
        )
        .toBe(true)

      for (const item of [
        { name: 'Plugins', long: LONG_PLUGIN_LABEL, short: 'short-plugin' },
        { name: 'Connectors', long: LONG_CONNECTOR_LABEL, short: 'short-connector' },
      ]) {
        // Opening via the existing focus handler avoids flyout overlap with the pointer.
        const active = menu.getByRole('menuitem', { name: item.name })
        await active.focus()
        const flyout = page.locator('.composer-reference-submenu:visible').last()
        await flyout.waitFor({ state: 'visible' })
        const nestedMenu = flyout.locator('.ant-menu')
        await nestedMenu.getByRole('menuitem', { name: item.long }).waitFor({ state: 'visible' })
        const nestedSurface = await surfaceColor(nestedMenu)
        expect(nestedSurface.alpha).toBe(1)
        expect(nestedSurface.rgb).toEqual(referenceColor.rgb)
        for (const name of [item.short, item.long]) {
          const row = nestedMenu.getByRole('menuitem', { name, exact: true })
          expect(await row.count()).toBe(1)
          expect(await readableRow(row), `${item.name}: ${name} is clipped`).toBe(true)
          expect((await rowVisuals(row, nestedSurface.rgb)).contrast).toBeGreaterThanOrEqual(4.5)
        }
        const bounds = await flyout.evaluate(element => {
          const rect = element.getBoundingClientRect()
          const drawer = document.querySelector('.chat-drawer')?.getBoundingClientRect()
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            viewportWidth: innerWidth,
            viewportHeight: innerHeight,
            drawer: drawer && {
              left: drawer.left,
              right: drawer.right,
              top: drawer.top,
              bottom: drawer.bottom,
            },
          }
        })
        expect(bounds.left).toBeGreaterThanOrEqual(-1)
        expect(bounds.top).toBeGreaterThanOrEqual(-1)
        expect(bounds.right).toBeLessThanOrEqual(bounds.viewportWidth + 1)
        expect(bounds.bottom).toBeLessThanOrEqual(bounds.viewportHeight + 1)
        if (context === 'drawer') {
          expect(bounds.drawer).toBeTruthy()
          expect(bounds.left).toBeGreaterThanOrEqual(bounds.drawer!.left - 1)
          expect(bounds.right).toBeLessThanOrEqual(bounds.drawer!.right + 1)
          expect(bounds.top).toBeGreaterThanOrEqual(bounds.drawer!.top - 1)
          expect(bounds.bottom).toBeLessThanOrEqual(bounds.drawer!.bottom + 1)
        }
        const last = nestedMenu.getByRole('menuitem').last()
        await last.scrollIntoViewIfNeeded()
        expect(
          await last.evaluate(element => {
            const rect = element.getBoundingClientRect()
            const hit = document.elementFromPoint(
              (rect.left + rect.right) / 2,
              (rect.top + rect.bottom) / 2
            )
            return !!hit && element.contains(hit)
          })
        ).toBe(true)
      }
      expect(errors).toEqual([])
    } finally {
      await browser?.close()
      await vite.close()
    }
  })
})
