import type { OnBeforeRequestListenerDetails, Session } from 'electron'
import path from 'node:path'

/**
 * Renderer requests to `file://<host>/…` (spec 140 R15, decision table r4).
 *
 * The renderer is loaded from `file://` (`BrowserWindow.loadFile`), where CSP
 * `'self'` admits a `file:` URL on any host. On Windows such a URL is a UNC
 * path, so a stylesheet, image or script could make the app open an SMB
 * connection to an attacker host (leaking NTLM credentials and beaconing),
 * for example from untrusted Markdown or a diagram rendered in the renderer.
 *
 * The app's own bundle is loaded from a host-less `file:///…` URL for a local
 * install (its path may contain a bare `%`, such as `C:\Users\Ann%Lee\…`), or
 * from `file://server/share/…` when Windows runs it from a network share. The
 * guard therefore keys on the app root `R` (`app.getAppPath()`), resolved once
 * by `resolveFileHostAppRoot`, and decides with `shouldCancelFileHostRequest`:
 *
 * - D2 a `file:` URL that cannot be parsed: cancel.
 * - D3/D4 empty host: cancel only a UNC-shaped path, whose raw pathname starts
 *   with two separators (`/`, `\`, `%2F`, `%5C`); any other path is allowed,
 *   even with a malformed `%` escape (an escape that does not decode cannot be
 *   a separator).
 * - D5 a Windows drive written in the host position (`file://C:/…`): allow.
 * - D6 a host (including `localhost`, read as written) inside `R`: same host
 *   and a path equal to, or below, `R.pathPrefix`: allow. A local `R` has no
 *   host, so this grants nothing for a local install.
 * - D7 any other host: cancel.
 */

/** The app root as the guard compares it with request URLs. */
export type FileHostAppRoot = {
  /** UNC server of a network-share install; empty for a local install. */
  host: string
  /** URL-style path of the app root (`/share/app/…`), without a trailing `/`. */
  pathPrefix: string
  /** Windows paths compare without case. */
  caseInsensitive: boolean
}

// The authority between `file://` and the path, as written (backslashes count
// as slashes, as they do for the URL parser and on Windows).
const FILE_AUTHORITY = /^file:[\\/]{2}([^\\/?#]*)/i
// D4: a raw pathname that starts with two separators names a UNC share once it
// becomes a Windows file path. A separator may also be percent-encoded.
const UNC_SHAPED_PATHNAME = /^(?:[\\/]|%2f|%5c)(?:[\\/]|%2f|%5c)/i
// D5: `file://C:/…` writes a Windows drive where the host goes; the URL parser
// (and Chromium) read it as the local path `/C:/…`, not as a host.
const DRIVE_LETTER = /^[a-z][:|]$/i

/**
 * Resolves `app.getAppPath()` into the root the guard compares against. On
 * Windows a `\\server\share\…` (or `\\?\UNC\server\share\…`) path yields that
 * server as the host; every other path is local and yields no host.
 */
export function resolveFileHostAppRoot(
  appPath: string,
  platform: NodeJS.Platform = process.platform
): FileHostAppRoot {
  if (platform !== 'win32') {
    const normalized = path.posix.normalize(appPath).replace(/\/+$/, '')
    return { host: '', pathPrefix: normalized, caseInsensitive: false }
  }
  let normalized = path.win32.normalize(appPath)
  if (/^\\\\\?\\UNC\\/i.test(normalized)) normalized = `\\\\${normalized.slice(8)}`
  else if (normalized.startsWith('\\\\?\\')) normalized = normalized.slice(4)
  const segments = normalized.split('\\').filter(segment => segment !== '')
  if (normalized.startsWith('\\\\')) {
    const [server = '', ...rest] = segments
    return { host: server, pathPrefix: `/${rest.join('/')}`, caseInsensitive: true }
  }
  return { host: '', pathPrefix: `/${segments.join('/')}`, caseInsensitive: true }
}

function isInsideAppRoot(pathname: string, appRoot: FileHostAppRoot): boolean {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    decoded = pathname
  }
  const fold = (value: string) => (appRoot.caseInsensitive ? value.toLowerCase() : value)
  const candidate = fold(decoded.replace(/\\/g, '/'))
  const prefix = fold(appRoot.pathPrefix)
  // A dot segment could step out of the root once the path is resolved.
  if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(candidate)) return false
  return candidate === prefix || candidate.startsWith(`${prefix}/`)
}

/**
 * True when a `file:` request must be cancelled; see the decision table above.
 * Non-`file:` URLs are not this guard's concern and pass.
 */
export function shouldCancelFileHostRequest(url: string, appRoot: FileHostAppRoot): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    // D2: its target cannot be shown to be local. The caller cancels.
    return true
  }
  if (parsed.protocol !== 'file:') return false
  // The URL parser drops a `localhost` host for `file:`, so read it as written.
  const writtenAuthority = FILE_AUTHORITY.exec(url.trim())?.[1] ?? ''
  const host =
    parsed.host !== ''
      ? parsed.host
      : DRIVE_LETTER.test(writtenAuthority)
        ? '' // D5
        : writtenAuthority
  if (host === '') return UNC_SHAPED_PATHNAME.test(parsed.pathname) // D3 / D4
  // D6: the app's own directory on its own server; D7: everything else.
  const sameHost = appRoot.host !== '' && host.toLowerCase() === appRoot.host.toLowerCase()
  return !(sameHost && isInsideAppRoot(parsed.pathname, appRoot))
}

/** The `file:` URLs the guard is registered for. */
export const FILE_HOST_REQUEST_FILTER = { urls: ['file://*/*'] }

/**
 * Cancels every `file:` request on `session` that `shouldCancelFileHostRequest`
 * rejects, with `appPath` (`app.getAppPath()`) resolved once as the app root.
 * Electron keeps one `onBeforeRequest` listener per session, so this must
 * remain the only one registered on that session.
 */
export function installFileHostRequestGuard(
  session: Pick<Session, 'webRequest'>,
  appPath: string,
  onCancel?: (details: OnBeforeRequestListenerDetails) => void
): void {
  const appRoot = resolveFileHostAppRoot(appPath)
  session.webRequest.onBeforeRequest(FILE_HOST_REQUEST_FILTER, (details, callback) => {
    const cancel = shouldCancelFileHostRequest(details.url, appRoot)
    if (cancel) onCancel?.(details)
    callback({ cancel })
  })
}
