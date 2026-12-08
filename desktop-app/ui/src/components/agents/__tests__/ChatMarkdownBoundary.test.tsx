// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { ChatBodyFailureOwner } from '../../../lib/chatBodyFailure'
import { ChatMarkdownBoundary } from '../ChatMarkdownBoundary'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('does not project an old failed status after a newer source commits', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const owner = new ChatBodyFailureOwner(() => true)
  const Broken = () => {
    throw new Error('fixture failure')
  }
  const tree = (successor: boolean) => (
    <>
      <ChatMarkdownBoundary owner={owner} messageId="message" source="old">
        <Broken />
      </ChatMarkdownBoundary>
      {successor && (
        <ChatMarkdownBoundary owner={owner} messageId="message" source="new">
          <p>new source</p>
        </ChatMarkdownBoundary>
      )}
    </>
  )
  const view = render(tree(false))
  expect(screen.getByRole('status')).toBeTruthy()
  view.rerender(tree(true))
  expect(screen.getByText('new source')).toBeTruthy()
  expect(screen.queryByRole('status')).toBeNull()
})
