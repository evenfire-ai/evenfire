/**
 * The panel takes nothing: it reads its values in the browser, from the page's fragment or, after a
 * reload or a Back, from the copy it kept in this tab's history entry.
 */
export type DesktopLoginPanelProps = Record<string, never>

/**
 * What the panel shows. `loading` is the first render, on the server and in the browser, before
 * the values are read. `invalid` is a fragment or kept copy the package parser refuses, or no
 * values at all; `unavailable` is valid values with no provider label (member sign-in off, or the
 * configuration unreachable).
 */
export type DesktopLoginView =
  | { kind: 'loading' }
  | { kind: 'invalid' }
  | { kind: 'unavailable' }
  | { kind: 'ready'; challenge: string; state: string; label: string }
