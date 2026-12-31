# Control UI

Control UI is a Next.js (App Router) admin console for evenfire's control
plane. It talks to exactly one backend service — `control-api`, reached
through a single same-origin API base (`control-ui/lib/api.ts`) — and never
calls `external-rest-api` or `rpc-proxy` directly. Every screen writes a real
`clerum.io` custom resource or a control-api-owned record; the declarative
substrate is never bypassed, the console is only a front end for it. This is
an **admin** surface behind an admin login, not an open dashboard and not the
end-user surface — that is the [Desktop App](desktop-app.md). See
[UI Surfaces](README.md) for how the three consoles divide the platform.

## The governance loop

One operator can eyeball a handful of agents by hand. Past that, judgment
stops scaling: someone has to see what the fleet is spending, cap what it is
allowed to spend, gate what a tool call can do without asking a human, limit
where an agent's network calls can go, and control what gets installed onto
the fleet in the first place — before any of that becomes an incident.
Control UI is that loop, and it is the only place in the platform where all
five steps live together.

1. **See it** — `UsageDashboard` (`components/UsageDashboard`), at
   `/cost-and-usage/usage`. A stacked-area chart of input/output tokens over time, with
   **8 group-by dimensions**: team, model, agent (host), desktop user, recipe,
   provider, LLM secret, and source kind
   (`components/UsageDashboard/types.ts`). The desktop-user dimension is what
   makes per-person attribution possible — no other surface in the platform
   can answer "whose usage is this."

   ![Control UI usage dashboard: stacked-area token usage over time, grouped by agent](../assets/control-ui-usage-dashboard.webp)
   _Dev cluster, demo tenant._

2. **Cap it** — `TokenBudgetTable` (`/cost-and-usage/token-budgets`) and
   `LlmPriceTable` (`/cost-and-usage/llm-prices`): per-1M-token model prices (input,
   output, cache read/write) and budgets with a scope, a period, and a
   progress bar against the limit. Budgets are cost control and are **not** a
   security boundary. A budget can be set to `warn` (observation only, never
   denies) or `block` (denies new tasks once over the limit). The cross-service
   call is fail-open: if mcp-host cannot reach control-api's budget check — a
   timeout, a transport error, a non-200 — the task is waved through rather
   than stopped (`mcp-host/src/budget/budgetClient.ts`). Inside control-api the
   choice is the opposite and deliberate: a `block` budget whose spend cannot
   be computed denies the task (`budget_eval_error`) rather than silently
   bypass the cap (`control-api/src/services/budgets/check.ts`), while a `warn`
   budget that errors is skipped entirely. For the operator walkthrough —
   enabling budgets, scoping one, and reading a `block` vs `warn` decision — see
   [Track usage & set budgets](../how-to/token-budgets-and-usage.md).

3. **Gate it** — the **Approvals** tab of the agent page
   (`components/HostApprovalsTab`, route `/agents/<name>/approval-settings`).
   It reads every approval setting of the agent (highest mode, shell judge,
   channel switches, approver policy, per-tool overrides) and has a
   **Set to Manual now** button that lowers the ceiling. Its per-tool
   editor, `HostApprovalSection` (`components/HostApprovalSection`), has three
   settings — **Default / Required / Skip** — and a confirmation dialog that
   lists every change that loosens approval (for example, setting
   `shell_exec` or `http_request` to Skip). A manifest-managed agent shows a
   banner. How it saves and what the off switch does not stop:
   [Option C](../how-to/configure-approvals.md#option-c--the-control-ui).
   MCP tools require approval in `manual` and `auto` sessions and run without a
   card at `allow_all`. A native tool set to Required adds no approval step to a
   Telegram, Slack or Teams session at `allow_all`, the mode those sessions run
   at unless the Host ceiling or the channel cap is lower. Native tools carry
   per-tool overrides, and the safe default per native tool
   is baked into `mcp-host`. Of the always-on native tools the
   editor lists, only `http_request` and `shell_exec` default to Required and
   the rest to Skip; conditionally-registered tools carry their own defaults
   (`cron_manage`, `git_read` and the desktop `browser_open` /
   `browser_navigate` tools also default to Required, and `git_read` also asks
   whenever `shell_exec` or `file_read` is Required; `cron_manage` and
   `workflow_trigger` show as "Default (varies)" because their default depends
   on context). See
   [Configure approvals](../how-to/configure-approvals.md).

   ![Control UI Approvals tab of an agent: Set to Manual now, the approval modes with the highest mode and the channels that may run above Manual, who can run above Manual from a channel, and per-tool overrides with http_request set to Skip and shell_exec Required](../assets/control-ui-approvals-tab.webp)
   _Local cluster, demo agent._

4. **Constrain it** — `EgressEditor` (`components/EgressEditor.tsx`, model in
   `lib/egressModel.ts`): closed-by-default, exact-host, exact-CIDR/IP (where
   enabled — connector creation, connector edit, and registry install expose
   it; recipe and publish flows do not), and public-web modes. Private, metadata,
   link-local, documentation, multicast, and reserved IPv4 ranges are
   rejected outright. This is port/CIDR egress with documented FQDN
   limits — do not read it as per-domain allowlisting for arbitrary SaaS
   APIs; an allowed domain is an exact public DNS hostname, not a wildcard or
   URL.

   ![Control UI EgressEditor on the Edit Connector page: exact-host mode with allowed domain api.airtable.com, allowed ports, and an egress summary capped at a maximum of 20](../assets/control-ui-egress-editor.webp)
   _Dev cluster, demo tenant._

5. **Govern what gets installed** — `RegistryCatalog`
   (`components/RegistryCatalog.tsx`), under **Marketplace** (`/marketplace`):
   entries (connectors, plugins, guardrails) with trust levels
   (high / mid / low) and a guided install flow, plus org-scoped publish API
   keys (create / reveal / revoke) at `/marketplace/keys`. Connector images are
   checked against an allowlist, audit-mode by default, on both the direct
   `/connectors` Create form and registry installs — but that check is a no-op unless an
   operator turns on enforcement, since the shipped default is off. The
   audit signal instead comes later, at reconcile: for a non-allowlisted
   image, `host-context-controller` logs a would-be denial ("audit mode,
   allowing") and still builds the workload when its own enforcement is
   off (the shipped default), or blocks it and logs a denial when
   enforcement is on. sha256 digest pinning is a different mechanism: it
   applies to custom coordinator images in workflow recipes, not to
   connector images, and it is required by default there. A self-hosted
   deployment [connects to the registry](../how-to/connect-to-registry.md) once
   (automatically, or after an operator approves it, depending on the
   registry) before it can install or
   [publish](../how-to/publish-plugin-to-registry.md) under its own org.

   ![Control UI marketplace catalog showing trust levels and the install flow (screenshot predates the current sidebar)](../assets/control-ui-registry-install.webp)
   _Dev cluster, demo tenant._

## Every screen writes a CRD

Sidebar destinations map to canonical App Router routes
(`components/Sidebar/constants.tsx`). Every route either writes a `clerum.io`
custom resource directly or manages a control-api-owned resource that isn't a
CRD (registry entries, publisher credentials, users/teams, secrets, outputs,
cost records, global-file resources and grants, settings). See the
[CRD reference](../crds/README.md) for the full schema of each resource. One
caveat to the heading: the `GlobalFileSystem` CRD itself is applied out of band
(kustomize), and the Global File System screen only manages the brokered gfs
resources and grants inside it — it never writes that CR.

| Sidebar label         | Route                                                                                          | CRD / control-api resource                                       |
| --------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Users & Teams         | `/users-and-teams/users`                                                                       | users/teams (non-CRD)                                            |
| Agents                | `/agents`                                                                                      | `Host` (plus a private `Context` created per agent)              |
| Marketplace           | `/marketplace/connectors`; your org's entries and credentials under `/marketplace/org/*`       | registry (non-CRD)                                               |
| Installed Connectors  | `/connectors`                                                                                  | `McpServer`                                                      |
| Installed Plugins     | `/plugins`                                                                                     | `WorkflowRecipe`                                                 |
| Installed Guardrails  | `/guardrails`                                                                                  | `LlmHook`                                                        |
| Files                 | `/agent-files`                                                                                 | `SharedFileSystem`                                               |
| Files › EvenDrive     | `/global-file-system`                                                                          | gfs resources & grants (non-CRD)                                 |
| Files › Agent Outputs | `/agent-outputs/recipe-artifacts`                                                              | outputs (non-CRD)                                                |
| External Channels     | `/external-channels`, `/external-channels/<name>/people`, `/external-channels/<name>/refusals` | `CommunicationChannel`; People and Refusals page data is non-CRD |
| LLM Models            | `/llm-models`, `/llm-models/discovery`                                                         | tabbed model allowlist and discovery review (non-CRD)            |
| Secrets               | `/secrets/llm`                                                                                 | secrets (non-CRD)                                                |
| Cost & Usage          | `/cost-and-usage/usage`, `/cost-and-usage/llm-prices`, `/cost-and-usage/token-budgets`         | cost (non-CRD)                                                   |
| Settings              | `/settings/ui`                                                                                 | settings (non-CRD)                                               |

Contexts no longer have their own screen: the agent wizard creates a private
`Context` per agent, connector installs create their own private access scope,
and old `/contexts` links redirect to Agents. The former **Publisher** screens now live under
**Marketplace › your org** (`/publisher/*` redirects there). A **Traces**
section (`/traces/*`) exists but is hidden from the sidebar.

**Settings** in the table is a footer menu, not a direct navigation link.
Opening it shows **Settings**, which goes to `/settings/ui`, and **Logout**.

The Agents list has a **Type** column, and the agent page shows the same
label. **Stateful** is the default: the process keeps running and is never
scaled to zero. The create wizard leaves `spec.lifecycle` off when you keep
Stateful; absent or `false` both show **Stateful**. **Stateless** is
`spec.lifecycle.stateless: true`: session state is persisted and the
controller may scale the agent to zero while idle, then wake it on demand.
The create wizard offers **Stateful (always on)** and **Stateless (suspends
when idle)**, and says that communication channels keep an agent always-on
and that a desktop agent stays stateful. The controller rejects stateless
for a Host that has channels or a desktop (`StatelessEnableRejected`).
EvenDrive's grant picker labels a first-party agent `name (Stateful)` or
`name (Stateless)`. See
[`spec.lifecycle.stateless`](../crds/host.md).

Secret **values are write-only from the UI**: the Secrets screen lets an
admin create or replace a value, but never displays one back.

## Refused messages

When a Slack, Teams or Telegram channel refuses a message because of its
sender, Evenfire stores the message for the operator. To see the refused
messages of a channel, open **External Channels**, then the row menu of the
channel, then **Refusals** (`/external-channels/<name>/refusals`). The person
gets the same answer as before. It can arrive later, because Evenfire stores the
message first.

The page has two tables:

- **Refused messages by day**: how many messages the channel refused on each
  UTC day of the last 30, by reason. A channel that uses several providers has
  one row per day and provider. A Slack message that is edited and refused again
  counts again, and has its own row in the other table.
- **Refused messages**: the newest 200, with the time, the account in Slack,
  Teams or Telegram, the Evenfire user, the conversation, the reason and the
  text. **Evenfire user** is the person who has that account now, or the one
  that the last lookup by email matched. It is not a record of who had the
  account when the message was refused.

### What is stored, and who can read it

Every Control UI administrator can read the refused messages of every channel.
The text can contain personal data:

- Messages of guests, of external people and of private chats with the bot are
  included.
- Only the first 300 characters of each message are stored, as Evenfire
  received them. A Teams message arrives in one line, without the mention of the
  bot; other people it mentions stay as `@Name`. Nothing is filtered: a password
  that someone types in those characters is stored too, and so is a link code
  that is not sent exactly as its page shows it. The text is not written to the
  logs.
- A Slack message forwarded without a comment is stored with the text that the
  other person wrote, under the account that forwarded it.
- A message that does not name the bot is stored when the bot would have
  answered it. This covers every message of a person without access in a
  Telegram group whose **Reply behavior** is **All messages**, and every reply
  of such a person in a Slack or Teams thread that the bot follows alone.
- Attachments and their names are not stored. A message with attachments and no
  text is listed as **No text**.

Messages are kept for 30 days and then deleted. Control API deletes the expired
ones when it starts and then every `USAGE_RETENTION_INTERVAL_MS`, 24 hours by
default.
Deleting the channel in Control UI deletes its refused messages too. When a
channel is deleted with `kubectl`, or that cleanup fails, they stay in the
database until they expire, but no page shows them: a new channel with the same
name starts with an empty list.

These are not listed:

- Telegram messages that the bot ignores before Evenfire checks who sent them:
  messages in a private chat or a group that is not one of the channel's
  conversations, and messages of a sender who is missing from the `userIds` of
  the conversation, when the manifest of the channel sets them.
- Button presses. A press on a Teams card that Evenfire did not send can arrive
  as a message, and is then listed.
- Messages refused before the release that added the page.
- Messages above the daily limit. A channel stores about 1,000 refused messages
  per UTC day, over all its providers: messages refused at the same moment can
  pass the limit by a few. The page marks a day that reached the limit.
- A message that could not be stored, for example because the database did not
  answer. Control API logs a warning without the text.

### What each reason means and where to fix it

| Reason                          | What it means                                                                                                                                                                                        | Where to fix it                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sender not linked               | The account is not linked to an Evenfire user.                                                                                                                                                       | The person links it with a code in the Profile UI, page **Social channels**: [Slack](../how-to/connect-slack.md#confirm-your-slack-identity), [Teams](../how-to/connect-teams.md#confirm-your-teams-identity), [Telegram](../how-to/connect-telegram.md#confirm-your-telegram-identity). Slack and Teams also link by email: compare **Primary email** in **Users & Teams**, on the person's page, with the email of the account. |
| Agent not assigned              | The person does not have the agent of the channel, directly or through a team.                                                                                                                       | **Users & Teams**: on the person's page, tab **Agents**, **Grant agent**; or on a team's page, tab **Agents**, **Add agent**.                                                                                                                                                                                                                                                                                                     |
| Not in the channel's list       | The person has the agent, but the channel is for **Only selected members and teams** and its list names neither the person nor one of their teams.                                                   | **External Channels**: open the channel, step **Access**, and add the person or a team of theirs.                                                                                                                                                                                                                                                                                                                                 |
| Excluded                        | The person is excluded from this Slack workspace or Teams tenant, from Telegram, or from every external channel. When the exclusion ended their link, the page shows the account and not the person. | If the person should have access again, revert the exclusion: [Agent access through external channels](../how-to/manage-users-and-teams.md#agent-access-through-external-channels), **Let the person in again**. An account that an administrator removed before this feature can be refused without an exclusion in that list: exclude the person, then revert that exclusion.                                                   |
| No access                       | The person may not use the channel, and Evenfire could not tell which of the three reasons above applies.                                                                                            | Check the three places above.                                                                                                                                                                                                                                                                                                                                                                                                     |
| Email lookup failed             | Evenfire could not read the sender's email from Slack or Teams, or lookups through the channel are paused after a failure.                                                                           | If it repeats, check the credentials of the channel: **External Channels**, open the channel, step **Provider**.                                                                                                                                                                                                                                                                                                                  |
| Missing users:read.email        | The Slack app does not have the `users:read.email` scope, so nobody new is linked by email.                                                                                                          | [Turn on email linking](../how-to/connect-slack.md#turn-on-email-linking), or leave the scope out and let people link with a code. The page of the channel shows the notice "Email linking is off" while the scope is missing.                                                                                                                                                                                                    |
| Conversation not in the channel | The person has a linked Telegram account, but the conversation was removed from the channel a moment before.                                                                                         | Someone who can use the channel sends a `/verify` code in that conversation. The confirmed ones are listed on the page of the channel, step **Provider**, under **Confirmed conversations**.                                                                                                                                                                                                                                      |
| Bot handle does not match       | The message came through a Telegram bot whose username is not the one set in the channel.                                                                                                            | **External Channels**: open the channel, step **Provider**, and set **Telegram bot handle** to the bot whose token is saved.                                                                                                                                                                                                                                                                                                      |

A reason that has no label is shown as its code. A refused message stays listed
with its first reason, also when the same message is accepted later.

## How it is wired

The pages only ever call same-origin `/control-api/*`. A Next.js route
handler (`app/control-api/[...path]/route.ts`) proxies those requests
server-side to `CONTROL_API_INTERNAL_URL`, stripping hop-by-hop headers.
Requests other than GET and HEAD get an upstream timeout set by
`CONTROL_API_PROXY_TIMEOUT_MS` (default 300 s); GFS upload-v2 part requests use
`CONTROL_UI_GFS_UPLOAD_PROXY_TIMEOUT_MS` (default 600 s). On `control-api`,
`CONTROL_API_GFSC_PROXY_TIMEOUT_MS` and `CONTROL_API_TRANSFER_IDLE_TIMEOUT_MS`
limit a file write as well (default 300 s each): the shortest limit ends the
request. Above 300 s they have no effect while `control-api` waits for the answer
to a write, because its `fetch` gives up then by itself. The browser never holds a
`control-api` bearer token and never learns its internal address — the admin
session is an HttpOnly cookie that page JavaScript cannot read, forwarded
upstream by the route handler.

```mermaid
flowchart LR
    B([Browser]) -->|"same-origin /control-api/*"| N["Next route handler<br/>app/control-api/[...path]"]
    N -->|"CONTROL_API_INTERNAL_URL"| C["control-api"]
    C --> K[("clerum.io CRDs<br/>· secrets · usage")]
```

## Auth posture

Admin login is posted to control-api `POST /api/v1/admin/auth/login`; the
session is a signed admin JWT in an HttpOnly cookie set by control-api. Who signs
in depends on the accounts of the installation.

Without unified accounts it is a Control Admin account, with username and
password. The first one comes from
`CONTROL_API_ADMIN_BOOTSTRAP_USERNAME` / `CONTROL_API_ADMIN_BOOTSTRAP_PASSWORD_HASH`,
and an account locks after repeated failed logins
(`CONTROL_API_ADMIN_AUTH_MAX_FAILURES`, default 5, for
`CONTROL_API_ADMIN_AUTH_LOCK_MINUTES`, default 15).

With [unified accounts](../deploy/unified-accounts.md)
administrators sign in with the address and the password of their member account,
and as long as there is no administrator, the same page creates the first one.
The sign-in page can also have a button for the identity provider of the members.
It posts to `/api/oidc/start`, and the provider returns to `/api/oidc/callback`.
Both are route handlers of Control UI that call control-api themselves. Without
unified accounts there is no button. See
[Administrators of Control UI](../../control-api/README.md#administrators-of-control-ui).

Besides the sign-in page, the only unauthenticated routes are the public token
flows (admin invitations, password resets, and email confirmations). Unified
accounts add the first setup, the sign-in through the identity provider, and
`/control-admin-onboarding`, where the mail to somebody who became an
administrator leads. Full detail — including the CSRF protection on the
invitation and password-reset form posts — is in
[`control-ui/README.md` § Authentication](../../control-ui/README.md#authentication).

## Run it

```bash
make install-all && npm --prefix control-ui install
npm run web   # port-forwards control-api to :8090, waits for health, starts Control UI alone
npm run ui    # starts Control UI, Desktop App, and Profile UI together
```

In-cluster, Control UI is a single-replica Deployment on port 3000
(`deploy/base/control-plane/control-ui.yaml`, namespace `control-plane`).

## Limits

- Admin-only: there is no end-user mode, and no anonymous read access to any
  dashboard.
- Budgets are fail-open cost control, never a security boundary — see
  **Cap it** above.
- The connector image allowlist is audit-mode by default; digest pinning for
  custom coordinator images is a separate, default-enforced mechanism — see
  **Govern what gets installed** above.
- For environment variables, ports, and the test suites (Vitest component
  tests and Playwright end-to-end specs), see
  [`control-ui/README.md`](../../control-ui/README.md) — this page does not
  duplicate those tables so the two cannot drift apart.

## Next

- [UI Surfaces](README.md) — the persona matrix across all three consoles
- [Desktop App](desktop-app.md) — the end-user client
- [Profile UI](profile-ui.md) — the invited member's front door
