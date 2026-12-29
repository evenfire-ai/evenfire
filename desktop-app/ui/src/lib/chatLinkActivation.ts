import { parseGfsResourceLink } from '@clerum/desktop-app-links'
import { type GfsPreviewResource, gfsResourceOpenTarget } from './gfsPreview'
import { EXTERNAL_LINK_SCHEMES, urlScheme } from './urlScheme'

type GfsNavigationResolution = Awaited<ReturnType<Window['clerum']['gfs']['resolveForNavigation']>>

export interface ChatLinkActivationDeps {
  beginUserNavigationIntent: () => number
  isNavigationIntentCurrent: (sequence: number) => boolean
  openPreviewSection: (preview: GfsPreviewResource) => void
  openFilesSection: (path: string | null) => void
  pushToast: (message: string, tone: 'error') => void
  resolveForNavigation: (uri: string) => Promise<GfsNavigationResolution>
  openUrl: (url: string) => Promise<void>
}

export type ChatLinkActivation = (href: string) => Promise<void>

export const CHAT_GFS_LINK_UNAVAILABLE_MESSAGE = 'Could not open this EvenDrive location'

/**
 * Routes a chat link the renderer already canonicalised. Never rejects: the
 * caller fires it from a click handler and has nothing to do with a failure.
 *
 * A `gfs://` href, and an http(s) EvenDrive share link that parses to a GFS
 * URI, open in-app; the share link resolves its canonical URI, not the href.
 * Any other http(s) or mailto href goes to the system browser or mail client.
 *
 * Deliberately no "is the chat still mounted" check: closing the chat while an
 * EvenDrive resolve is in flight still opens it, because the click was explicit
 * and nothing navigated since.
 */
export function createChatLinkActivation(deps: ChatLinkActivationDeps): ChatLinkActivation {
  return async href => {
    const scheme = urlScheme(href)
    const gfsTarget = scheme === 'gfs' ? href : sharedGfsLinkUri(scheme, href)
    if (gfsTarget !== null) {
      const sequence = deps.beginUserNavigationIntent()
      let resolution: GfsNavigationResolution
      try {
        resolution = await deps.resolveForNavigation(gfsTarget)
      } catch {
        // The bridge is specified never to reject; if it does, the user still
        // gets the same "could not open" feedback as any other failed resolve.
        resolution = { status: 'unavailable' }
      }
      if (!deps.isNavigationIntentCurrent(sequence)) return
      if (resolution.status === 'superseded') return
      if (resolution.status === 'unavailable') {
        deps.pushToast(CHAT_GFS_LINK_UNAVAILABLE_MESSAGE, 'error')
        return
      }
      const target = gfsResourceOpenTarget(resolution.resource)
      if (target.kind === 'preview') deps.openPreviewSection(target.preview)
      else deps.openFilesSection(target.gfsUri)
      return
    }
    if (scheme !== null && EXTERNAL_LINK_SCHEMES.has(scheme)) {
      deps.beginUserNavigationIntent()
      try {
        await deps.openUrl(href)
      } catch (error) {
        // The system browser or mail client failing to launch (or the bridge
        // being absent, which throws synchronously) has no in-app recovery, so
        // there is no toast. Only the error class is logged: main's message can
        // name the target, and a chat link may carry private paths or addresses.
        console.warn(
          '[chatLinkActivation] external link open failed:',
          error instanceof Error ? error.name : typeof error
        )
      }
    }
  }
}

export type ChatLinkClick = Readonly<{
  target: EventTarget | null
  currentTarget: Element
  detail: number
  preventDefault: () => void
}>

/** Opens a clicked link through the chat's link activation. */
export function activateClickedChatLink(event: ChatLinkClick, activate: ChatLinkActivation): void {
  // React already retargets a click on a Text node to its parent element.
  const anchor = (event.target as Element | null)?.closest?.('a')
  if (!anchor || !event.currentTarget.contains(anchor)) return
  // Any default navigation of the main document reloads the app and drops every tab.
  event.preventDefault()
  // The second click of a double click would open the external target again.
  // Keyboard activation (Enter) dispatches a click with detail 0.
  if (event.detail > 1) return
  void activate(anchor.getAttribute('href') ?? '')
}

/**
 * The GFS URI of an http(s) EvenDrive share link, or null. The link's origin is
 * deliberately not checked: following it in the browser ends in this same app,
 * so routing it there would only add a dialog and leak the URI to that host.
 */
function sharedGfsLinkUri(scheme: string | null, href: string): string | null {
  if (scheme !== 'http' && scheme !== 'https') return null
  return parseGfsResourceLink(href)?.uri ?? null
}
