// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { type Plugin, createServer, loadConfigFromFile } from 'vite'
import { downloadResult, resolvedFile } from '../gfs/__fixtures__/gfsProducerFixtures'

/*
 * Spec 140 A6 real render: the real preview body and real mermaid@12.3.0 in
 * Chromium under the production renderer CSP, served over http. The file://
 * checks (directive gate, locked config, U+00A0) are in
 * GfsMermaidPreview.file.browser.test.tsx. The CSP is read from
 * `ui/index.html` and served as a response header for the fixture page. The
 * React refresh plugin is left out because its inline dev preamble is not part
 * of the production page and would itself violate `script-src 'self'`.
 */

const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function productionCsp(): string {
  const html = readFileSync(path.join(uiRoot, 'index.html'), 'utf8')
  const match = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)
  if (!match) throw new Error('ui/index.html has no Content-Security-Policy meta')
  return match[1]!
}

function cspHeader(csp: string): Plugin {
  return {
    name: 'gfs-mermaid-production-csp',
    configureServer(server) {
      server.middlewares.use((_req, res, next) => {
        res.setHeader('Content-Security-Policy', csp)
        next()
      })
    },
  }
}

const HOSTILE = [
  'flowchart LR',
  '  A["<img src=x onerror=alert(1)>"] --> B["<script>alert(2)</script>"]',
  '  click A "javascript:alert(3)"',
].join('\n')
const MARKDOWN = [
  '# Diagrams',
  '',
  '```mermaid',
  HOSTILE,
  '```',
  '',
  '```mermaid',
  'sequenceDiagram',
  '  Alice->>Bob: <script>alert(4)</script>',
  '```',
  '',
  '```mermaid',
  'flowchart LR',
  '  A -->',
  '```',
  '',
].join('\n')

describe('GFS Markdown preview Mermaid diagrams in Chromium (spec 140)', () => {
  it('renders real diagrams as sized, inert images under the production CSP', async () => {
    const csp = productionCsp()
    const loaded = await loadConfigFromFile(
      { command: 'serve', mode: 'test' },
      path.join(uiRoot, 'vite.config.ts')
    )
    if (!loaded) throw new Error('ui/vite.config.ts did not load')
    const { config } = loaded
    // A fresh dependency cache per run, scanned from the fixture page before the
    // server answers: every run starts cold and deterministic, so Vite never
    // discovers a dependency mid-load and reloads the page (re-optimization).
    const cacheDir = mkdtempSync(path.join(tmpdir(), 'gfs-mermaid-vite-cache-'))
    const vite = await createServer({
      configFile: false,
      cacheDir,
      root: uiRoot,
      base: '/',
      define: config.define,
      resolve: config.resolve,
      plugins: [cspHeader(csp)],
      logLevel: 'warn',
      optimizeDeps: {
        ...config.optimizeDeps,
        entries: ['gfs-mermaid-preview.html'],
        include: [...(config.optimizeDeps?.include ?? []), 'mermaid'],
      },
      server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    })
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    try {
      await vite.listen()
      const address = vite.httpServer?.address()
      if (!address || typeof address === 'string') throw new Error('vite has no TCP address')

      browser = await chromium.launch({ headless: true })
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      page.setDefaultTimeout(30_000)
      const pageErrors: string[] = []
      page.on('pageerror', error => pageErrors.push(error.message))
      await page.addInitScript(markdown => {
        const violations: string[] = []
        Object.defineProperty(window, '__cspViolations', { value: violations })
        document.addEventListener('securitypolicyviolation', event => {
          violations.push(`${event.violatedDirective} ${event.blockedURI}`)
        })
        const bytes = new TextEncoder().encode(markdown).buffer
        Object.defineProperty(window, 'clerum', {
          configurable: true,
          value: { gfs: { downloadPreview: async () => ({ bytes }) } },
        })
      }, MARKDOWN)

      const response = await page.goto(
        `http://127.0.0.1:${address.port}/gfs-mermaid-preview.html`,
        { waitUntil: 'domcontentloaded' }
      )
      expect(response?.headers()['content-security-policy']).toBe(csp)

      const article = page.getByRole('article', { name: 'Markdown preview of diagram.md' })
      const images = article.getByRole('img', { name: 'Mermaid diagram' })
      await page.waitForTimeout(1_000)
      const initialCount = await images.count()
      if (initialCount !== 2)
        throw new Error(
          JSON.stringify({
            body: await page.locator('#root').innerText(),
            html: await page.locator('#root').innerHTML(),
            pageErrors,
            csp: await page.evaluate(
              () => (window as unknown as { __cspViolations: string[] }).__cspViolations
            ),
          })
        )
      await article.getByText('Diagram could not be rendered.').waitFor()

      const shown = await images.evaluateAll(elements =>
        Promise.all(
          (elements as HTMLImageElement[]).map(async img => {
            await img.decode()
            const prefix = 'data:image/svg+xml;charset=utf-8,'
            const markup = decodeURIComponent(img.src.slice(prefix.length))
            const root = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement
            const viewBox = (root.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number)
            return {
              prefixed: img.src.startsWith(prefix),
              naturalWidth: img.naturalWidth,
              naturalHeight: img.naturalHeight,
              viewBoxWidth: viewBox[2],
              viewBoxHeight: viewBox[3],
              renderedWidth: img.getBoundingClientRect().width,
              surface: getComputedStyle(img.parentElement!.parentElement!).backgroundColor,
              markup,
            }
          })
        )
      )
      for (const image of shown) {
        expect(image.prefixed).toBe(true)
        // The image's intrinsic size is the diagram's own (not 300x150 / 100%).
        expect(image.viewBoxWidth).toBeGreaterThan(0)
        expect(image.naturalWidth).toBe(Math.round(image.viewBoxWidth!))
        expect(image.naturalHeight).toBe(Math.round(image.viewBoxHeight!))
        expect(image.renderedWidth).toBeGreaterThan(0)
        expect(image.surface).toBe('rgb(255, 255, 255)')
        // Hostile labels and the click directive produce no script-capable markup.
        expect(image.markup).not.toMatch(/<script|foreignObject|onerror|javascript:/i)
      }

      // The invalid fence stays readable source; each diagram is an inert <img>.
      const dom = await article.evaluate(el => ({
        code: Array.from(el.querySelectorAll('pre > code.language-mermaid')).map(
          code => code.textContent
        ),
        unsafe: el.querySelectorAll('svg, script, iframe, foreignObject').length,
      }))
      expect(dom).toEqual({ code: ['flowchart LR\n  A -->\n'], unsafe: 0 })
      // Mermaid draws in a temporary document.body node; it is removed afterwards.
      expect(
        await page.evaluate(() => document.querySelectorAll('body svg, body iframe').length)
      ).toBe(0)
      expect(
        await page.evaluate(
          () => (window as unknown as { __cspViolations: string[] }).__cspViolations
        )
      ).toEqual([])
      expect(pageErrors).toEqual([])

      await page.evaluate(() => {
        const pane = document.querySelector<HTMLElement>('.da-gfs-preview-page')!
        pane.style.position = 'fixed'
        pane.style.left = '320px'
        pane.style.top = '12px'
        pane.style.width = '280px'
        pane.style.height = '220px'
        pane.style.flex = 'none'
        const scroller = document.querySelector<HTMLElement>(
          '.da-gfs-markdown-preview-dialog__body'
        )!
        scroller.scrollTop = scroller.scrollHeight
      })
      const pane = page.locator('.da-gfs-preview-page')
      const paneBounds = await pane.boundingBox()
      if (!paneBounds) throw new Error('preview pane has no browser bounds')
      const scroller = page.locator('.da-gfs-markdown-preview-dialog__body')
      const retainedScroll = await scroller.evaluate(element => element.scrollTop)
      expect(retainedScroll).toBeGreaterThan(0)

      const openers = article.getByRole('button', { name: 'Open Mermaid diagram preview' })
      await openers.first().scrollIntoViewIfNeeded()
      await openers.first().click()
      const articleScrollBeforeViewer = await scroller.evaluate(element => element.scrollTop)
      const viewer = page.getByRole('region', { name: 'Mermaid diagram' })
      const closeButton = page.getByRole('button', { name: 'Close diagram preview' })
      await viewer.waitFor()
      expect(await closeButton.evaluate(element => document.activeElement === element)).toBe(true)
      expect(await viewer.getAttribute('aria-modal')).toBeNull()
      const viewerBounds = await page.locator('.da-gfs-mermaid-viewer').boundingBox()
      const paneInnerBounds = await pane.evaluate(element => {
        const node = element as HTMLElement
        const rect = node.getBoundingClientRect()
        return {
          x: rect.x + node.clientLeft,
          y: rect.y + node.clientTop,
          width: node.clientWidth,
          height: node.clientHeight,
        }
      })
      expect(viewerBounds).toEqual(paneInnerBounds)
      expect(
        await page
          .locator('.da-gfs-preview-content')
          .evaluate(element => (element as HTMLElement).inert)
      ).toBe(true)
      await page.evaluate(() => window.__mountPreviewPermissionNotice?.())
      const retryButton = page.locator('.da-gfs-preview-permission-notices button')
      const coveredRetry = await retryButton.evaluate(button => {
        ;(button as HTMLButtonElement).focus()
        return {
          inertOwner: button.closest('.da-gfs-preview-content')?.inert === true,
          focused: document.activeElement === button,
        }
      })
      expect(coveredRetry).toEqual({ inertOwner: true, focused: false })
      const retryBounds = await retryButton.boundingBox()
      if (!retryBounds) throw new Error('covered permission retry has no browser bounds')
      await page.mouse.click(
        retryBounds.x + retryBounds.width / 2,
        retryBounds.y + retryBounds.height / 2
      )
      expect(await page.evaluate(() => window.__permissionRetryClicks ?? 0)).toBe(0)
      await closeButton.focus()
      expect(await closeButton.evaluate(element => document.activeElement === element)).toBe(true)

      const outsideButton = page.getByRole('button', { name: 'Application action' })
      await page.keyboard.press('Tab')
      expect(
        await page.evaluate(() =>
          (document.activeElement as HTMLElement | null)?.getAttribute('aria-label')
        )
      ).toBe(
        'Diagram canvas. Scroll to move around the diagram, hold Shift while scrolling for horizontal movement, and drag to pan.'
      )
      await page.keyboard.press('Tab')
      expect(
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.outerHTML)
      ).toContain('app-outside')
      await page.keyboard.press('Shift+Tab')
      expect(
        await page.evaluate(() =>
          (document.activeElement as HTMLElement | null)?.getAttribute('aria-label')
        )
      ).toBe(
        'Diagram canvas. Scroll to move around the diagram, hold Shift while scrolling for horizontal movement, and drag to pan.'
      )
      await page.keyboard.press('Shift+Tab')
      expect(await closeButton.evaluate(element => document.activeElement === element)).toBe(true)
      await outsideButton.click()
      expect(await page.evaluate(() => window.__outsideControlClicks)).toBe(1)
      const outsideInput = page.getByRole('textbox', { name: 'Application text field' })
      await outsideInput.fill('')
      await outsideInput.pressSequentially('-+0')
      expect(await outsideInput.inputValue()).toBe('-+0')
      await outsideInput.press('Escape')
      await viewer.waitFor()
      await closeButton.evaluate(element => (element as HTMLButtonElement).click())
      await expect.poll(() => viewer.count()).toBe(0)
      expect(await outsideInput.evaluate(element => document.activeElement === element)).toBe(true)
      await retryButton.focus()
      expect(await retryButton.evaluate(element => document.activeElement === element)).toBe(true)
      await retryButton.press('Enter')
      expect(await page.evaluate(() => window.__permissionRetryClicks ?? 0)).toBe(1)
      await openers.first().click()
      await viewer.waitFor()

      await page.getByRole('button', { name: '100%' }).click()
      const zoomSlider = page.getByRole('slider', { name: 'Diagram zoom level' })
      await expect.poll(() => zoomSlider.getAttribute('aria-valuetext')).toBe('100%')
      const zoomIn = page.getByRole('button', { name: 'Zoom in' })
      for (let index = 0; index < 6 && !(await zoomIn.isDisabled()); index += 1)
        await zoomIn.click()
      const viewport = page.getByRole('region', { name: /Diagram canvas/ })
      const canPan = await viewport.evaluate(element => {
        const node = element as HTMLElement
        return node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight
      })
      expect(canPan).toBe(true)
      const viewportBounds = await viewport.boundingBox()
      if (!viewportBounds) throw new Error('diagram canvas has no browser bounds')
      await page.mouse.move(viewportBounds.x + 250, viewportBounds.y + 150)
      await page.mouse.down()
      await page.mouse.move(viewportBounds.x + 80, viewportBounds.y + 100)
      await page.mouse.up()
      const moved = await viewport.evaluate(element => {
        const node = element as HTMLElement
        return node.scrollLeft > 0 || node.scrollTop > 0
      })
      expect(moved).toBe(true)
      await page.keyboard.press('Escape')
      await expect.poll(() => viewer.count()).toBe(0)
      await openers.first().evaluate(element => (element as HTMLButtonElement).click())
      await viewer.waitFor()
      const interruptedViewport = page.getByRole('region', { name: /Diagram canvas/ })
      await page.getByRole('button', { name: '100%' }).click()
      const interruptedZoomIn = page.getByRole('button', { name: 'Zoom in' })
      for (let index = 0; index < 6 && !(await interruptedZoomIn.isDisabled()); index += 1)
        await interruptedZoomIn.click()
      const interruptedCanPan = await interruptedViewport.evaluate(element => {
        const node = element as HTMLElement
        return node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight
      })
      expect(interruptedCanPan).toBe(true)
      const interruptedBounds = await interruptedViewport.boundingBox()
      if (!interruptedBounds) throw new Error('diagram canvas has no browser bounds')
      await interruptedViewport.evaluate(element => {
        element.setPointerCapture = () => undefined
        element.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            button: 0,
            pointerId: 41,
            clientX: 250,
            clientY: 150,
          })
        )
      })
      expect(
        await interruptedViewport.evaluate(element => element.classList.contains('is-dragging'))
      ).toBe(true)
      await page
        .getByRole('button', { name: 'Close diagram preview' })
        .evaluate(element => (element as HTMLButtonElement).click())
      await expect.poll(() => viewer.count()).toBe(0)
      await openers.first().evaluate(element => (element as HTMLButtonElement).click())
      await viewer.waitFor()
      expect(
        await page
          .locator('.da-gfs-mermaid-viewer__viewport')
          .evaluate(element => element.classList.contains('is-dragging'))
      ).toBe(false)
      const reopenedAfterInterrupt = page.getByRole('region', { name: /Diagram canvas/ })
      await reopenedAfterInterrupt.evaluate(element =>
        element.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            pointerId: 41,
            clientX: 5,
            clientY: 5,
          })
        )
      )
      expect(
        await reopenedAfterInterrupt.evaluate(element => element.classList.contains('is-dragging'))
      ).toBe(false)

      await page.getByRole('button', { name: 'Fit' }).click()
      await zoomSlider.focus()
      const focusedSliderBeforeResize = await page.evaluate(() =>
        document.activeElement?.getAttribute('aria-label')
      )
      await page.locator('.da-gfs-mermaid-viewer__viewport img').dispatchEvent('load')
      expect(await scroller.evaluate(element => element.scrollTop)).toBe(articleScrollBeforeViewer)
      await page.setViewportSize({ width: 1100, height: 760 })
      await page.waitForTimeout(50)
      expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe(
        focusedSliderBeforeResize
      )
      await page.setViewportSize({ width: 1280, height: 900 })
      await page.waitForTimeout(50)

      const firstOpener = openers.first()
      await closeButton.focus()
      expect(await closeButton.evaluate(element => document.activeElement === element)).toBe(true)
      await closeButton.click()
      const restoredFocus = await firstOpener.evaluate(element => ({
        focused: document.activeElement === element,
        connected: element.isConnected,
        inert: element.closest('[inert]') !== null,
      }))
      expect(restoredFocus).toEqual({
        focused: true,
        connected: true,
        inert: false,
      })
      expect(await viewer.count()).toBe(0)

      await firstOpener.click()
      await viewer.waitFor()
      const reopenedViewport = page.getByRole('region', { name: /Diagram canvas/ })
      await page.getByRole('button', { name: '100%' }).click()
      const reopenedZoomIn = page.getByRole('button', { name: 'Zoom in' })
      for (let index = 0; index < 6 && !(await reopenedZoomIn.isDisabled()); index += 1)
        await reopenedZoomIn.click()
      const reopenedCanPan = await reopenedViewport.evaluate(element => {
        const node = element as HTMLElement
        return node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight
      })
      expect(reopenedCanPan).toBe(true)
      const reopenedBounds = await reopenedViewport.boundingBox()
      if (!reopenedBounds) throw new Error('reopened diagram canvas has no browser bounds')
      await reopenedViewport.evaluate(element => {
        element.setPointerCapture = () => undefined
        element.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            button: 0,
            pointerId: 42,
            clientX: 30,
            clientY: 30,
          })
        )
      })
      expect(
        await reopenedViewport.evaluate(element => element.classList.contains('is-dragging'))
      ).toBe(true)
      const beforeForeignPointer = await reopenedViewport.evaluate(element => ({
        left: element.scrollLeft,
        top: element.scrollTop,
      }))
      await reopenedViewport.evaluate(element => {
        element.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            pointerId: 43,
            clientX: 5,
            clientY: 5,
          })
        )
        element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 43 }))
      })
      expect(
        await reopenedViewport.evaluate(element => ({
          left: element.scrollLeft,
          top: element.scrollTop,
          dragging: element.classList.contains('is-dragging'),
        }))
      ).toEqual({ ...beforeForeignPointer, dragging: true })
      await reopenedViewport.evaluate(element =>
        element.dispatchEvent(
          new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 42 })
        )
      )
      expect(
        await reopenedViewport.evaluate(element => element.classList.contains('is-dragging'))
      ).toBe(false)
      await reopenedViewport.evaluate(element => {
        delete (
          element as unknown as {
            setPointerCapture?: typeof HTMLElement.prototype.setPointerCapture
          }
        ).setPointerCapture
      })
      await page.evaluate(() => {
        const original = HTMLElement.prototype.setPointerCapture
        Object.defineProperty(window, '__originalSetPointerCapture', { value: original })
        HTMLElement.prototype.setPointerCapture = () => {
          throw new DOMException('Capture failed', 'NotFoundError')
        }
      })
      const failedCaptureBounds = await reopenedViewport.boundingBox()
      if (!failedCaptureBounds) throw new Error('diagram canvas has no browser bounds')
      await reopenedViewport.evaluate(element =>
        element.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            button: 0,
            pointerId: 44,
            clientX: 30,
            clientY: 30,
          })
        )
      )
      expect(
        await reopenedViewport.evaluate(element => element.classList.contains('is-dragging'))
      ).toBe(false)
      await page.mouse.up()
      await page.evaluate(() => {
        HTMLElement.prototype.setPointerCapture = (
          window as unknown as {
            __originalSetPointerCapture: typeof HTMLElement.prototype.setPointerCapture
          }
        ).__originalSetPointerCapture
      })
      await page.getByRole('button', { name: 'Close diagram preview' }).click()
      await expect.poll(() => viewer.count()).toBe(0)

      await firstOpener.click()
      await viewer.waitFor()
      const replacement = [
        '# Replacement',
        '',
        '\`\`\`mermaid',
        'flowchart TD',
        '  New --> Document',
        '\`\`\`',
      ].join('\n')
      const replacementPreview = await downloadResult(
        resolvedFile('diagram', 'diagram.md', { version: 2 }),
        new TextEncoder().encode(replacement).buffer
      )
      const replacementPayload = {
        resource: replacementPreview.resource as Awaited<
          ReturnType<typeof window.clerum.gfs.downloadPreview>
        >['resource'],
        bytes: Array.from(new Uint8Array(replacementPreview.bytes)),
      }
      await page.evaluate(preview => {
        // The real producer's pathCache is optional; the renderer declaration
        // currently marks it required, while this consumer only reads bytes.
        window.__replaceGfsMarkdownPreview?.(preview)
      }, replacementPayload)
      await expect.poll(() => article.getByRole('img', { name: 'Mermaid diagram' }).count()).toBe(1)
      await expect.poll(() => viewer.count()).toBe(0)
      expect(await article.locator('pre > code.language-mermaid').count()).toBe(0)

      const nativeLimitSource = 'x'.repeat(50_001)
      const nativeLimitMessage = await page.evaluate(async source => {
        const uri = await window.__gfsMermaidRenderToDataUri?.(source)
        if (!uri?.startsWith('data:image/svg+xml;charset=utf-8,')) return null
        const markup = decodeURIComponent(uri.slice('data:image/svg+xml;charset=utf-8,'.length))
        return new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement.textContent
      }, nativeLimitSource)
      expect(nativeLimitMessage?.replace(/\s+/g, '').toLowerCase()).toContain(
        'maximumtextsizeindiagramexceeded'
      )
    } finally {
      await browser?.close()
      await vite.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  }, 120_000)
})
