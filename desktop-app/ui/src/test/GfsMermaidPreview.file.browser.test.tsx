// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
 * `document.body`, so a diagram can make the page request such a URL. In the
 * app the control is the main-process file-host request guard, proven in real
 * Electron by `npm run test:native:file-host-request-guard`; plain Chromium
 * here has no such guard. T-SEC asserts the defence in depth: a fence that sets
 * `htmlLabels` or `themeCSS` is refused, and the locked configuration ignores
 * those settings even when called directly. R15 documents the settings-free
 * payloads that only the guard can stop.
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
// U+00A0 written as an escape so it is visible here. Mermaid serializes it in
// its SVG as the HTML entity `&nbsp;`, which is not valid XML (spec 140 R14).
const NBSP = '\u00a0'
const JOURNEY_FENCE = [
  'journey',
  `  title My${NBSP}working day`,
  `  section Go${NBSP}to work`,
  `    Make${NBSP}tea: 5: Me`,
].join('\n')
const SEQUENCE_NBSP_FENCE = ['sequenceDiagram', `  Alice->>Bob: hello${NBSP}there`].join('\n')

// Settings-free statements that make Mermaid itself request a URL during its
// live render (spec 140 r3, R15). They are valid diagrams, so the directive
// gate must not block them; stopping their `file://<host>` requests is the
// main-process guard's job (test/native/file-host-request-guard.fixture.ts).
const R15_IMAGE_SHAPE_FENCE = [
  'flowchart LR',
  `  A@{ img: "file://${PROBE_HOST}/share/x.png" }`,
].join('\n')
const R15_STATE_CLASSDEF_FENCE = [
  'stateDiagram-v2',
  `  classDef bad background-image:url(//${PROBE_HOST}/a.png)`,
  '  [*] --> A',
  '  class A bad',
].join('\n')
const R15_BLOCK_CLASSDEF_FENCE = [
  'block-beta',
  '  a b',
  `  classDef c mask-image:url(file://${PROBE_HOST}/b.png)`,
  '  class b c',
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
  const localHtml = path.join(outDir, 'gfs-mermaid-preview.html')
  const shareRoot = process.env.GFS_RUNTIME_SHARE_DIR
  const shareUncRoot = process.env.GFS_RUNTIME_SHARE_UNC
  const htmlPath =
    shareRoot && shareUncRoot
      ? path.win32.join(shareUncRoot, path.relative(shareRoot, localHtml))
      : localHtml
  const url = pathToFileURL(htmlPath).href
  await page.goto(url, { waitUntil: 'load' })
  return { page, requests, pageErrors, allowedHost: new URL(url).host }
}

// A `file:` URL that names a host other than the local one (UNC on Windows).
const fileHostRequests = (requests: string[], allowedHost = '') =>
  requests.filter(
    url =>
      url.startsWith('file:') &&
      new URL(url).host !== '' &&
      new URL(url).host.toLowerCase() !== allowedHost.toLowerCase()
  )

function expectApplicationRuntimeLoaded(requests: string[], allowedHost: string) {
  expect(
    requests.some(url => {
      if (!url.startsWith('file:')) return false
      const parsed = new URL(url)
      return (
        parsed.host.toLowerCase() === allowedHost.toLowerCase() && /\.js$/i.test(parsed.pathname)
      )
    })
  ).toBe(true)
}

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
  const shareRoot = process.env.GFS_RUNTIME_SHARE_DIR
  if (shareRoot) mkdirSync(shareRoot, { recursive: true })
  outDir = mkdtempSync(path.join(shareRoot ?? tmpdir(), 'gfs-mermaid-file-'))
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
  it('shows Mermaid 12.3.0 native size-limit output as a diagram image', async () => {
    const commentPrefix = 'flowchart TD\nA-->B\n%%'
    const withinLimit = commentPrefix + 'x'.repeat(50_000 - commentPrefix.length - 1)
    const labelPrefix = 'flowchart TD\nA["'
    const labelSuffix = '"]'
    const overLimit =
      labelPrefix + 'x'.repeat(50_000 - labelPrefix.length - labelSuffix.length) + labelSuffix
    expect(withinLimit.length + 1).toBe(50_000)
    expect(overLimit.length + 1).toBe(50_001)
    const markdown = ['```mermaid', withinLimit, '```', '', '```mermaid', overLimit, '```'].join(
      '\n'
    )
    const { page, pageErrors } = await openPreview(markdown)
    try {
      const article = page.getByRole('article', { name: 'Markdown preview of diagram.md' })
      const images = article.getByRole('img', { name: 'Mermaid diagram' })
      await expect.poll(() => images.count(), { timeout: 30_000 }).toBe(2)
      const rendered = await images.evaluateAll(elements =>
        (elements as HTMLImageElement[]).map(image => {
          const markup = decodeURIComponent(
            image.src.slice('data:image/svg+xml;charset=utf-8,'.length)
          )
          const svg = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement
          return {
            markup,
            labels: Array.from(svg.querySelectorAll('text')).map(node => node.textContent),
          }
        })
      )
      const nativeLimitGraphics = rendered.filter(diagram =>
        diagram.labels.some(
          label => label?.replace(/\s/g, '') === 'Maximumtextsizeindiagramexceeded'
        )
      )
      expect(nativeLimitGraphics).toHaveLength(1)
      expect(
        rendered.some(diagram => diagram.labels.some(label => /\bA\b|\bB\b/.test(label ?? '')))
      ).toBe(true)
      expect(await article.locator('pre > code.language-mermaid').count()).toBe(0)
      expect(pageErrors).toEqual([])
    } finally {
      await page.close()
    }
  }, 60_000)

  it('T-SEC: directive and front-matter fences cannot request a file: host or add HTML labels', async () => {
    const markdown = ['# Probe', '', fence(DIRECTIVE_FENCE), fence(FRONT_MATTER_FENCE)].join('\n')
    const { page, requests, pageErrors, allowedHost } = await openPreview(markdown)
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

      expectApplicationRuntimeLoaded(requests, allowedHost)
      expect(fileHostRequests(requests, allowedHost)).toEqual([])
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
    const { page, requests, allowedHost } = await openPreview('# Direct\n')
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

      expectApplicationRuntimeLoaded(requests, allowedHost)
      expect(fileHostRequests(requests, allowedHost)).toEqual([])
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

  it('renders journey and sequence diagrams whose text contains U+00A0 (serialized as &nbsp;)', async () => {
    const { page, pageErrors } = await openPreview(
      ['# NBSP', '', fence(JOURNEY_FENCE), fence(SEQUENCE_NBSP_FENCE)].join('\n')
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
        .toBe(2)
      const state = await articleState(page)
      expect(state.notes).toEqual([])
      expect(state.images).toBe(2)
      const shown = await images.evaluateAll(elements =>
        Promise.all(
          (elements as HTMLImageElement[]).map(async image => {
            await image.decode()
            const markup = decodeURIComponent(image.src.slice(image.src.indexOf(',') + 1))
            return {
              width: image.naturalWidth,
              height: image.naturalHeight,
              hasNbsp: markup.includes('\u00a0'),
            }
          })
        )
      )
      for (const image of shown) {
        expect(image.width).toBeGreaterThan(0)
        expect(image.height).toBeGreaterThan(0)
        // The U+00A0 survived into the image: the &nbsp; path was exercised.
        expect(image.hasNbsp).toBe(true)
      }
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

  it('R15: settings-free fences that reference file: hosts are valid diagrams the gate does not block', async () => {
    // Renderer-only (plain Chromium): nothing here can stop Mermaid's own
    // request to the host, so this test deliberately asserts no request
    // outcome. The gate for R15 is the main-process guard, proven in real
    // Electron by `npm run test:native:file-host-request-guard`.
    const markdown = [
      '# R15',
      '',
      fence(R15_IMAGE_SHAPE_FENCE),
      fence(R15_STATE_CLASSDEF_FENCE),
      fence(R15_BLOCK_CLASSDEF_FENCE),
    ].join('\n')
    const { page } = await openPreview(markdown)
    try {
      await page.getByRole('article', { name: 'Markdown preview of diagram.md' }).waitFor()
      await expect
        .poll(
          async () => {
            const state = await articleState(page)
            return state.images + state.notes.length
          },
          { timeout: 30_000 }
        )
        .toBe(3)
      const perFence = await page
        .getByRole('article', { name: 'Markdown preview of diagram.md' })
        .evaluate(article =>
          Array.from(article.children)
            .filter(el => el.matches('pre, .da-gfs-markdown-mermaid'))
            .map(el =>
              el.matches('.da-gfs-markdown-mermaid')
                ? 'image'
                : el.nextElementSibling?.matches('.da-gfs-markdown-mermaid__note')
                  ? el.nextElementSibling.textContent
                  : 'code'
            )
        )
      // None is mistaken for a fence with its own settings.
      expect(perFence).not.toContain('Diagram uses settings the preview does not support.')
      // The state and block diagrams render; the image-shape flowchart fails in
      // Mermaid itself (after its image request) and falls back.
      expect(perFence).toEqual(['Diagram could not be rendered.', 'image', 'image'])
    } finally {
      await page.close()
    }
  }, 120_000)
})
