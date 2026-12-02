import { DesktopLoginPanel } from '@components/DesktopLoginPanel'

/**
 * `PROFILE_ROUTES.desktopLogin`, which Evenfire Desktop opens as
 * `/desktop-login#challenge=…&state=…`. The values arrive only in the fragment, never in the
 * query, so this page reads no `searchParams`. The panel reads them in the browser, removes them
 * from the address bar, and keeps a copy in the tab's history entry for a reload or a Back.
 */
export default function DesktopLoginPage() {
  return <DesktopLoginPanel />
}
