// @vitest-environment node
import { expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { createServer, loadConfigFromFile } from 'vite'
import { downloadResult, resolvedFile } from '../gfs/__fixtures__/gfsProducerFixtures'

const uiRoot = fileURLToPath(new URL('../..', import.meta.url))

it('keeps real default diagrams readable in both appearances and preserves explicit node colors', async () => {
  const csp = (await readFile(path.join(uiRoot, 'index.html'), 'utf8')).match(
    /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/
  )?.[1]
  if (!csp) throw new Error('Missing production preview CSP')
  const loaded = await loadConfigFromFile(
    { command: 'serve', mode: 'test' },
    path.join(uiRoot, 'vite.config.ts')
  )
  if (!loaded) throw new Error('Missing renderer Vite config')
  const cacheDir = await mkdtemp(path.resolve(uiRoot, '../.appearance-r13-vite-'))
  const { define, resolve, optimizeDeps } = loaded.config
  let vite: Awaited<ReturnType<typeof createServer>> | undefined
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    vite = await createServer({
      configFile: false,
      root: uiRoot,
      cacheDir,
      define,
      resolve,
      logLevel: 'warn',
      optimizeDeps: {
        ...optimizeDeps,
        entries: ['gfs-mermaid-preview.html'],
        include: [...(optimizeDeps?.include ?? []), 'mermaid'],
      },
      plugins: [
        {
          name: 'production-preview-csp',
          configureServer(server) {
            server.middlewares.use((_request, response, next) => {
              response.setHeader('Content-Security-Policy', csp)
              next()
            })
          },
        },
      ],
      server: { host: '127.0.0.1', port: 0, hmr: false },
    })
    await vite.listen()
    const address = vite.httpServer?.address()
    if (!address || typeof address === 'string') throw new Error('Missing fixture address')
    browser = await chromium.launch()
    const page = await browser.newPage()
    page.setDefaultTimeout(12_000)
    const fence = String.fromCharCode(96).repeat(3)
    const markdown = [
      fence + 'mermaid',
      'flowchart LR',
      'A[First] -->|Edge| B[Second]',
      fence,
      '',
      fence + 'mermaid',
      'sequenceDiagram',
      'Alice->>Bob: Message',
      fence,
      '',
      fence + 'mermaid',
      'flowchart LR',
      'A[Styled] --> B[Plain]',
      'classDef chosen fill:#f6c343,stroke:#6a4520,color:#111',
      'class A chosen',
      'style B fill:#d293a1,stroke:#5f2137,color:#111',
      fence,
    ].join('\n')
    const download = await downloadResult(
      resolvedFile('diagram', 'diagram.md'),
      new TextEncoder().encode(markdown).buffer
    )
    await page.addInitScript(
      ({ resource, bytes }) => {
        const installAppearance = () => {
          document.documentElement.dataset.theme = 'light'
        }
        document.addEventListener('DOMContentLoaded', installAppearance, { once: true })
        Object.defineProperty(window, 'clerum', {
          value: {
            gfs: {
              downloadPreview: async () => ({ resource, bytes: new Uint8Array(bytes).buffer }),
            },
          },
        })
      },
      { resource: download.resource, bytes: [...new Uint8Array(download.bytes)] }
    )
    await page.goto(
      new URL('gfs-mermaid-preview.html', 'http://' + address.address + ':' + address.port).href
    )
    const inline = page.locator('.da-gfs-markdown-mermaid__open img')
    await expect.poll(() => inline.count()).toBe(3)
    await inline.first().evaluate(img => (img as HTMLImageElement).decode())
    await page.getByRole('button', { name: 'Open Mermaid diagram preview' }).first().click()
    const viewer = page.getByRole('region', { name: 'Mermaid diagram' })
    const canvas = viewer.getByRole('region', { name: /^Diagram canvas/ })
    const expanded = canvas.getByRole('img')
    const lightSrc = await expanded.getAttribute('src')
    expect(lightSrc).toBe(await inline.first().getAttribute('src'))
    await viewer.getByRole('button', { name: '100%' }).click()
    await viewer.getByRole('button', { name: 'Zoom in' }).click()
    expect(await viewer.getByRole('slider').getAttribute('aria-valuetext')).toBe('125%')
    await canvas.focus()

    for (const appearance of ['light', 'dark'] as const) {
      if (appearance === 'dark') {
        await page.setViewportSize({ width: 450, height: 360 })
        await viewer.getByRole('slider').press('End')
        await canvas.focus()
        const bounds = await canvas.boundingBox()
        if (!bounds) throw new Error('Missing viewer canvas')
        const x = bounds.x + bounds.width / 2
        const y = bounds.y + bounds.height / 2
        await canvas.evaluate(el =>
          el.addEventListener(
            'pointerdown',
            event => {
              ;(el as HTMLElement).dataset.pointer = String((event as PointerEvent).pointerId)
            },
            { once: true }
          )
        )
        await page.mouse.move(x, y)
        await page.mouse.down()
        const hasCapture = () =>
          canvas.evaluate(el => el.hasPointerCapture(Number((el as HTMLElement).dataset.pointer)))
        expect(await hasCapture()).toBe(true)
        await page.evaluate(() => window.__setGfsMermaidAppearance?.('dark'))
        await expect.poll(() => expanded.getAttribute('src')).not.toBe(lightSrc)
        expect(await expanded.getAttribute('src')).toBe(await inline.first().getAttribute('src'))
        expect(await canvas.evaluate(element => document.activeElement === element)).toBe(true)
        expect(await viewer.getByRole('slider').getAttribute('aria-valuetext')).toBe('400%')
        expect(await hasCapture()).toBe(false)
        const scroll = () => canvas.evaluate(el => el.scrollLeft + el.scrollTop)
        const before = await scroll()
        await page.mouse.move(x - 40, y - 40)
        expect(await scroll()).toBe(before)
        await page.mouse.up()
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x - 40, y - 40)
        expect(await scroll()).toBeGreaterThan(before)
        await page.mouse.up()
      }
      const images = await inline.evaluateAll(elements =>
        elements.map(el => (el as HTMLImageElement).src)
      )
      expect(images).toHaveLength(3)
      const metrics = await page.evaluate(images => {
        const inline = document.querySelector<HTMLElement>('.da-gfs-markdown-mermaid')!
        const canvas = document.querySelector<HTMLElement>('.da-gfs-mermaid-viewer__viewport')!
        function rgb(value: string): number[] {
          const parts = value
            .match(/\d+(?:\.\d+)?/g)
            ?.slice(0, 3)
            .map(Number)
          if (parts?.length !== 3) throw new Error('Expected computed color: ' + value)
          return parts
        }
        function luminance(channels: number[]) {
          return channels.reduce((sum, channel, index) => {
            const x = channel / 255
            const linear = x < 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
            return sum + linear * ([0.2126, 0.7152, 0.0722][index] ?? 0)
          }, 0)
        }
        function contrast(foreground: string, background: string) {
          const a = luminance(rgb(foreground))
          const b = luminance(rgb(background))
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
        }
        const surface = getComputedStyle(inline).backgroundColor
        const expandedSurface = getComputedStyle(canvas).backgroundColor
        const host = document.createElement('div')
        document.body.append(host)
        try {
          const [flow, sequence, authored] = images.map(uri => {
            const doc = new DOMParser().parseFromString(
              decodeURIComponent(uri.slice(uri.indexOf(',') + 1)),
              'image/svg+xml'
            )
            const node = document.importNode(doc.documentElement, true)
            host.append(node)
            return node
          })
          function color(root: Element, selector: string, property: string) {
            const shape = root.querySelector(selector)
            if (!shape) throw new Error('Missing rendered feature: ' + selector)
            return getComputedStyle(shape).getPropertyValue(property)
          }
          const node = color(flow!, '.node rect', 'fill')
          const label = color(flow!, '.edgeLabel rect', 'fill')
          const opacity = Number(color(flow!, '.edgeLabel rect', 'opacity'))
          const labelBackground =
            'rgb(' +
            rgb(label)
              .map((channel, i) => channel * opacity + (rgb(surface)[i] ?? 0) * (1 - opacity))
              .join(',') +
            ')'
          const actor = color(sequence!, 'rect.actor', 'fill')
          return {
            surface: luminance(rgb(surface)),
            expandedSurface: luminance(rgb(expandedSurface)),
            classFill: color(authored!, '.node.chosen rect', 'fill'),
            explicitFill: color(authored!, '.node:not(.chosen) rect', 'fill'),
            text: {
              flow: contrast(color(flow!, '.node text', 'fill'), node),
              edge: contrast(color(flow!, '.edgeLabel text', 'fill'), labelBackground),
              actor: contrast(color(sequence!, 'text.actor tspan', 'fill'), actor),
              message: contrast(color(sequence!, '.messageText', 'fill'), surface),
            },
            geometry: {
              flowBorderStart: contrast(
                color(flow!, 'linearGradient stop:first-child', 'stop-color'),
                node
              ),
              flowBorderEnd: contrast(
                color(flow!, 'linearGradient stop:last-child', 'stop-color'),
                node
              ),
              connector: contrast(color(flow!, '.flowchart-link', 'stroke'), surface),
              arrow: contrast(color(flow!, 'marker path', 'fill'), surface),
              actorBorder: contrast(color(sequence!, 'rect.actor', 'stroke'), actor),
              actorLine: contrast(color(sequence!, '.actor-line', 'stroke'), surface),
              messageLine: contrast(color(sequence!, '.messageLine0', 'stroke'), surface),
              sequenceArrow: contrast(color(sequence!, 'marker path', 'fill'), surface),
            },
          }
        } finally {
          host.remove()
        }
      }, images)
      expect(metrics.expandedSurface).toBe(metrics.surface)
      if (appearance === 'light') expect(metrics.surface).toBeGreaterThan(0.5)
      else expect(metrics.surface).toBeLessThan(0.5)
      expect(metrics.classFill).toBe('rgb(246, 195, 67)')
      expect(metrics.explicitFill).toBe('rgb(210, 147, 161)')
      for (const [feature, ratio] of Object.entries(metrics.text)) {
        expect(ratio, `${appearance} ${feature} text contrast`).toBeGreaterThanOrEqual(4.5)
      }
      for (const [feature, ratio] of Object.entries(metrics.geometry)) {
        expect(ratio, `${appearance} ${feature} contrast`).toBeGreaterThanOrEqual(3)
      }
    }
  } finally {
    await browser?.close()
    await vite?.close()
    await rm(cacheDir, { recursive: true })
  }
})
