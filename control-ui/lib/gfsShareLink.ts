import { GFS_SHARE_LINK_TIMEOUT_MS } from '@constants/gfsShareLink'
import { apiGet } from '@lib/api'
import type { GfsShareCopy } from './gfsShareLink.types'

function webLinkOf(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const webLink = (body as { webLink?: unknown }).webLink
  if (typeof webLink !== 'string') return null
  try {
    const { protocol } = new URL(webLink)
    return protocol === 'https:' || protocol === 'http:' ? webLink : null
  } catch {
    return null
  }
}

/**
 * The text "Copy link" should place on the clipboard for a gfs:// URI. Never
 * rejects: when control-api cannot mint a web link (no Profile UI base, a
 * rejected URI, an expired session, a network failure, a request slower than
 * GFS_SHARE_LINK_TIMEOUT_MS or an unexpected body) it falls back to the gfs://
 * ID, and `kind` says so, so the caller's toast never claims a link was copied
 * when it was not.
 */
export async function resolveGfsShareCopy(uri: string): Promise<GfsShareCopy> {
  try {
    const body = await apiGet(
      '/api/v1/gfs/links',
      { uri },
      { signal: AbortSignal.timeout(GFS_SHARE_LINK_TIMEOUT_MS) }
    )
    const webLink = webLinkOf(body)
    if (webLink) return { text: webLink, kind: 'web_link' }
  } catch {
    /* fall through to the gfs:// ID */
  }
  return { text: uri, kind: 'id' }
}
