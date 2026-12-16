// @vitest-environment jsdom
import { StrictMode, memo, useReducer } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { GfsMarkdownContent } from '../../components/GfsMarkdownPreview/GfsMarkdownContent'
import { MarkdownFailureBoundary } from '../../components/MarkdownFailureBoundary'
import { EditorPreviewActivation } from './previewActivation'

afterEach(cleanup)

it.each([false, true])(
  'keeps a local boundary failure tied to the accepted revision across a remount (StrictMode: %s)',
  strict => {
    let source: { kind: 'visible'; text: string; revision: number } | { kind: 'concealed' } = {
      kind: 'visible',
      text: '# private',
      revision: 0,
    }
    const owner = new EditorPreviewActivation(
      () => source,
      () => true,
      () => 0
    )
    let fail = true
    const attempts = vi.fn()
    const Content = memo(({ text }: { text: string }) => {
      attempts(text)
      if (fail) throw new Error('controlled preview failure')
      return <GfsMarkdownContent source={text} />
    })
    const Fixture = () => {
      const [, refresh] = useReducer(n => n + 1, 0)
      const view = owner.project()
      const edit = () => {
        owner.edit()
        refresh()
      }
      return (
        <>
          <button
            onClick={() => {
              owner.activate()
              refresh()
            }}
          >
            Preview
          </button>
          <button onClick={refresh}>Unrelated update</button>
          {view.kind === 'failed' && (
            <>
              <p role="status">Could not display Markdown.</p>
              <button onClick={edit}>Edit</button>
            </>
          )}
          {view.kind === 'preview' && (
            <>
              <MarkdownFailureBoundary
                revision={String(view.revision)}
                presentation={{
                  receipt: view.token,
                  failed: false,
                  onFailure: receipt => {
                    if (owner.fail(receipt)) refresh()
                  },
                }}
                canShowFailure={() => owner.project() === view}
              >
                <Content text={view.text} />
              </MarkdownFailureBoundary>
              <button onClick={edit}>Edit</button>
            </>
          )}
        </>
      )
    }
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {})
    const element = () =>
      strict ? (
        <StrictMode>
          <Fixture />
        </StrictMode>
      ) : (
        <Fixture />
      )
    try {
      const mounted = render(element())
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
      expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
      expect(screen.queryByText('private')).toBeNull()
      const failedAttempts = attempts.mock.calls.length
      expect(failedAttempts).toBeGreaterThan(0)
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
      expect(screen.getByRole('status')).not.toBeNull()
      expect(attempts).toHaveBeenCalledTimes(failedAttempts)
      owner.presentationLost()
      source = { kind: 'concealed' }
      mounted.unmount()
      const remounted = render(element())
      expect(screen.queryByRole('status')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
      expect(screen.queryByRole('status')).toBeNull()
      source = { kind: 'visible', text: '# private', revision: 0 }
      remounted.rerender(element())
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
      expect(screen.getByRole('status')).not.toBeNull()
      expect(attempts).toHaveBeenCalledTimes(failedAttempts)
      source = { kind: 'visible', text: '# changed', revision: 1 }
      owner.acceptedRevision(1)
      fail = false
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
      expect(screen.getByRole('heading', { name: 'changed' })).not.toBeNull()
      expect(screen.queryByRole('status')).toBeNull()
      const successfulAttempts = attempts.mock.calls.length
      fireEvent.click(screen.getByRole('button', { name: 'Unrelated update' }))
      expect(attempts).toHaveBeenCalledTimes(successfulAttempts)
    } finally {
      silence.mockRestore()
    }
  }
)
