// @vitest-environment jsdom
// Spec 140 A6 scenario tests T-R1…T-R9: one per A3 row, against the real
// MermaidDiagram + gfsMermaid adapter with only the `mermaid` module faked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { resetGfsMermaidForTests } from '@lib/gfsMermaid'
import { MermaidDiagram } from './MermaidDiagram'
import {
  FAKE_DIAGRAM_HEIGHT,
  FAKE_DIAGRAM_WIDTH,
  fakeMermaid,
  fakeMermaidModule,
  readDiagramImage,
} from './__fixtures__/fakeMermaid'

vi.mock('mermaid', async () => (await import('./__fixtures__/fakeMermaid')).fakeMermaidModule)

const A = 'flowchart LR\n  A --> B\n'
const B = 'flowchart TD\n  C --> D\n'
const BROKEN = 'flowchart LR\n  A -->\n'
const NOTE = 'Diagram could not be rendered.'

type ImportOutcome = { resolve: () => void; reject: (error: Error) => void }

// An `import('mermaid')` whose settlement the test decides.
function deferredImporter() {
  const loads: ImportOutcome[] = []
  const importer = vi.fn(
    () =>
      new Promise<typeof fakeMermaidModule>((resolve, reject) => {
        loads.push({ resolve: () => resolve(fakeMermaidModule), reject })
      })
  )
  return { importer, loads }
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
  })
}

function diagrams(container: HTMLElement) {
  return Array.from(container.querySelectorAll('img[alt="Mermaid diagram"]'))
}

function shownSources(container: HTMLElement) {
  return diagrams(container).map(img => readDiagramImage(img).source)
}

function codeTexts(container: HTMLElement) {
  return Array.from(container.querySelectorAll('pre > code.language-mermaid')).map(
    code => code.textContent
  )
}

let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  fakeMermaid.reset()
  resetGfsMermaidForTests()
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  cleanup()
  resetGfsMermaidForTests()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('MermaidDiagram (spec 140 A3 rows)', () => {
  it('renders the diagram as an inert, explicitly sized image inside the diagram surface', async () => {
    const { container } = render(<MermaidDiagram source={A} />)
    // While rendering, the fence shows exactly as before (contract 2).
    expect(codeTexts(container)).toEqual([A])
    await flush()

    const [img] = diagrams(container)
    expect(img?.parentElement?.className).toBe('da-gfs-markdown-mermaid__open')
    expect(img?.parentElement?.parentElement?.className).toBe('da-gfs-markdown-mermaid')
    const shown = readDiagramImage(img!)
    expect(shown.source).toBe(A)
    expect(shown.width).toBe(String(FAKE_DIAGRAM_WIDTH))
    expect(shown.height).toBe(String(FAKE_DIAGRAM_HEIGHT))
    expect(codeTexts(container)).toEqual([])
    expect(container.querySelector('svg, script, iframe, foreignObject')).toBeNull()
    expect(fakeMermaid.initialize).toHaveBeenCalledWith({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'neutral',
      htmlLabels: false,
      suppressErrorRendering: true,
      // Mermaid 12.3.0's default secure keys plus the label/theme/CSS/font keys.
      secure: [
        'secure',
        'securityLevel',
        'startOnLoad',
        'maxTextSize',
        'suppressErrorRendering',
        'maxEdges',
        'htmlLabels',
        'theme',
        'themeCSS',
        'themeVariables',
        'fontFamily',
        'altFontFamily',
        'darkMode',
        'look',
      ],
    })
  })

  it('keeps Tab and Shift+Tab focus inside the fullscreen viewer', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    const { getByRole } = render(<MermaidDiagram source={A} />)
    await flush()

    fireEvent.click(getByRole('button', { name: 'Open Mermaid diagram fullscreen' }))
    const dialog = getByRole('dialog')
    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])'
      )
    )
    const first = focusable[0]!
    const last = focusable[focusable.length - 1]!

    expect(document.activeElement).toBe(getByRole('button', { name: 'Close diagram preview' }))
    first.focus()
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
  })

  it('T-R1: a source change while Mermaid loads renders only the new source', async () => {
    const { importer, loads } = deferredImporter()
    resetGfsMermaidForTests(importer)
    const view = render(<MermaidDiagram source={A} />)
    view.rerender(<MermaidDiagram source={B} />)
    expect(codeTexts(view.container)).toEqual([B])

    await act(async () => loads[0]!.resolve())
    await flush()

    expect(importer).toHaveBeenCalledTimes(1)
    expect(fakeMermaid.render.mock.calls.map(call => call[1])).toEqual([B])
    expect(shownSources(view.container)).toEqual([B])
  })

  it('T-R2: unmounting while Mermaid loads never renders, and the load stays cached', async () => {
    const { importer, loads } = deferredImporter()
    resetGfsMermaidForTests(importer)
    const view = render(<MermaidDiagram source={A} />)
    view.unmount()

    await act(async () => loads[0]!.resolve())
    await flush()
    // The load completed (positive) but its stale continuation rendered nothing.
    expect(fakeMermaid.initialize).toHaveBeenCalledTimes(1)
    expect(fakeMermaid.render).not.toHaveBeenCalled()

    const again = render(<MermaidDiagram source={A} />)
    await flush()
    expect(importer).toHaveBeenCalledTimes(1)
    expect(shownSources(again.container)).toEqual([A])
  })

  it('T-R3: diagrams mounting together share one import and one initialize, and both render', async () => {
    const importer = vi.fn(() => import('mermaid'))
    resetGfsMermaidForTests(importer)
    const { container } = render(
      <>
        <MermaidDiagram source={A} />
        <MermaidDiagram source={B} />
      </>
    )
    await flush()

    expect(shownSources(container)).toEqual([A, B])
    expect(container.querySelector('p.da-gfs-markdown-mermaid__note')).toBeNull()
    // Cost bound (C1): both diagrams waited on the same single-flight load.
    expect(importer).toHaveBeenCalledTimes(1)
    expect(fakeMermaid.initialize).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['new render first', [B, A]],
    ['stale render first', [A, B]],
  ])(
    'T-R4: a source change during render shows only the newest result (%s)',
    async (_order, releaseOrder) => {
      fakeMermaid.mode = 'manual'
      const view = render(<MermaidDiagram source={A} />)
      await flush()
      view.rerender(<MermaidDiagram source={B} />)
      await flush()
      expect(fakeMermaid.pending.map(entry => entry.source)).toEqual([A, B])

      for (const source of releaseOrder) {
        await act(async () => fakeMermaid.releaseRender(source))
        await flush()
        expect(shownSources(view.container)).not.toContain(A)
      }
      expect(shownSources(view.container)).toEqual([B])
    }
  )

  it('T-R5: a render that settles after unmount writes nothing', async () => {
    fakeMermaid.mode = 'manual'
    fakeMermaid.invalid.add(BROKEN)
    const view = render(<MermaidDiagram source={BROKEN} />)
    await flush()
    expect(fakeMermaid.render).toHaveBeenCalledTimes(1)
    view.unmount()

    await act(async () => fakeMermaid.releaseRender(BROKEN))
    await flush()
    // The failure branch ran its token check and stopped: no log, no state.
    expect(warn).not.toHaveBeenCalled()
  })

  it('T-R6: a failed Mermaid load shows the source with a note, and a later mount retries', async () => {
    const { importer, loads } = deferredImporter()
    resetGfsMermaidForTests(importer)
    const first = render(<MermaidDiagram source={A} />)
    await act(async () =>
      loads[0]!.reject(new TypeError('Failed to fetch dynamically imported module'))
    )
    await flush()

    expect(codeTexts(first.container)).toEqual([A])
    expect(first.container.querySelector('p.da-gfs-markdown-mermaid__note')?.textContent).toBe(NOTE)
    expect(diagrams(first.container)).toEqual([])
    expect(warn.mock.calls).toEqual([
      ['[GfsPreview] Mermaid diagram could not be rendered (stage: load): TypeError'],
    ])
    first.unmount()

    const second = render(<MermaidDiagram source={A} />)
    await flush()
    // A retry is a fresh import; settle it if one started.
    await act(async () => loads[1]?.resolve())
    await flush()
    expect(shownSources(second.container)).toEqual([A])
    expect(second.container.querySelector('p.da-gfs-markdown-mermaid__note')).toBeNull()
    expect(importer).toHaveBeenCalledTimes(2)
  })

  it('T-R7: an invalid diagram falls back alone, logs once without its source, and siblings render', async () => {
    fakeMermaid.invalid.add(BROKEN)
    const { container } = render(
      <>
        <MermaidDiagram source={BROKEN} />
        <MermaidDiagram source={A} />
      </>
    )
    await flush()

    expect(codeTexts(container)).toEqual([BROKEN])
    expect(container.querySelectorAll('p.da-gfs-markdown-mermaid__note')).toHaveLength(1)
    expect(shownSources(container)).toEqual([A])
    expect(warn.mock.calls).toEqual([
      ['[GfsPreview] Mermaid diagram could not be rendered (stage: render): Error'],
    ])
    const logged = warn.mock.calls.flat().map(String).join(' ')
    expect(logged).not.toContain('A -->')
  })

  it('a rendered SVG without a usable viewBox falls back and logs the size stage', async () => {
    // Mermaid output whose root has no viewBox cannot be given an intrinsic size.
    fakeMermaid.render.mockImplementationOnce(async id => ({
      svg: `<svg id="${id}" width="100%" xmlns="http://www.w3.org/2000/svg"><g></g></svg>`,
      diagramType: 'flowchart-v2',
    }))
    const { container } = render(<MermaidDiagram source={A} />)
    await flush()

    expect(fakeMermaid.render).toHaveBeenCalledTimes(1)
    expect(diagrams(container)).toEqual([])
    expect(codeTexts(container)).toEqual([A])
    expect(container.querySelector('p.da-gfs-markdown-mermaid__note')?.textContent).toBe(NOTE)
    expect(warn.mock.calls).toEqual([
      ['[GfsPreview] Mermaid diagram could not be rendered (stage: size): Error'],
    ])
  })

  it('T-R8: the same text again does not render again and keeps the image', async () => {
    fakeMermaid.mode = 'manual'
    const view = render(<MermaidDiagram source={A} />)
    await flush()
    await act(async () => fakeMermaid.releaseRender(A))
    await flush()
    const [before] = diagrams(view.container)
    expect(before).toBeTruthy()
    // A reload that re-downloads identical text produces an equal, new string.
    view.rerender(<MermaidDiagram source={[...A].join('')} />)
    await flush()

    expect(fakeMermaid.render).toHaveBeenCalledTimes(1)
    expect(diagrams(view.container)).toEqual([before])
  })

  it('T-R9: after a source change commits, the old image is not shown while the new one renders', async () => {
    fakeMermaid.mode = 'manual'
    const view = render(<MermaidDiagram source={A} />)
    await flush()
    await act(async () => fakeMermaid.releaseRender(A))
    await flush()
    expect(shownSources(view.container)).toEqual([A])

    view.rerender(<MermaidDiagram source={B} />)
    // Same commit, no await: the old image is already gone.
    expect(diagrams(view.container)).toEqual([])
    expect(codeTexts(view.container)).toEqual([B])

    await flush()
    await act(async () => fakeMermaid.releaseRender(B))
    await flush()
    expect(shownSources(view.container)).toEqual([B])
  })

  it.each([
    ['directive', '%%{init: {"htmlLabels": true}}%%\nflowchart LR\n  A --> B\n'],
    ['indented directive', 'flowchart LR\n  %%{init: {"theme": "dark"}}%%\n  A --> B\n'],
    ['front matter', '---\nconfig:\n  htmlLabels: true\n---\nflowchart LR\n  A --> B\n'],
    ['front matter after blank lines', '\n\n---\ntitle: x\n---\nflowchart LR\n  A --> B\n'],
  ])(
    'T-R12: a fence with its own settings (%s) is never loaded or rendered and shows a note',
    async (_kind, source) => {
      const importer = vi.fn(() => import('mermaid'))
      resetGfsMermaidForTests(importer)
      const view = render(
        <>
          <MermaidDiagram source={source} />
          <MermaidDiagram source={A} />
        </>
      )
      await flush()

      expect(codeTexts(view.container)).toEqual([source])
      expect(
        Array.from(view.container.querySelectorAll('p.da-gfs-markdown-mermaid__note')).map(
          note => note.textContent
        )
      ).toEqual(['Diagram uses settings the preview does not support.'])
      // Positive: the plain sibling rendered, so Mermaid was available.
      expect(shownSources(view.container)).toEqual([A])
      expect(fakeMermaid.render.mock.calls.map(call => call[1])).toEqual([A])
      expect(warn).not.toHaveBeenCalled()
    }
  )

  it('T-R12: a document whose only fence has its own settings never imports Mermaid', async () => {
    const importer = vi.fn(() => import('mermaid'))
    resetGfsMermaidForTests(importer)
    const source = '%%{init: {"themeCSS": "x"}}%%\nflowchart LR\n  A --> B\n'
    const view = render(<MermaidDiagram source={source} />)
    await flush()

    expect(view.container.querySelector('p.da-gfs-markdown-mermaid__note')?.textContent).toBe(
      'Diagram uses settings the preview does not support.'
    )
    expect(codeTexts(view.container)).toEqual([source])
    expect(importer).not.toHaveBeenCalled()
    expect(fakeMermaid.initialize).not.toHaveBeenCalled()
    expect(fakeMermaid.render).not.toHaveBeenCalled()
  })
})
