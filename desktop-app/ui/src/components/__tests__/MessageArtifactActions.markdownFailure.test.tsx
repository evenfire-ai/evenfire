// @vitest-environment jsdom
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MessageArtifactActions } from '../MessageArtifactActions'

const renderMarkdown = vi.hoisted(() => vi.fn())
vi.mock('react-markdown', () => ({
  default: ({ children }: { children: string }) => {
    renderMarkdown(children)
    if (children === 'broken fixture') throw new Error('private fixture diagnostic')
    return <p>{children}</p>
  },
}))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('contains a failed artifact body and retains its hide, download and sibling controls', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const downloadArtifact = vi.fn(async (_host: string, name: string) =>
    new TextEncoder().encode(name === 'bad.md' ? 'broken fixture' : 'working fixture')
  )
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi.fn().mockResolvedValue({
          artifacts: [
            { name: 'bad.md', format: 'markdown', sizeBytes: 12 },
            { name: 'good.md', format: 'markdown', sizeBytes: 13 },
          ],
        }),
        downloadArtifact,
      },
    },
  })
  render(<MessageArtifactActions hostRef="fixture-host" content="bad.md good.md" />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Preview bad.md' })).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: 'Preview bad.md' }))
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  )
  expect(screen.getByRole('button', { name: 'Download bad.md' })).toBeTruthy()
  expect(screen.queryByText('private fixture diagnostic')).toBeNull()
  expect(screen.getByRole('button', { name: 'Hide bad.md' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Hide bad.md' }))
  expect(screen.queryByRole('status')).toBeNull()
  const count = renderMarkdown.mock.calls.filter(([value]) => value === 'broken fixture').length
  fireEvent.click(screen.getByRole('button', { name: 'Preview bad.md' }))
  await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
  expect(
    renderMarkdown.mock.calls.filter(([value]) => value === 'broken fixture').length
  ).toBeGreaterThan(count)
  fireEvent.click(screen.getByRole('button', { name: 'Preview good.md' }))
  await waitFor(() => expect(screen.getByText('working fixture')).toBeTruthy())
})

it('retires a failed preview on host replacement before opening the replacement artifact', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let resolveB!: (value: unknown) => void
  const catalogB = new Promise(resolve => {
    resolveB = resolve
  })
  const listArtifacts = vi.fn((host: string) =>
    host === 'host-b'
      ? catalogB
      : Promise.resolve({ artifacts: [{ name: 'same.md', format: 'markdown', sizeBytes: 12 }] })
  )
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts,
        downloadArtifact: vi.fn(async () => new TextEncoder().encode('broken fixture')),
      },
    },
  })
  const view = render(<MessageArtifactActions hostRef="host-a" content="same.md" />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Preview same.md' })).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: 'Preview same.md' }))
  await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
  view.rerender(<MessageArtifactActions hostRef="host-b" content="same.md" />)
  expect(screen.queryByRole('status')).toBeNull()
  resolveB({ artifacts: [{ name: 'same.md', format: 'markdown', sizeBytes: 12 }] })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Preview same.md' })).toBeTruthy())
  const attempts = renderMarkdown.mock.calls.filter(([value]) => value === 'broken fixture').length
  fireEvent.click(screen.getByRole('button', { name: 'Preview same.md' }))
  await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
  expect(
    renderMarkdown.mock.calls.filter(([value]) => value === 'broken fixture').length
  ).toBeGreaterThan(attempts)
})

it('does not deliver a pending old-host preview into the replacement host', async () => {
  let resolveOld!: (value: Uint8Array) => void
  const oldDownload = new Promise<Uint8Array>(resolve => {
    resolveOld = resolve
  })
  const listArtifacts = vi
    .fn()
    .mockResolvedValue({ artifacts: [{ name: 'same.md', format: 'markdown', sizeBytes: 12 }] })
  const downloadArtifact = vi.fn((host: string) =>
    host === 'host-a'
      ? oldDownload
      : Promise.resolve(new TextEncoder().encode('replacement fixture'))
  )
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: { rpc: { listArtifacts, downloadArtifact } },
  })
  const view = render(<MessageArtifactActions hostRef="host-a" content="same.md" />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Preview same.md' })).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: 'Preview same.md' }))
  await waitFor(() => expect(downloadArtifact).toHaveBeenCalledOnce())
  view.rerender(<MessageArtifactActions hostRef="host-b" content="same.md" />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Preview same.md' })).toBeTruthy())
  resolveOld(new TextEncoder().encode('old private fixture'))
  await waitFor(() => expect(screen.queryByText('old private fixture')).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'Preview same.md' }))
  await waitFor(() => expect(screen.getByText('replacement fixture')).toBeTruthy())
  expect(screen.queryByText('old private fixture')).toBeNull()
})
