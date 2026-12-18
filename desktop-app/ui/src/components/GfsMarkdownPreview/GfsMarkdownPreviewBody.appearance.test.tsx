// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as fc from 'fast-check'
import { renderMermaidToDataUri, resetGfsMermaidForTests } from '@lib/gfsMermaid'
import { downloadResult, resolvedFile } from '@/gfs/__fixtures__/gfsProducerFixtures'
import { GfsMarkdownPreviewBody } from './Body'

type Appearance = 'light' | 'dark'
type Scheduler = fc.Scheduler
const scheduleForScenario = () => fc.sample(fc.scheduler(), { seed: 140, numRuns: 1 })[0]!
const diagram = (label: string) => 'flowchart LR\n A[' + label + '] -->|edge| B[End]'
const broken = 'flowchart LR\n A[Broken'
const fence = (source: string) => '\x60\x60\x60mermaid\n' + source + '\n\x60\x60\x60'
const docs = [
  { fences: [diagram('Alpha'), diagram('Beta')], labels: ['Alpha', 'Beta'] },
  { fences: [diagram('Twin'), diagram('Twin')], labels: ['Twin', 'Twin'] },
  { fences: [broken, diagram('Recovery')], labels: [null, 'Recovery'] },
]
const svgFrom = (image: Element) =>
  new DOMParser().parseFromString(
    decodeURIComponent((image.getAttribute('src') ?? '').split(',').slice(1).join(',')),
    'image/svg+xml'
  )
const namespace = 'http://www.w3.org/2000/svg'
function nodeLightness(svg: Document) {
  const styles = Array.from(svg.querySelectorAll('style'), style => style.textContent).join('\n')
  const declaration = styles.match(/\.node rect[^{]*\{[^}]*?\bfill\s*:\s*([^;}]+)/)?.[1]?.trim()
  expect(declaration, 'default flowchart node fill').toBeDefined()
  const hex = declaration?.match(/^#([\da-f]{3}|[\da-f]{6})$/i)?.[1]
  const rgb = declaration?.match(/^rgba?\(\s*(\d+)[, ]+\s*(\d+)[, ]+\s*(\d+)/i)
  const channels = hex
    ? (hex.length === 3 ? [...hex].map(c => c + c) : hex.match(/../g)!).map(c => parseInt(c, 16))
    : rgb?.slice(1).map(Number)
  expect(channels, 'parseable default flowchart fill').toHaveLength(3)
  return channels!.reduce((sum, value, i) => {
    const v = value / 255
    return (
      sum +
      ([0.2126, 0.7152, 0.0722][i] ?? 0) * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    )
  }, 0)
}
function expectImage(image: Element, label: string, appearance: Appearance) {
  const svg = svgFrom(image)
  expect(svg.documentElement.namespaceURI).toBe(namespace)
  expect(svg.documentElement.textContent).toContain(label)
  const measured = nodeLightness(svg)
  if (appearance === 'light') expect(measured, 'light default node fill').toBeGreaterThan(0.5)
  else expect(measured, 'dark default node fill').toBeLessThan(0.5)
}
let real: (typeof import('mermaid'))['default']
beforeAll(async () => {
  Object.assign(globalThis, { CSSStyleSheet: window.CSSStyleSheet })
  Object.defineProperty(SVGElement.prototype, 'getBBox', {
    configurable: true,
    value: () => ({ x: 0, y: 0, width: 100, height: 30 }),
  })
  Object.defineProperty(SVGElement.prototype, 'getComputedTextLength', {
    configurable: true,
    value: () => 100,
  })
  real = (await import('mermaid')).default
})
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
})
afterEach(() => {
  cleanup()
  resetGfsMermaidForTests()
  document.documentElement.removeAttribute('data-theme')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function environment(
  scheduler: Scheduler,
  start: Appearance = 'light',
  initialDoc = 0,
  failFirstImport = false
) {
  let documentIndex = initialDoc
  let resource = 0
  let appearance = start
  let mounted = true
  const downloads = vi.fn(async () =>
    downloadResult(
      resolvedFile('diagram-' + resource, 'diagram.md'),
      new TextEncoder().encode(docs[documentIndex]!.fences.map(fence).join('\n\n')).buffer
    )
  )
  vi.stubGlobal('clerum', { gfs: { downloadPreview: downloads } })
  const initialize = vi.fn(real.initialize.bind(real))
  const renderDiagram = vi.fn(async (...args: Parameters<typeof real.render>) => {
    // Observe the real rejection immediately, then control its delivery.
    const completion = real.render(...args).then(
      result => ({ result }),
      (error: unknown) => ({ error })
    )
    await scheduler.schedule(
      completion.then(() => undefined),
      'real Mermaid settlement'
    )
    const outcome = await completion
    if ('error' in outcome) throw outcome.error
    return outcome.result
  })
  const importDiagram = vi.fn(async () => {
    await scheduler.schedule(Promise.resolve(), 'lazy Mermaid import')
    if (failFirstImport && importDiagram.mock.calls.length === 1)
      throw new Error('Fixture import rejection')
    return { default: { ...real, initialize, render: renderDiagram } }
  })
  resetGfsMermaidForTests(importDiagram)
  function page() {
    document.documentElement.dataset.theme = appearance
    const props = {
      appearance,
      byteLength: 500,
      fileName: 'diagram.md',
      gfsUri: 'gfs://main/diagram-' + resource,
    }
    return mounted ? (
      <section className="da-gfs-preview-page">
        <div className="da-gfs-preview-content">
          <GfsMarkdownPreviewBody key={resource} {...props} />
        </div>
      </section>
    ) : null
  }
  const view = render(page())
  const paint = () => view.rerender(page())
  const root = () => view.container
  const images = () => [...root().querySelectorAll('.da-gfs-markdown-mermaid__open img')]
  const viewer = () => screen.queryByRole('region', { name: 'Mermaid diagram' })
  const shown = () => viewer()?.querySelector('img') ?? null

  async function deliver() {
    if (scheduler.count())
      await act(async () => {
        await scheduler.waitOne()
      })
  }
  async function settle() {
    // Flush React after every delivery. Admission and render can enqueue new
    // jobs from a committed effect or from settlement of a previous native job.
    for (let round = 0; round < 32; round++) {
      await act(async () => {})
      if (!scheduler.count()) return
      await deliver()
    }
    throw new Error('Mermaid work did not quiesce')
  }
  return {
    downloads,
    initialize,
    renderDiagram,
    importDiagram,
    root,
    images,
    viewer,
    shown,
    settle,
    deliver,
    firstWork: () => waitFor(() => expect(scheduler.count()).toBeGreaterThan(0)),
    change(next: Appearance) {
      appearance = next
      paint()
    },
    replace(next: number) {
      documentIndex = next
      resource++
      paint()
    },
    mount(value: boolean) {
      mounted = value
      paint()
    },
    open(index: number) {
      const opener = root().querySelectorAll<HTMLButtonElement>(
        '.da-gfs-markdown-mermaid__open:enabled'
      )[index]
      if (!opener || viewer()) return false
      fireEvent.click(opener)
      return true
    },
    close() {
      const region = viewer()
      if (region)
        fireEvent.click(within(region).getByRole('button', { name: 'Close diagram preview' }))
    },
  }
}
type Real = ReturnType<typeof environment>
type Model = { appearance: Appearance; doc: number; selected: number | null; mounted: boolean }

function assertProjection(model: Model, realView: Real) {
  if (!model.mounted) {
    expect(realView.root().childElementCount).toBe(0)
    expect(realView.viewer()).toBeNull()
    return
  }
  const labels = docs[model.doc]!.labels
  const validLabels = labels.filter(label => label !== null)
  const images = realView.images()
  expect(images).toHaveLength(validLabels.length)
  validLabels.forEach((label, i) => expectImage(images[i]!, label, model.appearance))
  expect(realView.root().textContent?.includes('Diagram could not be rendered.')).toBe(
    labels.includes(null)
  )
  if (model.selected === null) expect(realView.viewer()).toBeNull()
  else {
    expect(realView.viewer()).not.toBeNull()
    expect(realView.shown()?.getAttribute('src')).toBe(images[model.selected]?.getAttribute('src'))
  }
}

type Event =
  | { kind: 'appearance'; value: Appearance }
  | { kind: 'replace'; value: number }
  | { kind: 'open'; value: number }
  | { kind: 'close' | 'deliver' | 'settle' | 'unmount' | 'mount' }
function command(event: Event, ran: Set<Event['kind']>): fc.AsyncCommand<Model, Real> {
  return {
    check: m =>
      event.kind === 'mount'
        ? !m.mounted
        : event.kind === 'deliver' || event.kind === 'settle' || m.mounted,
    async run(m, r) {
      ran.add(event.kind)
      switch (event.kind) {
        case 'appearance':
          m.appearance = event.value
          r.change(event.value)
          break
        case 'replace':
          m.doc = event.value
          m.selected = null
          r.replace(event.value)
          break
        case 'open':
          await r.settle()
          if (r.open(event.value)) m.selected = event.value
          break
        case 'close':
          m.selected = null
          r.close()
          break
        case 'deliver':
          await r.deliver()
          break
        case 'settle':
          await r.settle()
          break
        case 'unmount':
          m.selected = null
          m.mounted = false
          r.mount(false)
          break
        case 'mount':
          m.mounted = true
          r.mount(true)
          break
      }
    },
    toString: () => JSON.stringify(event),
  }
}
async function scheduledProperty(includeDark: boolean) {
  const events: Event[] = [
    { kind: 'appearance', value: 'light' },
    { kind: 'replace', value: 0 },
    { kind: 'replace', value: 1 },
    { kind: 'replace', value: 2 },
    { kind: 'open', value: 0 },
    { kind: 'open', value: 1 },
    { kind: 'close' },
    { kind: 'deliver' },
    { kind: 'settle' },
    { kind: 'unmount' },
    { kind: 'mount' },
  ]
  if (includeDark) events.push({ kind: 'appearance', value: 'dark' })
  const ran = new Set<Event['kind']>()
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.commands(
        events.map(event => fc.constant(command(event, ran))),
        { maxCommands: 15, size: 'large' }
      ),
      async (scheduler, commands) => {
        const model: Model = { appearance: 'light', doc: 0, selected: null, mounted: true }
        const realView = environment(scheduler)
        try {
          await realView.firstWork()
          await fc.asyncModelRun(() => ({ model, real: realView }), commands)
          await realView.settle()
          assertProjection(model, realView)
        } finally {
          realView.mount(false)
          await realView.settle()
          cleanup()
          resetGfsMermaidForTests()
        }
      }
    ),
    { seed: 20261217, numRuns: includeDark ? 50 : 24 }
  )
  expect(ran).toEqual(new Set(events.map(event => event.kind)))
}
it('matches the independent document and selection model with real scheduled settlements', async () => {
  await scheduledProperty(false)
}, 90_000)
it('matches the same model with rapid effective appearance events included', async () => {
  await scheduledProperty(true)
}, 90_000)

it('T1 calibrates the light/dark appearance predicate with independently rendered controls', async () => {
  for (const appearance of ['light', 'dark'] as const) {
    real.initialize({
      theme: appearance === 'light' ? 'neutral' : 'dark',
      htmlLabels: false,
      securityLevel: 'strict',
    })
    const { svg } = await real.render('appearance-control-' + appearance, diagram('Control'))
    const img = document.createElement('img')
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
    expectImage(img, 'Control', appearance)
  }
})
it('T1 renders the initial dark input without waiting for another appearance event', async () => {
  const r = environment(scheduleForScenario(), 'dark')
  await r.firstWork()
  await r.settle()
  assertProjection({ appearance: 'dark', doc: 0, selected: null, mounted: true }, r)
})
it('T2 drops the old ready image across separately committed light→dark→light', async () => {
  const r = environment(scheduleForScenario())
  await r.firstWork()
  await r.settle()
  const old = r.images()[0]!.getAttribute('src')
  r.change('dark')
  const darkPending = r.images().map(img => img.getAttribute('src'))
  r.change('light')
  const lightPending = r.images().map(img => img.getAttribute('src'))
  await r.settle()
  expect(darkPending).not.toContain(old)
  expect(lightPending).not.toContain(old)
  assertProjection({ appearance: 'light', doc: 0, selected: null, mounted: true }, r)
})
it('S1 refreshes the second of two identical fences in the same open region', async () => {
  const r = environment(scheduleForScenario(), 'light', 1)
  await r.firstWork()
  await r.settle()
  expect(r.images()[0]!.getAttribute('src')).not.toBe(r.images()[1]!.getAttribute('src'))
  expect(r.open(1)).toBe(true)
  const region = r.viewer()
  const before = r.shown()?.getAttribute('src')
  expect(before).toBe(r.images()[1]!.getAttribute('src'))
  r.change('dark')
  await r.settle()
  expect(r.viewer()).toBe(region)
  expect(r.shown()?.getAttribute('src')).toBe(r.images()[1]!.getAttribute('src'))
  expect(r.shown()?.getAttribute('src')).not.toBe(before)
  assertProjection({ appearance: 'dark', doc: 1, selected: 1, mounted: true }, r)
})
it('S2 keeps close and same-resource reopen independent of late results', async () => {
  const r = environment(scheduleForScenario())
  await r.firstWork()
  await r.settle()
  expect(r.open(0)).toBe(true)
  r.change('dark')
  r.close()
  await r.settle()
  expect(r.viewer()).toBeNull()
  expect(r.open(1)).toBe(true)
  expect(r.shown()?.getAttribute('src')).toBe(r.images()[1]!.getAttribute('src'))
})
it('D1 drops a selected document on replacement while work is pending and never revives it', async () => {
  const r = environment(scheduleForScenario())
  await r.firstWork()
  await r.settle()
  expect(r.open(1)).toBe(true)
  r.change('dark')
  r.replace(1)
  r.replace(0)
  await r.settle()
  expect(r.viewer()).toBeNull()
  expect(r.images()).toHaveLength(2)
  r.mount(false)
  await r.settle()
  expect(r.root().childElementCount).toBe(0)
})
it('R3 shows a genuine parse failure while a second fence still completes', async () => {
  const r = environment(scheduleForScenario(), 'light', 2)
  await r.firstWork()
  await r.settle()
  assertProjection({ appearance: 'light', doc: 2, selected: null, mounted: true }, r)
  expect(r.importDiagram).toHaveBeenCalledTimes(1)
  expect(r.renderDiagram).toHaveBeenCalledTimes(2)
})

it('R1 delivers pending import after changing appearance and removing its first owners', async () => {
  const r = environment(scheduleForScenario())
  await r.firstWork()
  expect(r.renderDiagram).not.toHaveBeenCalled()
  r.change('dark')
  r.replace(1)
  await r.settle()
  expect(r.importDiagram).toHaveBeenCalledTimes(1)
  expect(r.renderDiagram).toHaveBeenCalledTimes(2)
  assertProjection({ appearance: 'dark', doc: 1, selected: null, mounted: true }, r)
})

it('R3 shares a failed lazy import and retries on a later eligible mount', async () => {
  const r = environment(scheduleForScenario(), 'light', 0, true)
  await r.firstWork()
  await r.settle()
  expect(r.importDiagram).toHaveBeenCalledTimes(1)
  expect(r.renderDiagram).not.toHaveBeenCalled()
  expect(screen.getAllByText('Diagram could not be rendered.')).toHaveLength(2)
  r.replace(1)
  await r.settle()
  expect(r.importDiagram).toHaveBeenCalledTimes(2)
  assertProjection({ appearance: 'light', doc: 1, selected: null, mounted: true }, r)
})
it('D1 ignores a delivered native rejection from a replaced document', async () => {
  const r = environment(scheduleForScenario(), 'light', 2)
  await r.firstWork()
  await r.deliver()
  expect(r.renderDiagram).toHaveBeenCalled()
  r.replace(1)
  await r.settle()
  assertProjection({ appearance: 'light', doc: 1, selected: null, mounted: true }, r)
})

it('R1 skips queued work for a retired appearance while an admitted render finishes', async () => {
  const r = environment(scheduleForScenario())
  await r.firstWork()
  await r.deliver()
  expect(r.renderDiagram).toHaveBeenCalledTimes(1)
  r.change('dark')
  await r.settle()
  expect(r.renderDiagram.mock.calls.map(([, source]) => source.trim())).toEqual([
    diagram('Alpha'),
    diagram('Alpha'),
    diagram('Beta'),
  ])
  expect(r.initialize.mock.calls.map(([config]) => config?.theme)).toEqual([
    'neutral',
    'dark',
    'dark',
  ])
  assertProjection({ appearance: 'dark', doc: 0, selected: null, mounted: true }, r)
})

it.each(['light', 'dark'] as const)(
  'R2 protects the real Mermaid palette until a %s render completes',
  async firstAppearance => {
    let enter!: () => void
    let release!: () => void
    const firstNative = new Promise<void>(resolve => {
      enter = resolve
    })
    const allowFirst = new Promise<void>(resolve => {
      release = resolve
    })
    resetGfsMermaidForTests(async () => ({
      default: {
        ...real,
        render: async (...args: Parameters<typeof real.render>) => {
          if (args[1] === diagram('First')) {
            enter()
            await allowFirst
          }
          return real.render(...args)
        },
      },
    }))
    const first = renderMermaidToDataUri(diagram('First'), undefined, firstAppearance)
    await firstNative
    const nextAppearance = firstAppearance === 'dark' ? 'light' : 'dark'
    const competing = renderMermaidToDataUri(diagram('Next'), undefined, nextAppearance)
    await act(async () => {})
    release()
    const [firstSrc, nextSrc] = await Promise.all([first, competing])
    for (const [uri, label, appearance] of [
      [firstSrc, 'First', firstAppearance],
      [nextSrc, 'Next', nextAppearance],
    ] as const) {
      expect(uri).not.toBeNull()
      const image = document.createElement('img')
      image.src = uri!
      expectImage(image, label, appearance)
    }
  }
)

it('R3 continues with the next palette after a failed initialize', async () => {
  const initialize = vi.fn(real.initialize.bind(real))
  initialize.mockImplementationOnce(() => {
    throw new Error('fixture initialization failure')
  })
  resetGfsMermaidForTests(async () => ({ default: { ...real, initialize } }))
  const failed = renderMermaidToDataUri(diagram('Failed'), undefined, 'light')
  const next = renderMermaidToDataUri(diagram('Next'), undefined, 'dark')
  await expect(failed).rejects.toMatchObject({ stage: 'load' })
  const image = document.createElement('img')
  image.src = (await next)!
  expectImage(image, 'Next', 'dark')
  expect(initialize).toHaveBeenCalledTimes(2)
})
