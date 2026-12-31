# Control UI

Admin dashboard for the control plane. A Next.js (App Router) React app that manages agents, connectors, plugins, files, the marketplace, users/teams, cost, and secrets through `control-api`.

## How It Works

- The browser only talks to same-origin paths: all API calls of the pages go to `/control-api/*` (base overridable via `NEXT_PUBLIC_CONTROL_API_BASE_URL`).
- A Next.js route handler (`app/control-api/[...path]/route.ts`) proxies those requests server-side to `CONTROL_API_INTERNAL_URL` (default `http://127.0.0.1:8090`), stripping hop-by-hop headers. Requests other than GET and HEAD get an upstream timeout set by `CONTROL_API_PROXY_TIMEOUT_MS` (default 300 s); GFS upload-v2 part requests use `CONTROL_UI_GFS_UPLOAD_PROXY_TIMEOUT_MS` (default 600 s).
- Dashboard pages redirect unauthenticated visitors to the login page — most via `<AuthGate>` (`components/AuthGate`), either directly or through a section shell (e.g. `/cost/*` via `CostShell`); the rest use an equivalent `useAuth` redirect.

## Authentication

Control UI requires an admin login — it is not an open dashboard.

- The root page (`app/page.tsx`) is a login form for a username, or with [unified accounts](../docs/deploy/unified-accounts.md) an address, and a password, with a forgot-password flow. It first asks control-api which accounts administrators have (`lib/hooks/useIdentityCapabilities.ts`). While control-api cannot say it, or does not answer, there is a message and no form.
- Login posts to control-api `POST /api/v1/admin/auth/login`; the session is a signed admin JWT stored in an HttpOnly cookie set by control-api (`components/AuthContext.tsx`, `lib/api.ts`).
- Without unified accounts, control-api seeds a bootstrap admin from `CONTROL_API_ADMIN_BOOTSTRAP_USERNAME` / `CONTROL_API_ADMIN_BOOTSTRAP_PASSWORD_HASH` and locks an account after repeated failed logins (`CONTROL_API_ADMIN_AUTH_MAX_FAILURES`, default 5, for `CONTROL_API_ADMIN_AUTH_LOCK_MINUTES`, default 15).
- With unified accounts and no administrator yet, the root page is the first setup (`components/FirstSetup`): address, name and password of the first administrator. **Whoever opens it first becomes the administrator**, see [First setup with unified accounts](../docs/deploy/production.md#first-setup-with-unified-accounts).
- With unified accounts, administrators type the address and the password of their member account into the same form, and the limits of the member sign-in apply instead. The forgot-password flow then sends the password reset of the member account, whose link opens Profile UI. They can also sign in through the identity provider: `components/ProviderSignIn` shows the button when control-api says that it is ready, and `app/api/oidc/start` and `app/api/oidc/callback` are the browser side of the flow (`lib/oidcFlow.ts`). Whatever ends without a session returns to the sign-in page with a code from `app/constants/oidcSignIn.ts`, which has the text for it. Only a request that can work when the page is loaded again has a page of its own. See [Administrators of Control UI](../control-api/README.md#administrators-of-control-ui).
- The only other unauthenticated routes are the public token flows — admin invitations, password resets, and email confirmations (`/admin-invitations/[token]`, `/admin-password-resets/[token]`, `/admin-email-confirmations/[token]`); the invitation and password-reset form posts are CSRF-protected with an HMAC token (`lib/controlAdminCsrf.ts`) — email confirmation has no form post. With unified accounts the invitation asks for a name instead of a username and has no part for the Desktop App (`components/AdministratorInvitation`). `/control-admin-onboarding` is public too: the link in the mail to somebody who became an administrator. It checks nothing, takes its token out of the address and leads to a page that explains the sign-in, the same for everybody.

## Sections

Sidebar destinations map to the public routes in `app/constants/routes.ts` (`components/Sidebar/constants.tsx`). Several public routes are rewrites onto older physical `app/` folders (for example `/agents` → `app/hosts`, `/connectors` → `app/mcp-servers`, `/agent-files` → `app/shared-filesystems`); see `next.config.js`.

| Sidebar label         | Public route                                                                           | Contents                                                                                                                   |
| --------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Users & Teams         | `/users-and-teams/users`                                                               | Users, teams (admin / inviter / member roles), and administrators                                                          |
| Agents                | `/agents`                                                                              | Agent (Host) list with a Stateful/Stateless type, detail tabs, guided creation wizard; creates a private Context per agent |
| Marketplace           | `/marketplace`                                                                         | Catalog plus the org tab `/marketplace/org` (entries, credentials, connection), formerly Publisher                         |
| Installed Connectors  | `/connectors`                                                                          | MCP servers: list, create (incl. remote/OAuth), edit, credentials, egress policy                                           |
| Installed Plugins     | `/plugins`                                                                             | Installed plugins by namespace/name: editor, secrets, integrations, runs                                                   |
| Installed Guardrails  | `/guardrails`                                                                          | Installed guardrail hooks (`LlmHook`) and their install editor                                                             |
| Files                 | `/agent-files`                                                                         | Shared filesystem resources                                                                                                |
| Files › EvenDrive     | `/global-file-system`                                                                  | Global File System browser and grant delegation                                                                            |
| Files › Agent Outputs | `/agent-outputs/recipe-artifacts`                                                      | Generated outputs                                                                                                          |
| External Channels     | `/external-channels`                                                                   | Communication channel resources                                                                                            |
| LLM Models            | `/llm-models`                                                                          | Model allowlist catalog and discovery review                                                                               |
| Secrets               | `/secrets/llm`                                                                         | Secrets by scope, LLM subscriptions, recipe secrets (values are write-only from the UI)                                    |
| Cost & Usage          | `/cost-and-usage/usage`, `/cost-and-usage/llm-prices`, `/cost-and-usage/token-budgets` | Token usage dashboard, model prices, token budgets                                                                         |
| Settings              | `/settings/ui`                                                                         | Control settings panel                                                                                                     |

**Settings** is a footer menu, not a direct link. It contains **Settings** (`/settings/ui`) and **Logout**.

Routes not in the sidebar: `/users-and-teams/admins/new` (invite a control admin or, with unified accounts, make a member an administrator; `/control-admins/new` redirects there), `/plugins/sdk` (SDK grants and invocation search), `/traces/*` (hidden Traces section), and the public token flows listed above. Legacy paths such as `/cost/*`, `/registry`, `/publisher/*`, `/mcp-servers`, `/hosts` and `/contexts` redirect to their current locations (`next.config.js`, `components/LegacyContextRedirect`).

## Notable Features

- **UsageDashboard** (`components/UsageDashboard`) — recharts stacked-area chart of input/output tokens over time, with breakdowns including team, model, agent (host), and desktop user (8 group-by dimensions in all — also recipe, provider, LLM secret, and source kind).
- **LlmPriceTable / TokenBudgetTable** — per-1M-token model prices (input, output, cache read/write) and token budgets with scope and progress. Budgets are cost control, not a security boundary.
- **RegistryCatalog** (`components/RegistryCatalog.tsx`) — marketplace entries with trust levels (high/mid/low), a guided install flow, and org-scoped publish API keys (create/reveal/revoke) under `/registry/keys`.
- **HostApprovalsTab** (`components/HostApprovalsTab`) — the agent page's Approvals tab: read views of the approval settings, the "Set to Manual now" off switch, and a banner for manifest-managed agents. It embeds **HostApprovalSection** (`components/HostApprovalSection`), the per-tool editor (Default/Required/Skip) for a host's native tools, which confirms every change that loosens approval before it saves.
- **EgressEditor** (`components/EgressEditor.tsx`) — egress policy editor with closed-by-default, exact-host, exact-CIDR/IP, and public-web modes; private, metadata, link-local, and reserved IPv4 ranges are rejected (`lib/egressModel.ts`).

## Configuration

| Variable                                    | Explanation                                                                       | Canonical example                                         |
| ------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `CONTROL_API_INTERNAL_URL`                  | Server-side proxy target for `/control-api/*` requests.                           | `http://control-api.control-plane.svc.cluster.local:8090` |
| `CONTROL_UI_PUBLIC_TOKEN_CSRF_SECRET`       | HMAC secret for CSRF tokens on public token pages (invitations, password resets). | random string (set via `control-ui-secrets`)              |
| `NEXT_PUBLIC_CONTROL_API_BASE_URL`          | Browser-side API base path; defaults to the same-origin `/control-api` proxy.     | `/control-api`                                            |
| `NEXT_PUBLIC_CLERUM_ENABLE_LOCAL_TEMPLATES` | Shows local recipe templates in the recipe editor.                                | `true`                                                    |
| `PORT`                                      | Inert — the Docker `CMD` runs `next start -p 3000`, and `-p` overrides `PORT`.    | `3000`                                                    |

## Ports

- `3000` — Next.js HTTP server (the Docker `CMD` runs `next start -p 3000` with `node`; the in-cluster Service exposes the same port).

## Local Development

```bash
cd control-ui
npm install
npm run dev          # needs CONTROL_API_INTERNAL_URL pointing at a control-api
```

Or from the repository root, `npm run web` (→ `make local-web`) port-forwards `control-api` to `localhost:8090`, waits for it to become healthy, then starts the UI with `CONTROL_API_INTERNAL_URL=http://localhost:8090`.

### npm scripts

| Script       | Command                                       |
| ------------ | --------------------------------------------- |
| `dev`        | `NEXT_IGNORE_INCORRECT_LOCKFILE=1 next dev`   |
| `build`      | `NEXT_IGNORE_INCORRECT_LOCKFILE=1 next build` |
| `start`      | `next start -p 3000`                          |
| `test`       | `vitest run`                                  |
| `test:watch` | `vitest`                                      |

## Testing

- **Unit/component tests**: 77 Vitest files (jsdom + Testing Library) — 54 under `components/__tests__/`, 21 under `lib/__tests__/`, 2 under `lib/hooks/__tests__/` — `npm test`.
- **End-to-end tests**: 25 Playwright specs under `e2e/` (`npx playwright test`), covering operator journeys such as registry install, approval flows, GFS, and workflow runs against a running cluster (`CONTROL_UI_URL` sets the base URL).

## Deploy

```bash
cd control-ui
make docker-push     # build + push the image
```

Kubernetes manifests live in `deploy/base/control-plane/control-ui.yaml` (namespace `control-plane`); in-cluster service URL: `http://control-ui.control-plane.svc.cluster.local:3000`.
