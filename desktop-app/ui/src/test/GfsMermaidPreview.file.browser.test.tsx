// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { type Browser, type Page, chromium } from 'playwright'
import { build } from 'vite'

/*
 * Spec 140 r2 browser tests under `file://`, the way production loads the
 * renderer (`BrowserWindow.loadFile`, Vite `base: './'`). The fixture page is a
 * production `vite build` of `ui/gfs-mermaid-preview.html` with the renderer
 * CSP meta from `ui/index.html` injected, so the lazily imported Mermaid chunk
 * loads exactly as it does in the packaged app.
 *
 * Under `file://`, CSP `'self'` admits `file://<any-host>/…`, which on Windows
 * is a UNC/SMB fetch. Mermaid renders into a temporary node in
 * `document.body`, so a diagram that could set `htmlLabels` or `themeCSS`
 * could make the page request such a URL. T-SEC asserts that it cannot.
 */

const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PROBE_HOST = 'unc-probe-host.invalid'

const DIRECTIVE_FENCE = [
  `%%{init: {"htmlLabels": true, "themeCSS": "span{background-image:url(file://${PROBE_HOST}/s/x.png)}"}}%%`,
  'flowchart LR',
  '  A["probe"] --> B',
].join('\n')
const FRONT_MATTER_FENCE = [
  '---',
  'config:',
  '  htmlLabels: true',
  `  themeCSS: "span{background-image:url(file://${PROBE_HOST}/fm/x.png)}"`,
  '---',
  'flowchart LR',
  '  A["probe"] --> B',
].join('\n')
const JOURNEY_FENCE = [
  'journey',
  '  title My working day',
  '  section Go to work',
  '    Make tea: 5: Me',
].join('\n')

const fence = (source: string) => ['```mermaid', source, '```', ''].join('\n')

let outDir: string
let browser: Browser

async function openPreview(markdown: string) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(30_000)
  const requests: string[] = []
  const pageErrors: string[] = []
  page.on('request', request => requests.push(request.url()))
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.addInitScript(text => {
    const violations: string[] = []
    Object.defineProperty(window, '__cspViolations', { value: violations })
    document.addEventListener('securitypolicyviolation', event => {
      violations.push(`${event.violatedDirective} ${event.blockedURI}`)
    })
    const bytes = new TextEncoder().encode(text).buffer
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: { gfs: { downloadPreview: async () => ({ bytes }) } },
    })
  }, markdown)
  const url = pathToFileURL(path.join(outDir, 'gfs-mermaid-preview.html')).href
  await page.goto(url, { waitUntil: 'load' })
  return { page, requests, pageErrors }
}

// A `file:` URL that names a host other than the local one (UNC on Windows).
const fileHostRequests = (requests: string[]) =>
  requests.filter(url => url.startsWith('file:') && new URL(url).host !== '')

async function articleState(page: Page) {
  return page
    .getByRole('article', { name: 'Markdown preview of diagram.md' })
    .evaluate(article => ({
      images: article.querySelectorAll('img[alt="Mermaid diagram"]').length,
      notes: Array.from(article.querySelectorAll('.da-gfs-markdown-mermaid__note')).map(
        note => note.textContent
      ),
      code: Array.from(article.querySelectorAll('pre > code.language-mermaid')).map(
        code => code.textContent
      ),
      unsafe: article.querySelectorAll('svg, script, iframe, foreignObject').length,
    }))
}

beforeAll(async () => {
  outDir = mkdtempSync(path.join(tmpdir(), 'gfs-mermaid-file-'))
  const indexHtml = readFileSync(path.join(uiRoot, 'index.html'), 'utf8')
  const cspMeta = /<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/.exec(indexHtml)?.[0]
  if (!cspMeta) throw new Error('ui/index.html has no Content-Security-Policy meta')
  await build({
    configFile: path.join(uiRoot, 'vite.config.ts'),
    logLevel: 'silent',
    plugins: [
      {
        name: 'inject-production-csp',
        transformIndexHtml: html => html.replace('<head>', `<head>\n    ${cspMeta}`),
      },
    ],
    build: {
      outDir,
      emptyOutDir: true,
      reportCompressedSize: false,
      rollupOptions: { input: path.join(uiRoot, 'gfs-mermaid-preview.html') },
    },
  })
  // Chromium refuses module scripts from file:// without this; Electron's
  // loadFile allows them.
  browser = await chromium.launch({ headless: true, args: ['--allow-file-access-from-files'] })
}, 180_000)

afterAll(async () => {
  await browser?.close()
  if (outDir) rmSync(outDir, { recursive: true, force: true })
})

describe('GFS Markdown preview Mermaid diagrams under file:// (spec 140 r2)', () => {
  it('T-SEC: directive and front-matter fences cannot request a file: host or add HTML labels', async () => {
    const markdown = ['# Probe', '', fence(DIRECTIVE_FENCE), fence(FRONT_MATTER_FENCE)].join('\n')
    const { page, requests, pageErrors } = await openPreview(markdown)
    try {
      const article = page.getByRole('article', { name: 'Markdown preview of diagram.md' })
      await article.waitFor()
      // Let any render that was started finish before judging the requests.
      await expect
        .poll(
          async () => (await articleState(page)).notes.length + (await articleState(page)).images,
          {
            timeout: 30_000,
          }
        )
        .toBe(2)
      await page.waitForTimeout(500)

      expect(fileHostRequests(requests)).toEqual([])
      const state = await articleState(page)
      expect(state.unsafe).toBe(0)
      expect(state.images).toBe(0)
      expect(state.notes).toEqual([
        'Diagram uses settings the preview does not support.',
        'Diagram uses settings the preview does not support.',
      ])
      expect(state.code).toEqual([`${DIRECTIVE_FENCE}\n`, `${FRONT_MATTER_FENCE}\n`])
      expect(await page.evaluate(() => document.querySelectorAll('foreignObject').length)).toBe(0)
      expect(pageErrors).toEqual([])
    } finally {
      await page.close()
    }
  }, 120_000)

  it('T-SEC (gate bypassed): the locked Mermaid configuration ignores directive and front-matter settings', async () => {
    const { page, requests } = await openPreview('# Direct\n')
    try {
      await page.getByRole('article', { name: 'Markdown preview of diagram.md' }).waitFor()
      const rendered = await page.evaluate(
        async sources => {
          const render = window.__gfsMermaidRenderToDataUri!
          const results: string[] = []
          for (const source of sources) {
            const uri = await render(source)
            results.push(decodeURIComponent((uri ?? '').slice(uri!.indexOf(',') + 1)))
          }
          return results
        },
        [DIRECTIVE_FENCE, FRONT_MATTER_FENCE]
      )
      await page.waitForTimeout(500)

      expect(fileHostRequests(requests)).toEqual([])
      for (const markup of rendered) {
        expect(markup.startsWith('<svg')).toBe(true)
        expect(markup).not.toMatch(/foreignObject/i)
        expect(markup).not.toContain(PROBE_HOST)
      }
      expect(await page.evaluate(() => document.querySelectorAll('foreignObject').length)).toBe(0)
    } finally {
      await page.close()
    }
  }, 120_000)

  it('renders a journey diagram whose labels contain U+00A0', async () => {
    const { page, pageErrors } = await openPreview(
      ['# Journey', '', fence(JOURNEY_FENCE)].join('\n')
    )
    try {
      const images = page
        .getByRole('article', { name: 'Markdown preview of diagram.md' })
        .getByRole('img', { name: 'Mermaid diagram' })
      await expect
        .poll(
          async () => {
            const state = await articleState(page)
            return state.images + state.notes.length
          },
          { timeout: 30_000 }
        )
        .toBe(1)
      const state = await articleState(page)
      expect(state.notes).toEqual([])
      expect(state.images).toBe(1)
      const size = await images.first().evaluate(async img => {
        const image = img as HTMLImageElement
        await image.decode()
        return { width: image.naturalWidth, height: image.naturalHeight }
      })
      expect(size.width).toBeGreaterThan(0)
      expect(size.height).toBeGreaterThan(0)
      expect(
        await page.evaluate(
          () => (window as unknown as { __cspViolations: string[] }).__cspViolations
        )
      ).toEqual([])
      expect(pageErrors).toEqual([])
    } finally {
      await page.close()
    }
  }, 120_000)
})
