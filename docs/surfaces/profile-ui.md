# Profile UI

Profile UI is a Next.js frontend for invited-member profile access and
invitation confirmation, on port 3001. It talks to exactly one backend
service — `external-rest-api` — and never reaches `control-api` or
`rpc-proxy`. Browser calls are same-origin (`/external-rest-api/*`, rewritten
by `next.config.js` to `EXTERNAL_REST_API_INTERNAL_URL`). Unlike the other
two surfaces, this one is deliberately small: its only job is to get a
person from "invited" to running the [Desktop App](desktop-app.md). See [UI
Surfaces](README.md) for how the three consoles divide the platform.

## The invitation flow

1. **An invite is created** — either by an admin in the [Control
   UI](control-ui.md) (through `control-api`), or by an authenticated
   Profile UI member at `/members/invite` (hidden for an administrator, who
   manages teams in Control UI), which posts to `external-rest-api
POST /api/v1/members/invite`.
2. **The invitation email reaches the invitee** — sent by evenfire's shared
   registration hub in [hosted
   mode](../how-to/member-invitations-self-hosted.md), or by your own
   `member-registration-service` in remote mode. In hosted mode the emailed
   link is not a direct link to Profile UI: it goes to a
   `registration.evenfire.ai/i/<token>` interstitial that names the
   destination domain and requires one click to continue — see [what your
   invitees
   see](../how-to/member-invitations-self-hosted.md#what-your-invitees-see) —
   before landing on the route below.
3. **The invited person opens `/invitations/[token]`** — no Profile UI login
   required. The page loads the invitation preview from `external-rest-api
GET /api/v1/invitations/token/:token` before it renders.
4. **They accept it**, then **set a password** on the same screen: the
   invitation token, email, invitation id, and new password all go to
   `external-rest-api POST /api/v1/invitations/password`. Acceptance issues the
   invitation session as an HttpOnly cookie; setting the password revokes that
   session, clears the cookie and answers with `reauthenticationRequired: true`.
   Profile UI then shows a password-updated screen with no session and a link to
   the ordinary login. Password reset (`POST
/api/v1/invitations/password-reset`) follows the same post-password
   contract. Member sign-in (OIDC) is off by default
   ([OIDC member sign-in](../../control-api/README.md#oidc-member-sign-in-unreleased)).
   When it is on, the page offers **Continue with …** above the other actions,
   never beside the password form and not on a password reset whose preview
   loaded. On the acceptance panel that button is the primary, full-width
   action, and **Accept invitation** is the full-width secondary button under
   it. Without the provider, **Accept invitation** stays the primary action.
   When the preview could not load, the link's purpose is unknown, so a
   reset link shows the button too; control-api then starts that sign-in without
   the invitation, because only a pending member invitation is carried into a
   sign-in. The button posts the invitation token to `/api/oidc/start`, which
   starts the provider sign-in with it, or without it if it is malformed.
   An administrator who accepts an invitation gets no session and cannot set a
   password with it. The page then says that the teams were added, and leads to the
   sign-in: see
   [Administrators of Control UI](../../control-api/README.md#administrators-of-control-ui).
5. **The person signs in with the new password** and lands on the profile home.
   Profile UI offers a Download Evenfire link — not an automatic handoff. The
   member installs the [Desktop App](desktop-app.md) themselves and completes
   step 6 from there.
6. **The Desktop App completes the handoff later**, from its own sign-in
   screen: entering the invited email there makes the Desktop App look up
   the invitation profile and open Profile UI's `/desktop-setup?email=...`
   in the system browser. The member's signed-in Profile UI session is the
   authority: Profile UI requests a short-lived authorization token for it
   (`external-rest-api POST /api/v1/invitations/desktop-authorization`, which
   takes no password) and hands it back to the installed app through the
   `evenfire://desktop-setup` deep link.
7. **With member sign-in (OIDC) on, the Desktop App can sign in through the
   browser instead.** It opens Profile UI's
   `/desktop-login#challenge=…&state=…`; the values travel only in the URL
   fragment, which the browser never sends to a server. The page removes them
   from the address bar once it has read them, and keeps them in that tab's
   history entry so a reload or Back still works. The member presses the page's
   "Continue with …" button and signs in at the configured provider, and
   Profile UI returns the result to the app through the
   `evenfire://desktop-login` deep link. This sign-in neither uses an existing
   Profile UI session nor creates one.

Steps 1–4 above don't need a deployed sibling service for this: self-hosted
control-api can send the invitation email and validate the token itself via
evenfire's shared registration hub — see [Member invitations on
self-hosted](../how-to/member-invitations-self-hosted.md) (hosted mode). Step
6's lookup and completion still depend on `member-registration-service`,
which is **not in this repository** — see the Desktop App page's
[`member-registration-service` gap](desktop-app.md#the-member-registration-service-gap)
for what breaks without it.

## Routes

- `/` — password login when signed out; signed-in users redirect to `/channels`,
  then `/channels/telegram`.
- `/channels/[network]` — Social channels and provider connect/verification
  for Telegram, Slack, and Teams.
- `/settings` → `/settings/profile`; `/settings/approval-channels` — preferred
  approval-channel settings, and the plugin notification fallback control
  (**Also send plugin notifications to my external channel**), which is off by
  default. The **Approval channels** tab is shown only when the user has at least
  one approval channel target; without one, the page redirects to
  `/settings/profile` and the Desktop App setting is the only way to turn the
  fallback on.
- `/members`, `/members/[userId]`, and `/members/invite` — team membership
  management.
- `/connected-accounts` — linked-account preferences.
- Legacy `/settings/social` → `/channels`, `/settings/social/[network]` →
  `/channels/[network]`, and `/approval-channels` → `/settings/approval-channels`
  remain compatibility redirects for existing bookmarks and delivered links.
- `/invitations/[token]` and `/forgot-password` — reachable without a
  session.
- `/desktop-setup` — the Desktop App handoff, above.
- `/open/apps/<namespace>/<name>` and `/open/files?uri=…` — browser landing
  pages for shared app and EvenDrive links; they hand the link to the Desktop
  App as `evenfire://app/…` or `evenfire://files?uri=…`.
- `/desktop-login` — the Desktop App's browser sign-in (step 7 above),
  reachable without a session.

## Sign-out

If the server does not confirm a sign-out (a 404 during a rollout window, a 503,
or a network failure), Profile UI stops using the session cookie until the next
successful sign-in, a confirmed sign-out, or an accepted password reset, and
tells the member.

## Deploy

Profile UI ships in the platform Kustomize bases —
`deploy/base/profiles/profile-ui.yaml`, a single-replica Deployment on port
3001 in the `profiles` namespace — applied from the repo root via the
overlays (`make minikube-deploy-all`). There is no per-service
`make deploy`.

```bash
make install-all && npm --prefix control-ui install
npm run ui    # Control UI, Desktop App, and Profile UI together
```

## Next

- [UI Surfaces](README.md) — the persona matrix across all three consoles
- [Control UI](control-ui.md) — the admin console
- [Desktop App](desktop-app.md) — the end-user client
- [Desktop setup & updates](../how-to/desktop-setup-and-updates.md) — environments and the update flow after handoff
