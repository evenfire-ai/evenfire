// @vitest-environment jsdom
// Spec 140 C2 cost bound: a document without a mermaid fence never loads
// Mermaid. This file keeps the production `import('mermaid')` path (no loader
// seam replaced) and counts how often the `mermaid` module is instantiated, so
// "never loaded" is observed at the module boundary itself. The tests run in
// order: the no-fence document first, then a positive control.
import { afterAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import { GfsMarkdownPreviewBody } from './Body'

const mermaidModule = vi.hoisted(() => ({ instantiations: 0 }))

vi.mock('mermaid', async () => {
  mermaidModule.instantiations += 1
  return (await import('./__fixtures__/fakeMermaid')).fakeMermaidModule
})

async function renderPreview(markdown: string, name: string) {
  const downloadPreview = vi.fn(async () => ({
    bytes: new TextEncoder().encode(markdown).buffer,
  }))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: { gfs: { downloadPreview } },
  })
  render(
    <GfsMarkdownPreviewBody
      byteLength={new TextEncoder().encode(markdown).byteLength}
      fileName={name}
      gfsUri={`gfs://main/${name}`}
    />
  )
  const article = await screen.findByRole('article', { name: `Markdown preview of ${name}` })
  await act(async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve()
  })
  return article
}

afterAll(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('GfsMarkdownPreviewBody Mermaid loading (spec 140 C2)', () => {
  it('C2: a document without a mermaid fence never instantiates the mermaid module', async () => {
    const article = await renderPreview(
      '# Notes\n\nThe word mermaid and `mermaid` inline.\n\n```ts\nconst mermaid = 1\n```\n',
      'notes.md'
    )
    // Positive: the document, including its code block, rendered.
    expect(article.querySelector('pre > code.language-ts')?.textContent).toBe('const mermaid = 1\n')
    expect(mermaidModule.instantiations).toBe(0)
    cleanup()
  })

  it('positive control: a document with a mermaid fence does instantiate it', async () => {
    const article = await renderPreview('```mermaid\nflowchart LR\n  A --> B\n```\n', 'flow.md')
    expect(await within(article).findByRole('img', { name: 'Mermaid diagram' })).toBeTruthy()
    expect(mermaidModule.instantiations).toBe(1)
  })
})
