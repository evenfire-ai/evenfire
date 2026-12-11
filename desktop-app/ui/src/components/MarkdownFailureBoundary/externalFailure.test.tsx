// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MarkdownFailureBoundary } from './index'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('reports an opaque revision and suppresses rendering on an externally retained failure', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const receipt = Object.freeze({})
  const onFailure = vi.fn()
  const attempts = vi.fn()
  function Broken(): never {
    attempts()
    throw new Error('private body and diagnostic')
  }
  const view = render(
    <MarkdownFailureBoundary
      revision="fixture source"
      presentation={{ receipt, failed: false, onFailure }}
    >
      <Broken />
    </MarkdownFailureBoundary>
  )
  expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  expect(onFailure).toHaveBeenCalledWith(receipt)
  const count = attempts.mock.calls.length
  view.unmount()
  render(
    <MarkdownFailureBoundary
      revision="fixture source"
      presentation={{ receipt, failed: true, onFailure }}
    >
      <Broken />
    </MarkdownFailureBoundary>
  )
  expect(screen.getByRole('status')).toBeTruthy()
  expect(attempts).toHaveBeenCalledTimes(count)
  expect(onFailure).toHaveBeenCalledTimes(1)
})

it('hides retained status on concealment and permits a new receipt to render', () => {
  const first = Object.freeze({})
  const next = Object.freeze({})
  const onFailure = vi.fn()
  const view = render(
    <MarkdownFailureBoundary
      revision="same"
      presentation={{ receipt: first, failed: true, onFailure }}
    >
      <p>visible fixture</p>
    </MarkdownFailureBoundary>
  )
  expect(screen.getByRole('status')).toBeTruthy()
  view.rerender(
    <MarkdownFailureBoundary
      revision="same"
      active={false}
      presentation={{ receipt: first, failed: true, onFailure }}
    >
      <p>visible fixture</p>
    </MarkdownFailureBoundary>
  )
  expect(screen.queryByRole('status')).toBeNull()
  view.rerender(
    <MarkdownFailureBoundary
      revision="same"
      presentation={{ receipt: next, failed: false, onFailure }}
    >
      <p>visible fixture</p>
    </MarkdownFailureBoundary>
  )
  expect(screen.getByText('visible fixture')).toBeTruthy()
})

it('contains a failure-report callback exception without disclosing it or breaking siblings', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const report = vi.fn()
  vi.stubGlobal('reportError', report)
  function Broken(): never {
    throw new Error('private renderer diagnostic')
  }
  await act(async () => {
    render(
      <>
        <MarkdownFailureBoundary
          revision="fixture"
          presentation={{
            receipt: {},
            failed: false,
            onFailure: () => {
              throw new Error('private callback diagnostic')
            },
          }}
        >
          <Broken />
        </MarkdownFailureBoundary>
        <button>Sibling action</button>
      </>
    )
  })
  expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  expect(screen.getByRole('button', { name: 'Sibling action' })).toBeTruthy()
  expect(document.body.textContent).not.toContain('private')
  expect(report).toHaveBeenCalledOnce()
  expect(String(report.mock.calls[0]![0])).not.toContain('private')
})

it('does not mark an A-B-A successor from an old failure callback', async () => {
  const { ArtifactPresentationOwner } = await import('../../lib/artifactPresentation')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const owner = new ArtifactPresentationOwner()
  const claim = owner.open('message', 'host', 'fixture.md')
  const first = owner.accept(owner.beginRead(claim)!, 'A')!
  let successor: typeof first | undefined
  let oldAccepted: boolean | undefined
  function Broken(): never {
    throw new Error('private renderer diagnostic')
  }
  const view = render(
    <MarkdownFailureBoundary
      revision="A"
      presentation={{
        receipt: first,
        failed: false,
        onFailure: () => {
          owner.accept(owner.beginRead(claim)!, 'B')
          successor = owner.accept(owner.beginRead(claim)!, 'A')!
          oldAccepted = owner.fail(first)
        },
      }}
    >
      <Broken />
    </MarkdownFailureBoundary>
  )
  expect(oldAccepted).toBe(false)
  expect(successor).toBeTruthy()
  expect(owner.current('message', 'host', 'fixture.md')?.failed).toBe(false)
  view.rerender(
    <MarkdownFailureBoundary
      revision="A"
      presentation={{ receipt: successor!, failed: false, onFailure: () => {} }}
    >
      <p>new source fixture</p>
    </MarkdownFailureBoundary>
  )
  expect(screen.getByText('new source fixture')).toBeTruthy()
})

it('retains a failure through StrictMode replay and an explicit remount', async () => {
  const { StrictMode } = await import('react')
  const { ArtifactPresentationOwner } = await import('../../lib/artifactPresentation')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const owner = new ArtifactPresentationOwner()
  const claim = owner.open('message', 'host', 'fixture.md')
  const receipt = owner.accept(owner.beginRead(claim)!, 'A')!
  const attempts = vi.fn()
  function Broken(): never {
    attempts()
    throw new Error('private renderer diagnostic')
  }
  const fail = vi.fn(() => owner.fail(receipt))
  const view = render(
    <StrictMode>
      <MarkdownFailureBoundary
        revision="A"
        presentation={{ receipt, failed: false, onFailure: fail }}
      >
        <Broken />
      </MarkdownFailureBoundary>
    </StrictMode>
  )
  expect(screen.getByRole('status')).toBeTruthy()
  expect(owner.current('message', 'host', 'fixture.md')?.failed).toBe(true)
  const before = attempts.mock.calls.length
  view.unmount()
  render(
    <StrictMode>
      <MarkdownFailureBoundary
        revision="A"
        presentation={{
          receipt,
          failed: owner.current('message', 'host', 'fixture.md')!.failed,
          onFailure: fail,
        }}
      >
        <Broken />
      </MarkdownFailureBoundary>
    </StrictMode>
  )
  expect(screen.getByRole('status')).toBeTruthy()
  expect(attempts).toHaveBeenCalledTimes(before)
})
