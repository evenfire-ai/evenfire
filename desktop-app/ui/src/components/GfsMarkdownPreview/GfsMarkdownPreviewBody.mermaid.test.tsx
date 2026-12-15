// @vitest-environment jsdom
// Spec 140 Body-level tests through GfsMarkdownPreviewBody: R-BASE-1/R-BASE-2
// (moved from the A6 readiness run), the S2/S3 safety predicates, and an
// in-place reload. The C2 no-load bound is in
// GfsMarkdownPreviewBody.mermaidNoLoad.test.tsx. Only `mermaid` and the
// `window.clerum` preview download are fake.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { resetGfsMermaidForTests } from '@lib/gfsMermaid'
import { downloadResult, resolvedFile } from '@/gfs/__fixtures__/gfsProducerFixtures'
import { GfsMarkdownPreviewBody } from './Body'
import { fakeMermaid, readDiagramImage } from './__fixtures__/fakeMermaid'

vi.mock('mermaid', async () => (await import('./__fixtures__/fakeMermaid')).fakeMermaidModule)

const URI = 'gfs://main/diagram'

function stubDownload(text: string) {
  const downloadPreview = vi.fn(async () => ({ bytes: new TextEncoder().encode(text).buffer }))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: { gfs: { downloadPreview } },
  })
}

async function renderPreview(markdown: string) {
  stubDownload(markdown)
  render(
    <GfsMarkdownPreviewBody
      byteLength={new TextEncoder().encode(markdown).byteLength}
      fileName="diagram.md"
      gfsUri={URI}
    />
  )
  return screen.findByRole('article', { name: 'Markdown preview of diagram.md' })
}

async function renderContainedPreview(markdown: string) {
  stubDownload(markdown)
  render(
    <section className="da-gfs-preview-page">
      <div className="da-gfs-preview-content">
        <GfsMarkdownPreviewBody
          byteLength={new TextEncoder().encode(markdown).byteLength}
          fileName="diagram.md"
          gfsUri={URI}
        />
      </div>
    </section>
  )
  return screen.findByRole('article', { name: 'Markdown preview of diagram.md' })
}

function shownSources(root: HTMLElement) {
  return within(root)
    .queryAllByRole('img', { name: 'Mermaid diagram' })
    .map(img => readDiagramImage(img).source)
}

let importer: ReturnType<typeof vi.fn<() => Promise<typeof import('mermaid')>>>

beforeEach(() => {
  fakeMermaid.reset()
  importer = vi.fn(() => import('mermaid'))
  resetGfsMermaidForTests(importer)
})

afterEach(() => {
  cleanup()
  resetGfsMermaidForTests()
  vi.restoreAllMocks()
})

describe('GfsMarkdownPreviewBody Mermaid fences (spec 140)', () => {
  it('R-BASE-1: a mermaid fence renders as a diagram image, not source code', async () => {
    const article = await renderPreview('# Flow\n\n```mermaid\nflowchart LR\n  A --> B\n```\n')
    expect(await within(article).findByRole('img', { name: 'Mermaid diagram' })).toBeTruthy()
    expect(article.querySelector('code.language-mermaid')).toBeNull()
  })

  it('R-BASE-2: a non-mermaid fence still renders as plain pre > code', async () => {
    const article = await renderPreview('```ts\nconst a = 1\n```\n')
    const code = article.querySelector('pre > code.language-ts')
    expect(code?.textContent).toBe('const a = 1\n')
    expect(within(article).queryByRole('img')).toBeNull()
  })

  it('opens no viewer when a ready fence has no preview pane owner', async () => {
    const article = await renderPreview('```mermaid\nflowchart LR\n  A --> B\n```\n')
    const opener = await within(article).findByRole('button', {
      name: 'Open Mermaid diagram preview',
    })

    fireEvent.click(opener)
    expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
  })

  it('keeps only the first pending diagram selection for the accepted document', async () => {
    const article = await renderContainedPreview(
      [
        '```mermaid',
        'flowchart LR',
        '  First --> Diagram',
        '```',
        '',
        '```mermaid',
        'flowchart TD',
        '  Second --> Diagram',
        '```',
      ].join('\n')
    )
    const openers = await within(article).findAllByRole('button', {
      name: 'Open Mermaid diagram preview',
    })
    const firstImageSrc = openers[0]!.querySelector('img')!.getAttribute('src')
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )

    fireEvent.click(openers[0]!)
    fireEvent.click(openers[1]!)

    const viewer = screen.getByRole('region', { name: 'Mermaid diagram' })
    expect(screen.getAllByRole('region', { name: 'Mermaid diagram' })).toHaveLength(1)
    expect(viewer.querySelector('img')?.getAttribute('src')).toBe(firstImageSrc)
  })

  it('S2/S3: only the mermaid fence becomes an image; nothing script-capable enters the DOM', async () => {
    const markdown = [
      '```mermaid title="Flow"',
      'flowchart LR',
      '  A["<img src=x onerror=alert(1)>"] --> B',
      '```',
      '',
      '```Mermaid',
      'not a diagram',
      '```',
      '',
      '```',
      'plain block',
      '```',
      '',
      '    indented code',
    ].join('\n')
    const article = await renderPreview(markdown)
    const img = await within(article).findByRole('img', { name: 'Mermaid diagram' })

    // S2: no live SVG or script-capable element; the diagram is an <img>.
    expect(article.querySelector('svg, script, iframe, foreignObject')).toBeNull()
    expect(img.tagName).toBe('IMG')
    expect(img.getAttribute('src')).toMatch(/^data:image\/svg\+xml/)
    expect(readDiagramImage(img).source).toBe(
      'flowchart LR\n  A["<img src=x onerror=alert(1)>"] --> B\n'
    )
    expect(img.closest('pre')).toBeNull()
    expect(article.querySelector('pre > code.language-Mermaid')?.textContent).toBe(
      'not a diagram\n'
    )
    const plain = Array.from(article.querySelectorAll('pre > code:not([class])')).map(
      code => code.textContent
    )
    expect(plain).toEqual(['plain block\n', 'indented code\n'])
    expect(within(article).getAllByRole('img')).toHaveLength(1)
  })

  it('in-place reload with changed diagram text shows the new image, never the old one', async () => {
    type Download = Awaited<ReturnType<typeof downloadResult>>
    const pending: Array<(value: Download) => void> = []
    const downloadPreview = vi.fn(() => new Promise<Download>(resolve => pending.push(resolve)))
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: { gfs: { downloadPreview } },
    })
    // Bytes travel through the real GfsClient download producer.
    const markdownDownload = async (text: string) => {
      const bytes = new TextEncoder().encode(text).buffer as ArrayBuffer
      return downloadResult(
        resolvedFile('diagram', 'diagram.md', { gfsUri: URI, bytes: bytes.byteLength }),
        bytes
      )
    }
    const OLD = 'flowchart LR\n  Old --> Version\n'
    const NEW = 'flowchart LR\n  New --> Version\n'
    const element = (version: number) => (
      <GfsMarkdownPreviewBody
        byteLength={64}
        contentVersion={version}
        fileName="diagram.md"
        gfsUri={URI}
      />
    )
    fakeMermaid.mode = 'manual'
    const view = render(element(3))
    await act(async () =>
      pending[0]!(await markdownDownload(`# Flow\n\n\`\`\`mermaid\n${OLD}\`\`\`\n`))
    )
    await waitFor(() => expect(fakeMermaid.pending).toHaveLength(1))
    await act(async () => fakeMermaid.releaseRender(OLD))
    const article = screen.getByRole('article', { name: 'Markdown preview of diagram.md' })
    await waitFor(() => expect(shownSources(article)).toEqual([OLD]))

    view.rerender(element(4))
    await waitFor(() => expect(pending).toHaveLength(2))
    await act(async () =>
      pending[1]!(await markdownDownload(`# Flow\n\n\`\`\`mermaid\n${NEW}\`\`\`\n`))
    )
    // The new text is committed but not yet rendered: the old image is gone.
    expect(shownSources(article)).toEqual([])
    expect(article.querySelector('pre > code.language-mermaid')?.textContent).toBe(NEW)

    await waitFor(() => expect(fakeMermaid.pending).toHaveLength(1))
    expect(fakeMermaid.pending.map(entry => entry.source)).toEqual([NEW])
    await act(async () => fakeMermaid.releaseRender(NEW))
    await waitFor(() => expect(shownSources(article)).toEqual([NEW]))
    // Same article: the body reloaded in place, it did not remount.
    expect(screen.getByRole('article', { name: 'Markdown preview of diagram.md' })).toBe(article)

    // Identical bytes may preserve or reset the rendered diagram state.
    view.rerender(element(5))
    await waitFor(() => expect(pending).toHaveLength(3))
    await act(async () =>
      pending[2]!(await markdownDownload(`# Flow\n\n\`\`\`mermaid\n${NEW}\`\`\`\n`))
    )
    if (fakeMermaid.pending.some(entry => entry.source === NEW))
      await act(async () => fakeMermaid.releaseRender(NEW))
    await waitFor(() => expect(shownSources(article)).toEqual([NEW]))
    expect(importer).toHaveBeenCalledTimes(1)
  })
})
