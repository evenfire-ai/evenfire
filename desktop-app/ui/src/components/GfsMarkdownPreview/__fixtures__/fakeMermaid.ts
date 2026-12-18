import { vi } from 'vitest'
import type { Mermaid, RenderResult } from 'mermaid'

/*
 * Stand-in for the third-party `mermaid` module (spec 140 A6): the only mocked
 * boundary of the Mermaid suites. Tests install it with
 *
 *   vi.mock('mermaid', async () => (await import('./__fixtures__/fakeMermaid')).fakeMermaidModule)
 *
 * and import `fakeMermaid` to steer it. `render` returns an SVG shaped like
 * mermaid@12.3.0 output (root `width="100%"`, `max-width` style, offset
 * `viewBox`) that embeds the source text, so an image produced from stale text
 * is distinguishable.
 *
 * The fake is MORE permissive than Mermaid: real Mermaid serializes renders
 * through its own FIFO queue, while this fake lets renders be in flight
 * concurrently and settle in any order the test (or `fc.scheduler()`) picks.
 * That widens the interleavings the component must survive; it does not model
 * Mermaid's own ordering.
 */

export const FAKE_DIAGRAM_WIDTH = 636
export const FAKE_DIAGRAM_HEIGHT = 185

function escapeXml(text: string): string {
  return text.replace(/[<>&"']/g, ch => `&#${ch.charCodeAt(0)};`)
}

export function fakeMermaidSvg(id: string, source: string): string {
  return (
    `<svg id="${id}" width="100%" xmlns="http://www.w3.org/2000/svg" class="flowchart" ` +
    `style="max-width: ${FAKE_DIAGRAM_WIDTH}px;" viewBox="-8 -8 ${FAKE_DIAGRAM_WIDTH} ${FAKE_DIAGRAM_HEIGHT}" ` +
    `role="graphics-document document" aria-roledescription="flowchart-v2">` +
    `<g><text class="fake-source">${escapeXml(source)}</text></g></svg>`
  )
}

/** Real Mermaid parse errors quote the offending source line. */
export function fakeParseError(source: string): Error {
  return new Error(`Parse error on line 2:\n${source}\n-----^\nExpecting 'SEMI', got 'EOF'`)
}

type Gate = (label: string) => Promise<void>

type PendingRender = { id: string; source: string; release: () => void }

export const fakeMermaid = {
  /** Sources that `render` rejects with a parse error. */
  invalid: new Set<string>(),
  /** `immediate` settles renders on their own; `manual` waits for `releaseRender`. */
  mode: 'immediate' as 'immediate' | 'manual',
  /** When set (scheduler runs), every render waits for this gate first. */
  gate: null as Gate | null,
  pending: [] as PendingRender[],
  initialize: vi.fn<Mermaid['initialize']>(),
  render: vi.fn<Mermaid['render']>(),
  /** Settles the pending render for `source` (the first one if several). */
  releaseRender(source: string): void {
    const index = this.pending.findIndex(entry => entry.source === source)
    if (index < 0) throw new Error(`no pending render for ${JSON.stringify(source)}`)
    const [entry] = this.pending.splice(index, 1)
    entry!.release()
  },
  reset(): void {
    this.invalid = new Set()
    this.mode = 'immediate'
    this.gate = null
    this.pending = []
    this.initialize.mockReset()
    this.render.mockReset()
    this.render.mockImplementation(fakeRender)
  },
}

function fakeRender(id: string, source: string): Promise<RenderResult> {
  const waitTurn = (): Promise<void> => {
    if (fakeMermaid.gate) return fakeMermaid.gate(`render ${JSON.stringify(source)}`)
    if (fakeMermaid.mode === 'immediate') return Promise.resolve()
    return new Promise(release => fakeMermaid.pending.push({ id, source, release }))
  }
  return waitTurn().then(() => {
    if (fakeMermaid.invalid.has(source)) throw fakeParseError(source)
    return { svg: fakeMermaidSvg(id, source), diagramType: 'flowchart-v2' } as RenderResult
  })
}

fakeMermaid.reset()

export const fakeMermaidApi = {
  initialize: (...args: Parameters<Mermaid['initialize']>) => fakeMermaid.initialize(...args),
  render: (...args: Parameters<Mermaid['render']>) => fakeMermaid.render(...args),
} as unknown as Mermaid

export const fakeMermaidModule = { default: fakeMermaidApi }

/**
 * Decodes a diagram `<img>` back into the SVG it shows: the source text the
 * fake embedded, and the root's explicit size.
 */
export function readDiagramImage(img: Element): {
  source: string | null
  width: string | null
  height: string | null
  svgMarkup: string
} {
  const src = img.getAttribute('src') ?? ''
  const prefix = 'data:image/svg+xml;charset=utf-8,'
  if (!src.startsWith(prefix)) throw new Error(`diagram src is not an SVG data URI: ${src}`)
  const svgMarkup = decodeURIComponent(src.slice(prefix.length))
  const root = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml').documentElement
  return {
    source: root.querySelector('text.fake-source')?.textContent ?? null,
    width: root.getAttribute('width'),
    height: root.getAttribute('height'),
    svgMarkup,
  }
}
