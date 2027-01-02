# Profile UI

`profile-ui` is a Next.js frontend for Evenfire user profile access and invitation confirmation.

## Features

- Password login through `external-rest-api /api/v1/auth/password-login`
- Signed-in landing redirects from `/` to `/channels`, then to `/channels/telegram`
- Social channel connections and verification at `/channels/[network]` (`telegram`, `slack`, or `teams`), with account status and record actions
- Authenticated settings at `/settings` (redirects to `/settings/profile`) for editing your profile and changing your password; approval preferences and the plugin notification fallback control (off by default) live at `/settings/approval-channels`
- Compatibility redirects preserve existing `/settings/social` and `/settings/social/[network]` links; `/approval-channels` redirects to `/settings/approval-channels`
- Authenticated member invitation route at `/members/invite`, which posts to `external-rest-api /api/v1/members/invite`
- Invitation confirmation route at `/invitations/[token]`
- Desktop app authorization route at `/desktop-setup`
- Desktop app link handoff routes at `/open/apps/<namespace>/<name>` (shared app links) and `/open/files?uri=…` (shared EvenDrive links)

## Environment

See `.env.example`.

Important variables:

- `NEXT_PUBLIC_EXTERNAL_REST_API_BASE_URL`
- `NEXT_PUBLIC_PROFILE_DESKTOP_HANDOFF_ENABLED` (build-time; defaults to `false`)
- `EXTERNAL_REST_API_INTERNAL_URL` (server-side proxy target)

The Profile-to-Desktop environment handoff is disabled by default to protect older
Desktop clients from ambiguous REST-only links. Enable it only after the updated
Desktop consumer is released and operators have verified that older supported
clients are no longer in use. Image builds can set the repository variable
`PROFILE_DESKTOP_HANDOFF_ENABLED=true`; unset or `false` keeps the handoff disabled.
Changing this repository variable alone does not rebuild the Profile UI image.
The normal **Build & Publish** workflow builds Profile UI only when its source
paths change; dispatch that workflow with `build_all=true` to rebuild every
image when the variable was the only change. Production promotion reuses the
dev-built digest and does not rebuild, so create the desired digest before
promoting it.

Before enabling handoff, ensure Profile UI and Desktop use the same External
REST API endpoint, including the API path. Desktop rejects a link when the same
origin is already saved with a different API path.

## Local

```bash
cd profile-ui
npm install
EXTERNAL_REST_API_INTERNAL_URL=http://localhost:8091 npm run dev -- --port 3001
```

Invitation flow:

- an invite is created either by `control-ui` in `control-api`, or by an authenticated `profile-ui` user through `/members/invite`
- `control-ui` (or an authenticated `profile-ui` user via `/members/invite`) asks `external-rest-api` to create the invitation, which it does through `control-api`
- `profile-ui` loads `/invitations/[token]` without requiring profile login
- the invited user accepts the invitation through the unauthenticated invitation route
- after confirmation, `profile-ui` lets the invited user set their password before downloading Evenfire
- password setup sends the invitation token, email, invitation id, and password to `external-rest-api`; the temporary invitation session stays server-side

## Session

Every page of a browser shares one HttpOnly cookie. When a request gets a 401,
`lib/sessionCoordinator` asks `/me`, renews the session if its token expired, and
sends the request again once. Pages take turns with a Web Lock; without one (an old
browser, or plain HTTP) they still work, but no longer exclude each other. Send
session requests through `apiGet` and `apiSend`, never with a bare `fetch`.

`session-model/` checks the coordinator against a fake browser and server, with
random orders of clicks, answers and failures. `npm test` runs it with a fixed seed.
To explore others:

```bash
SESSION_MODEL_SEED=7 SESSION_MODEL_RUNS=6000 npx vitest run session-model
```

Some orders of events still lose something, such as a session or a click.
[`session-model/README.md`](session-model/README.md) lists them, with the way out of each.

## Deploy

profile-ui ships as part of the platform Kustomize bases — its manifest is
`deploy/base/profiles/profile-ui.yaml`, applied from the repo root via the
overlays (`make minikube-deploy-all`). There is no per-service `make deploy`.
