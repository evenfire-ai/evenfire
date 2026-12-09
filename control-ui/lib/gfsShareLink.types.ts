/** What "Copy link" put on the clipboard: the shareable web link, or the bare
 *  gfs:// ID when no web link could be obtained. */
export type GfsShareCopyKind = 'web_link' | 'id'

export type GfsShareCopy = {
  text: string
  kind: GfsShareCopyKind
}
