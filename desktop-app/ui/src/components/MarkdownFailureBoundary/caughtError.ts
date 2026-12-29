import type { RootOptions } from 'react-dom/client'
import { MarkdownFailureBoundary } from './index'

/** Preserve React's ordinary caught-error reporting for unrelated boundaries. */
export const reportCaughtRendererError: NonNullable<RootOptions['onCaughtError']> = (
  error,
  info
) => {
  if (info.errorBoundary instanceof MarkdownFailureBoundary) return
  // This is React's production default for other caught errors.
  console.error(error)
}
