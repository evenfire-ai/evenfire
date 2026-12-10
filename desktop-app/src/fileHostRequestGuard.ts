import type { OnBeforeRequestListenerDetails, Session } from 'electron'

/**
 * Renderer requests to `file://<host>/…` (spec 140 R15).
 *
 * The renderer is loaded from `file://` (`BrowserWindow.loadFile`), where CSP
 * `'self'` admits a `file:` URL on any host. On Windows such a URL is a UNC
 * path, so a stylesheet, image or script could make the app open an SMB
 * connection to an attacker host (leaking NTLM credentials and beaconing),
 * for example from untrusted Markdown or a diagram rendered in the renderer.
 * The app bundle itself is always loaded from a host-less `file:///…` URL.
 *
 * `shouldCancelFileHostRequest` decides; `installFileHostRequestGuard` applies
 * it to a session's `webRequest` before anything is loaded into that session.
 */

// The authority between `file://` and the path, as written (backslashes count
// as slashes, as they do for the URL parser and on Windows).
const FILE_AUTHORITY = /^file:[\\/]{2}([^\\/?#]*)/i
// A path that names a UNC share once it becomes a Windows file path.
const UNC_PATH = /^[\\/]{2}/
// `file://C:/…` writes a Windows drive where the host goes; the URL parser (and
// Chromium) read it as the local path `/C:/…`, not as a host.
const DRIVE_LETTER = /^[a-z][:|]$/i

/**
 * True when a `file:` request must be cancelled: it names a host (including
 * `localhost`, which is also UNC/SMB on Windows), its path is itself a UNC
 * path (`file:////host/share`), or it cannot be parsed (an unparseable URL
 * cannot be proven to stay on the local disk, so it fails closed). Every other
 * `file:` URL, such as the app bundle's `file:///…`, passes. Non-`file:` URLs
 * are not this guard's concern and pass.
 */
export function shouldCancelFileHostRequest(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    // Fails closed: see above. The caller cancels; nothing else is dropped.
    return true
  }
  if (parsed.protocol !== 'file:') return false
  // The URL parser drops a `localhost` host for `file:`, so read it as written.
  const writtenAuthority = FILE_AUTHORITY.exec(url.trim())?.[1] ?? ''
  if (parsed.host !== '') return true
  if (writtenAuthority !== '' && !DRIVE_LETTER.test(writtenAuthority)) return true
  let path: string
  try {
    path = decodeURIComponent(parsed.pathname)
  } catch {
    return true
  }
  return UNC_PATH.test(parsed.pathname) || UNC_PATH.test(path)
}

/** The `file:` URLs the guard is registered for. */
export const FILE_HOST_REQUEST_FILTER = { urls: ['file://*/*'] }

/**
 * Cancels every `file:` request on `session` that `shouldCancelFileHostRequest`
 * rejects. Electron keeps one `onBeforeRequest` listener per session, so this
 * must remain the only one registered on that session.
 */
export function installFileHostRequestGuard(
  session: Pick<Session, 'webRequest'>,
  onCancel?: (details: OnBeforeRequestListenerDetails) => void
): void {
  session.webRequest.onBeforeRequest(FILE_HOST_REQUEST_FILTER, (details, callback) => {
    const cancel = shouldCancelFileHostRequest(details.url)
    if (cancel) onCancel?.(details)
    callback({ cancel })
  })
}
