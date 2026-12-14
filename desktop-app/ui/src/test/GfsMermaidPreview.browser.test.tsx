// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { type Plugin, createServer, loadConfigFromFile } from 'vite'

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
      await expect.poll(() => images.count(), { timeout: 30_000 }).toBe(2)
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
    } finally {
      await browser?.close()
      await vite.close()
      rmSync(cacheDir, { recursive: true, force: true })
    }
  }, 120_000)
})
