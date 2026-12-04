// "Copy link" waits on this request before the clipboard holds anything, and
// browsers without ClipboardItem lose the click's user activation after a few
// seconds, so a slow control-api falls back to the gfs:// ID well before that.
export const GFS_SHARE_LINK_TIMEOUT_MS = 3000
