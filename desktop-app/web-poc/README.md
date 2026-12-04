# Unified local Web App / Admin Console POC

This worktree serves the desktop renderer and the actual local Next.js control-ui
on one origin. Settings → Admin Console opens `/console` in the same tab.
The console's Open app link returns to `/app`. Admin login remains independent.
No backend deploys or migrations are needed.

## Run against Dev

Use Node 24. Install `control-ui` dependencies using `UV_USE_IO_URING=0 npm ci`.
From `desktop-app`, run `UV_USE_IO_URING=0 npm run build:web-poc`.

Keep this localhost-only API tunnel running in another terminal (GCP auth required):

```bash
kubectl --context=dev -n control-plane port-forward --address=127.0.0.1 svc/control-api 18890:8090
```

Then from `desktop-app`:

```bash
EVENFIRE_REST_API_URL=https://api.dev.evenfire.ai \
WEB_POC_DEV_CONTROL_API_URL=http://127.0.0.1:18890 \
UV_USE_IO_URING=0 npm run start:web-poc
```

The fixed testing address is http://localhost:8888/.
Admin Console is http://localhost:8888/console and Web App is
http://localhost:8888/app. The unified server replaces the old POC at 8888;
18888 was temporary and is no longer used.
The launcher starts both servers and stops both on Ctrl+C. Console port defaults
to 18889 (`WEB_POC_CONSOLE_PORT` overrides it).

The environment selected in the web app determines the admin upstream.
Dev uses `WEB_POC_DEV_CONTROL_API_URL`; Prod uses a separate
`WEB_POC_PROD_CONTROL_API_URL`. Without an override, the corresponding
`https://app.<environment>.evenfire.ai/control-api` is used. Public Dev is
currently protected by Cloudflare Access, so the authorized Dev tunnel is
needed here. Prod is not tested. An environment switch never reuses the other
environment's admin cookie.

Only the admin session cookie is forwarded to the admin backend; the member
BFF cookie stays local. Admin cookies retain HttpOnly/SameSite and are renamed
by environment. Domain and Secure attributes are adapted for this loopback HTTP
experiment. This is local POC plumbing, not production deployment configuration.
Cross-origin browser admin requests are rejected.

## Validation

`WEB_POC_SMOKE_PORT=18892 node web-poc/test-e2e-smoke.mjs` runs the existing
seven hermetic login/chat checks without colliding with the running POC.
The frontend build passed. The real Dev `/admin/auth/me` route returns 401
before login. Both the local console login form and the return-to-app login
form were checked in the browser. Authenticated admin operation remains for
the user to verify with their own admin credentials.

## EvenDrive completion in the POC

Implemented the desktop-compatible permission/ACL contract (including
`held`, `canDelegate`, `grantableBits`, `canCreateShare`); file previews and
single-file downloads via the canonical GFS client; real grant/share lists,
create/revoke operations; and the canonical GFS watcher bridged to browser SSE.
Backend permissions remain authoritative. Failures are surfaced rather than
replaced with empty lists. File links copied from the POC target the local
`/app?gfs=...` route and resolve under the signed-in member's authority.

The local buffered download endpoint enforces a 100 MiB ceiling (previews can
request smaller limits). Folder ZIP downloads and rename/move remain outside this milestone. Sharing mutations are checked against the
hermetic backend rather than applied to shared Dev data.

Validation: expanded `test-e2e-smoke.mjs` covers permission contracts, denied
access, preview/download bytes, bounds, grant/share calls, session/CSRF checks,
and watch SSE cleanup alongside all seven chat checks. The canonical watch
scenario suite passes 63 tests. Live authenticated read verification passed with explicitly approved Dev credentials.

## Browser upload, delete, and agent-sharing follow-up

The POC now returns fresh canonical agent records including `gfsSubject` rather
than rebuilding a lossy agent catalog. File deletion uses the canonical GFS
client and preserves the UI's `ifMatch` version check.

Browser Files are retained behind opaque handles in the browser adapter. The
selected bytes stream to a private local staging file, then the BFF runs the
existing `DesktopGfsUploadJob` (Upload v2 indexed parts, checksums, progress,
pause/resume/cancel) with an authentication/environment fence. No arbitrary
filesystem path is accepted from the browser. Temporary source files are
removed on terminal completion, cancellation, logout, and server shutdown;
abandoned sources expire after 30 minutes. The local POC admits at most two
active/staging uploads. The writer's advertised product size limit remains
authoritative under the protocol's 1 GiB ceiling. File uploads do not survive
a BFF restart. File replacement uses the same browser-source transport.

Validation includes a real browser `File` passed through the actual bundled
bridge to the mock backend, multipart byte integrity, agent host grant targets,
and version-checked deletion. All 49 canonical upload tests pass. Read-only
Dev verification found six canonical agent targets and successfully loaded
file previews/downloads and grants/shares. Mutating checks use hermetic mock
data; no existing Dev file or access entry was changed during verification.
