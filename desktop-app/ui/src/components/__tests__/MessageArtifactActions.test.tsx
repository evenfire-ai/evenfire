// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ArtifactPresentationOwner } from '@lib/artifactPresentation'
import { MessageArtifactActions } from '../MessageArtifactActions'

function setupWindowClerum(
  overrides?: Partial<{
    listArtifacts: typeof window.clerum.rpc.listArtifacts
    downloadArtifact: typeof window.clerum.rpc.downloadArtifact
  }>
) {
  const listArtifacts = overrides?.listArtifacts ?? vi.fn().mockResolvedValue({ artifacts: [] })
  const downloadArtifact =
    overrides?.downloadArtifact ?? vi.fn().mockResolvedValue(new TextEncoder().encode('<html/>'))

  Object.defineProperty(window, 'clerum', {
    value: {
      rpc: {
        listArtifacts,
        downloadArtifact,
      },
    },
    writable: true,
    configurable: true,
  })

  return { listArtifacts, downloadArtifact }
}

describe('MessageArtifactActions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:artifact-test'),
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('renders nothing when content has no artifact filenames', () => {
    setupWindowClerum()
    const { container } = render(
      <MessageArtifactActions hostRef="chatllm" content="No files here." />
    )
    expect(container.innerHTML).toBe('')
  })

  it('renders Download button when content filename exists in artifact catalog', async () => {
    setupWindowClerum({
      listArtifacts: vi.fn().mockResolvedValue({
        artifacts: [
          {
            name: 'report.pdf',
            format: 'pdf',
            sizeBytes: 128000,
            createdAt: '2026-05-08T00:00:00.000Z',
          },
        ],
      }),
    })

    render(
      <MessageArtifactActions
        hostRef="chatllm"
        content="The report is ready: report.pdf. Download when convenient."
      />
    )

    await waitFor(() => {
      expect(screen.getByText('Generated files')).toBeTruthy()
      expect(screen.getByText('PDF')).toBeTruthy()
      expect(
        screen.getByText((_, node) =>
          Boolean(
            node?.classList.contains('message-artifact-meta') &&
            node.textContent?.replace(/\s+/g, ' ').trim() === 'PDF · 125 KB'
          )
        )
      ).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Download report.pdf' })).toBeTruthy()
    })
  })

  it('renders Preview button for confirmed HTML artifacts and opens inline preview', async () => {
    const downloadArtifact = vi
      .fn()
      .mockResolvedValue(new TextEncoder().encode('<html><body>Hello</body></html>'))
    setupWindowClerum({
      listArtifacts: vi.fn().mockResolvedValue({
        artifacts: [
          {
            name: 'output.html',
            format: 'html',
            sizeBytes: 2048,
            createdAt: '2026-05-08T00:00:00.000Z',
          },
        ],
      }),
      downloadArtifact,
    })

    render(<MessageArtifactActions hostRef="chatllm" content="Generated artifact: output.html" />)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Preview output.html' })).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Preview output.html' }))

    await waitFor(() => {
      expect(screen.getByText('Artifact preview: output.html')).toBeTruthy()
    })
    expect(downloadArtifact).toHaveBeenCalledWith('chatllm', 'output.html', ['chatllm'])
  })

  it('reuses cached HTML without reopening it after a stale request completes', async () => {
    const pendingHtml: Array<(text: string) => void> = []
    const downloadArtifact = vi.fn().mockImplementation((_host: string, name: string) => {
      if (name === 'a.html') {
        return new Promise<Uint8Array>(resolve => {
          pendingHtml.push(text => resolve(new TextEncoder().encode(text)))
        })
      }
      return Promise.resolve(new TextEncoder().encode('# Cached markdown'))
    })
    setupWindowClerum({
      listArtifacts: vi.fn().mockResolvedValue({
        artifacts: [
          { name: 'a.html', format: 'html', sizeBytes: 16, createdAt: '2026-05-08T00:00:00.000Z' },
          { name: 'b.md', format: 'md', sizeBytes: 16, createdAt: '2026-05-08T00:00:00.000Z' },
        ],
      }),
      downloadArtifact,
    })

    render(
      <MessageArtifactActions
        hostRef="chatllm"
        content="Generated: a.html and b.md"
        messageId="message-1"
        presentationOwner={new ArtifactPresentationOwner()}
      />
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview b.md' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Preview b.md' }))
    await waitFor(() => expect(screen.getByText('Cached markdown')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Hide b.md' }))

    fireEvent.click(screen.getByRole('button', { name: 'Preview a.html' }))
    fireEvent.click(screen.getByRole('button', { name: 'Preview b.md' }))
    expect(screen.getByText('Cached markdown')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Preview a.html' }))
    expect(pendingHtml).toHaveLength(2)

    await act(async () => {
      pendingHtml[1]!('<html><body>current html</body></html>')
      await new Promise(done => setTimeout(done, 0))
    })
    expect(screen.getByRole('dialog', { name: 'Artifact preview: a.html' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }))
    expect(screen.queryByRole('dialog', { name: 'Artifact preview: a.html' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Preview a.html' }))
    expect(screen.getByRole('dialog', { name: 'Artifact preview: a.html' })).toBeTruthy()
    expect(downloadArtifact).toHaveBeenCalledTimes(3)
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }))

    await act(async () => {
      pendingHtml[0]!('<html><body>obsolete html</body></html>')
      await new Promise(done => setTimeout(done, 0))
    })
    expect(screen.queryByRole('dialog', { name: 'Artifact preview: a.html' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Preview a.html' }))
    const cachedFrame = screen.getByTitle('Artifact preview: a.html') as HTMLIFrameElement
    expect(cachedFrame.srcdoc).toBe('<html><body>current html</body></html>')
    expect(downloadArtifact).toHaveBeenCalledTimes(3)
  })

  it('falls back to message filenames when listArtifacts fails', async () => {
    const { downloadArtifact } = setupWindowClerum({
      listArtifacts: vi.fn().mockRejectedValue(new Error('catalog unavailable')),
    })

    render(<MessageArtifactActions hostRef="chatllm" content="Possible artifact: report.pdf" />)

    await waitFor(() => {
      expect(screen.getByText('Generated files')).toBeTruthy()
      expect(screen.getByText(/Artifact catalog is unavailable right now\./)).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Download report.pdf' })).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Download report.pdf' }))
    await waitFor(() => {
      expect(downloadArtifact).toHaveBeenCalledWith('chatllm', 'report.pdf', ['chatllm'])
    })
  })

  it('does not render actions for filenames missing from artifact catalog', async () => {
    setupWindowClerum({
      listArtifacts: vi.fn().mockResolvedValue({
        artifacts: [
          {
            name: 'report.pdf',
            format: 'pdf',
            sizeBytes: 1024,
            createdAt: '2026-05-08T00:00:00.000Z',
          },
        ],
      }),
    })

    render(
      <MessageArtifactActions hostRef="chatllm" content="Artifacts: report.pdf, missing.csv" />
    )

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Download report.pdf' })).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: 'Download missing.csv' })).toBeNull()
  })

  it('downloads every listed artifact from the Download all action', async () => {
    const downloadArtifact = vi.fn().mockResolvedValue(new TextEncoder().encode('file'))
    setupWindowClerum({
      listArtifacts: vi.fn().mockResolvedValue({
        artifacts: [
          {
            name: 'report.pdf',
            format: 'pdf',
            sizeBytes: 1024,
            createdAt: '2026-05-08T00:00:00.000Z',
          },
          {
            name: 'report.md',
            format: 'md',
            sizeBytes: 2048,
            createdAt: '2026-05-08T00:00:00.000Z',
          },
        ],
      }),
      downloadArtifact,
    })

    render(
      <MessageArtifactActions
        hostRef="chatllm"
        content="Generated files: report.pdf and report.md"
      />
    )

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Download all' })).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Download all' }))

    await waitFor(() => {
      expect(downloadArtifact).toHaveBeenCalledWith('chatllm', 'report.pdf', ['chatllm'])
      expect(downloadArtifact).toHaveBeenCalledWith('chatllm', 'report.md', ['chatllm'])
    })
  })

  it('resolves pptx and png filenames through the existing mcp-host artifact catalog', async () => {
    const downloadArtifact = vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    setupWindowClerum({
      listArtifacts: vi.fn().mockResolvedValue({
        artifacts: [
          {
            name: 'deck.pptx',
            format: 'pptx',
            sizeBytes: 4096,
            createdAt: '2026-05-08T00:00:00.000Z',
          },
          {
            name: 'chart.png',
            format: 'png',
            sizeBytes: 2048,
            createdAt: '2026-05-08T00:00:00.000Z',
          },
        ],
      }),
      downloadArtifact,
    })

    render(
      <MessageArtifactActions hostRef="chatllm" content="Generated: deck.pptx and chart.png" />
    )

    await waitFor(() => {
      expect(screen.getByText('Generated files')).toBeTruthy()
      expect(
        screen.getByText((_, node) =>
          Boolean(
            node?.classList.contains('message-artifact-meta') &&
            node.textContent?.includes('Presentation')
          )
        )
      ).toBeTruthy()
      expect(
        screen.getByText((_, node) =>
          Boolean(
            node?.classList.contains('message-artifact-meta') &&
            node.textContent?.includes('PNG image')
          )
        )
      ).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Download deck.pptx' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Download chart.png' })).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Download deck.pptx' }))
    fireEvent.click(screen.getByRole('button', { name: 'Download chart.png' }))

    await waitFor(() => {
      expect(downloadArtifact).toHaveBeenCalledWith('chatllm', 'deck.pptx', ['chatllm'])
      expect(downloadArtifact).toHaveBeenCalledWith('chatllm', 'chart.png', ['chatllm'])
    })
  })

  it('renders markdown preview for .md artifacts', async () => {
    const markdownContent = '# Title\n\n- one\n- two'
    setupWindowClerum({
      listArtifacts: vi.fn().mockResolvedValue({
        artifacts: [
          {
            name: 'report.md',
            format: 'md',
            sizeBytes: 128,
            createdAt: '2026-05-08T00:00:00.000Z',
          },
        ],
      }),
      downloadArtifact: vi.fn().mockResolvedValue(new TextEncoder().encode(markdownContent)),
    })

    render(<MessageArtifactActions hostRef="chatllm" content="Generated: report.md" />)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
    await waitFor(() => {
      expect(screen.getByText('Title')).toBeTruthy()
      expect(screen.getByText('one')).toBeTruthy()
    })
  })

  it('does not offer inline preview for .pdf artifacts', async () => {
    setupWindowClerum({
      listArtifacts: vi.fn().mockResolvedValue({
        artifacts: [
          {
            name: 'report.pdf',
            format: 'pdf',
            sizeBytes: 2048,
            createdAt: '2026-05-08T00:00:00.000Z',
          },
        ],
      }),
      downloadArtifact: vi.fn().mockResolvedValue(new Uint8Array([37, 80, 68, 70]).buffer),
    })

    render(<MessageArtifactActions hostRef="chatllm" content="Generated: report.pdf" />)

    await waitFor(() => {
      expect(screen.getByText('report.pdf')).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: 'Preview report.pdf' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Download report.pdf' })).toBeTruthy()
  })

  describe.each([
    // ChatThread passes its live ArtifactPresentationOwner and the message id.
    ['with a presentation owner', () => new ArtifactPresentationOwner()],
    ['without a presentation owner', () => undefined],
  ])('preview loading state %s', (_mode, createOwner) => {
    function setupPendingDownloads() {
      const pending = new Map<string, Array<(text: string) => void>>()
      const downloadArtifact = vi.fn().mockImplementation(
        (_host: string, name: string) =>
          new Promise<Uint8Array>(resolve => {
            pending.set(name, [
              ...(pending.get(name) ?? []),
              text => resolve(new TextEncoder().encode(text)),
            ])
          })
      )
      setupWindowClerum({
        listArtifacts: vi.fn().mockResolvedValue({
          artifacts: [
            { name: 'a.md', format: 'md', sizeBytes: 16, createdAt: '2026-05-08T00:00:00.000Z' },
            { name: 'b.md', format: 'md', sizeBytes: 16, createdAt: '2026-05-08T00:00:00.000Z' },
          ],
        }),
        downloadArtifact,
      })
      const settle = async (name: string, text: string) => {
        const resolve = pending.get(name)?.shift()
        if (!resolve) throw new Error(`no pending download for ${name}`)
        // A macrotask boundary lets the whole settled preview handler run before asserting.
        await act(async () => {
          resolve(text)
          await new Promise(done => setTimeout(done, 0))
        })
      }
      return { downloadArtifact, settle }
    }

    function previewButton(name: string): HTMLButtonElement {
      return screen.getByRole('button', {
        name: new RegExp(`^(Preview|Hide) ${name.replace('.', '\\.')}$`),
      }) as HTMLButtonElement
    }

    function expectButton(name: string, label: string, disabled: boolean) {
      expect(previewButton(name).textContent).toBe(label)
      expect(previewButton(name).disabled).toBe(disabled)
    }

    async function renderActions() {
      const owner = createOwner()
      render(
        <MessageArtifactActions
          hostRef="chatllm"
          content="Generated: a.md and b.md"
          messageId="message-1"
          presentationOwner={owner}
        />
      )
      await waitFor(() => expect(previewButton('a.md')).toBeTruthy())
      return owner
    }

    it('releases a superseded preview when a cached preview replaces it', async () => {
      const { downloadArtifact, settle } = setupPendingDownloads()
      const owner = await renderActions()
      fireEvent.click(previewButton('b.md'))
      await settle('b.md', 'b fixture')
      await waitFor(() => expect(screen.getByText('b fixture')).toBeTruthy())
      fireEvent.click(previewButton('b.md'))
      expect(screen.queryByText('b fixture')).toBeNull()

      fireEvent.click(previewButton('a.md'))
      expectButton('a.md', 'Rendering...', true)
      fireEvent.click(previewButton('b.md'))
      expect(downloadArtifact).toHaveBeenCalledTimes(2)
      await waitFor(() => expect(screen.getByText('b fixture')).toBeTruthy())
      expectButton('a.md', 'Preview', false)

      await settle('a.md', 'a fixture')
      expectButton('a.md', 'Preview', false)
      expectButton('b.md', 'Hide', false)
      expect(screen.getByText('b fixture')).toBeTruthy()
      expect(screen.queryByText('a fixture')).toBeNull()

      fireEvent.click(previewButton('a.md'))
      // The owner rejects the superseded read, so only the owner-less path reuses its bytes.
      expect(downloadArtifact).toHaveBeenCalledTimes(owner ? 3 : 2)
      if (owner) await settle('a.md', 'a fixture')
      await waitFor(() => expect(screen.getByText('a fixture')).toBeTruthy())
      expectButton('a.md', 'Hide', false)
      expect(screen.queryByText('b fixture')).toBeNull()
    })

    it('keeps a newer preview loading when an older preview of another file settles', async () => {
      const { settle } = setupPendingDownloads()
      await renderActions()
      fireEvent.click(previewButton('a.md'))
      fireEvent.click(previewButton('b.md'))
      expectButton('b.md', 'Rendering...', true)
      expectButton('a.md', 'Preview', false)

      await settle('a.md', 'a fixture')
      expectButton('b.md', 'Rendering...', true)
      expectButton('a.md', 'Preview', false)

      await settle('b.md', 'b fixture')
      await waitFor(() => expect(screen.getByText('b fixture')).toBeTruthy())
      expectButton('b.md', 'Hide', false)
    })

    it('keeps a newer preview loading when an older preview of the same file settles', async () => {
      const { settle } = setupPendingDownloads()
      await renderActions()
      fireEvent.click(previewButton('a.md'))
      fireEvent.click(previewButton('b.md'))
      fireEvent.click(previewButton('a.md'))
      expectButton('a.md', 'Rendering...', true)

      await settle('a.md', 'a fixture')
      expectButton('a.md', 'Rendering...', true)
      expectButton('b.md', 'Preview', false)

      await settle('a.md', 'a fixture')
      await waitFor(() => expect(screen.getByText('a fixture')).toBeTruthy())
      expectButton('a.md', 'Hide', false)
    })
  })
})
