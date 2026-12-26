# How to: configure human-in-the-loop approvals

The approval system is **on by default** (`CLERUM_ENABLE_APPROVAL` defaults to
`true`). **In a `manual` session, an MCP tool call suspends** until an
explicit approve or deny unless an earlier approval already covers it:
approving once for the rest of the turn, an "always" grant for the tool, or a
grant for its whole MCP server lets later matching calls run without a new
prompt. In an `auto` session every MCP tool call shows a card. At `allow_all`
an MCP tool call runs with no card unless a guardrail `ask` applies; Telegram, Slack and
Teams sessions run at `allow_all` unless the Host ceiling or the channel cap is
lower (see [Approval modes](#approval-modes)). The per-tool overrides below do
not apply to MCP tools.
Among **native** tools, six require approval by default — `shell_exec`,
`http_request`, `cron_manage`, `git_read`, `browser_open`, and
`browser_navigate`.
`workflow_trigger` also requires approval, except when the task came from
Telegram, Slack or Teams. Every other native tool runs without prompting. Each
native tool can be flipped with a per-tool override on `Host.spec.approval`.

Telegram, Slack and Microsoft Teams sessions run at `allow_all` (see
[Approval modes](#approval-modes)): their tool calls run with no card, except
that a guardrail `ask` and a `cron_manage` schedule on a stateless Host are
refused, unless the Host's ceiling or that channel's cap keeps the session
below `allow_all`.

`json_transform` can read a workspace JSON file (its `file` input). That read
follows `file_read`: `tools.file_read: true` also makes a `json_transform`
file read ask, and guardrail `file_read` rules apply to the file (see
[Configure guardrails](configure-guardrails.md#file_read-rules-cover-json_transform-file-reads)).
`tools.file_read: false` does not loosen `tools.json_transform: true`. The
output of `json_transform` reaches the model wrapped as tool output, like
`file_read`'s.

`git_read` is read-only git in a workspace repository, without a shell. It is
registered when a root-owned git 2.38 or newer is installed in `/usr/bin` or
`/bin` and the shell and file tools share one workspace root. It excludes
platform-managed paths by name, so content stored in the repository under
another name is not excluded; that is one reason content reads show a card
in `auto`. It refuses a
repository whose configuration has settings it does not accept (drivers,
filters, includes, signing tools and the like), or whose git directory or
object stores contain a link that leads outside the workspace or does not
resolve, or a link (other than one in `hooks`) to a file or directory outside the
repository's git directories, or any other link into or above `hooks` or an
object store (other than `.git/objects` itself), or an object store placed on the
git directories. It also refuses a repository path, object-store
alternate or index name that is not valid UTF-8, since it could not name the
same file git opens. For `status`, and for `grep` and `diff` of the worktree, it also
refuses an index that names paths outside the worktree, and for a worktree
`grep` an index path whose leading directory is a link. It also refuses
revisions in git notes history, and a revision whose name starts with `hooks/`,
`objects/` or `modules/` (git would read it as a file in the git directory);
a ref there is named in full, such as `refs/heads/hooks/x`. In `auto`, a call that returns only names,
ids and metadata such as commit messages, author names and emails, blob ids, line counts, sizes and rename similarity (`status`, `log` without a
patch, branches, tags, refs, `remote`, listings) runs with no card, and that metadata
can describe any committed file, platform-managed paths included; a call that can return file content (`show` and `diff`, even with `name_only` or `stat`, `grep`,
`blame`, `cat_file`, `log` with a patch or pickaxe) shows a card for that one
call. `remote` prints each URL with its user name and password replaced by
`***`, in every mode. Its approval follows the shell and `file_read`:

- `tools.shell_exec: true` or `tools.file_read: true` also make `git_read`
  ask. `tools.git_read: false` runs it with no card only when neither is
  `true`.
- In manual, an approval of `shell_exec` (for the task or always) also covers
  `git_read`; an approval of `git_read` never covers the shell.
- Guardrail `file_read` rules apply to the files it reads, as for
  `json_transform` (see
  [Configure guardrails](configure-guardrails.md#file_read-rules-cover-git_read-reads)).
  Hooks see the call as `git_read`.

The two GFS workspace upload tools read a workspace file and write it to a
GFS drive, so their approval follows both the GFS tool that takes the same
content inline and `file_read`:

- `tools.clerum__gfs_create_file: true` or `tools.file_read: true` also make
  `clerum__gfs_create_file_from_workspace` ask.
- `tools.clerum__gfs_write: true` or `tools.file_read: true` also make
  `clerum__gfs_write_from_workspace` ask.
- A `false` on an upload tool runs it with no card only when neither of the
  tools it follows is `true`.
- Denying a `clerum__gfs_write` or `clerum__gfs_create_file` card does not
  make its upload tool ask. The upload tool asks only for its own reasons: an
  override above, a guardrail, or a denial of the upload tool itself.
- In a scheduled (cron) task, these overrides and denials do not stop an
  upload: it runs with no card, and only a guardrail can block it.
- Guardrail rules on the inline tool's exact name do not cover the upload tool,
  and `file_read` rules apply to the file it sends (see
  [Configure guardrails](configure-guardrails.md#rules-for-the-gfs-workspace-upload-tools)).
  Hooks see the call under the upload tool's name.

Pending approvals are kept in mcp-host's conversation store. The default store
(`CLERUM_SESSION_STORE=memory`) is in memory, so a pod restart loses them.
Stateless Hosts use the SQLite store on their workspace volume, and the
minikube overlay sets `CLERUM_SESSION_STORE=sqlite`.

## Mental model

1. Agent decides to call a tool.
2. If policy requires approval, the task waits.
3. A human approves or denies via desktop app, Slack, Telegram, or Teams (when
   configured).
4. Runtime continues or aborts.

Telegram, Slack and Teams sessions run at `allow_all` unless the Host ceiling
or that sender's channel cap is lower. At `allow_all` they have no approval
step: a guardrail `ask` and a `cron_manage` `create` or `enable` on a
stateless Host are refused, and every other tool call runs with no approval
message.

## Dev mode (no cluster)

Environment knobs on `mcp-host` (see [mcp-host README](../../mcp-host/README.md)):

| Variable | Role |
| --- | --- |
| `CLERUM_ENABLE_APPROVAL` | Master switch for the approval gate |
| `CLERUM_APPROVAL_CONFIG` | JSON policy when not loading a Host CRD |

Example policy JSON:

```json
{
  "defaultPolicy": "designated_approvers",
  "modeCeiling": "auto",
  "channels": {
    "telegram": {
      "enabled": true,
      "approvers": ["123456789"],
      "allowModeChange": true
    }
  }
}
```

In dev mode (`CLERUM_DEV_MODE`), which has no Host watch, `modeCeiling` and `allowModeChange` are read from this JSON. Outside dev mode those keys in `CLERUM_APPROVAL_CONFIG` are ignored. A Host whose policy comes only from the ConfigMap has no ceiling and default channel switches, so Desktop, Telegram, Slack and Teams sessions read the ceiling as `allow_all`, and the last three run at `allow_all`, until a ceiling or a switch is set on the Host CR; the ConfigMap's `defaultPolicy` still caps messaging sessions whose owner it does not allow. mcp-host uses `spec.approval` or `CLERUM_APPROVAL_CONFIG` as one whole object and never merges the two, so adding `spec.approval` replaces the ConfigMap policy: a `defaultPolicy`, channel block or `tools` override left only in the ConfigMap stops applying. Copy `defaultPolicy`, `channels` (with each channel's `approvers` and `allowModeChange`) and `tools` into the CR in the same edit that sets the ceiling. A channel switch not on the CR keeps its default, so Telegram, Slack and Teams sessions keep running at `allow_all` unless `allowModeChange: false` is on the CR. While a Telegram, Slack or Teams channel of the Host is active, control-api accepts that edit and answers with a warning for each change that caps those sessions: a lower ceiling, `cli_only` or `designated_approvers`, or `allowModeChange: false` for one of those channels (see [Kill switch](#kill-switch)). See [Host CRD](../crds/host.md#approval-mode-ceiling).

`defaultPolicy` values (Host CRD / runtime):

| Value | Meaning |
| --- | --- |
| `cli_only` | Approvals only via HTTP / control surfaces |
| `channel_users` | Any authorized channel user may approve |
| `designated_approvers` | Only listed approvers |

## Production (Host CRD)

Configure approvals on the **Host**:

```yaml
apiVersion: clerum.io/v1alpha1
kind: Host
metadata:
  name: chatllm
  namespace: mcp-host
spec:
  host: chatLLM
  contextRef: context1
  secretRef: chatllm-api-keys
  model:
    provider: openai
    name: gpt-5.4-mini
  approval:
    defaultPolicy: designated_approvers
    modeCeiling: auto
    # Absent means gpt-5.5. The chat model above is not the shell judge.
    # shellClassifierModel: gpt-5.5
    channels:
      telegram:
        enabled: true
        approvers: ["123456789"]
        allowModeChange: true
      slack:
        enabled: true
        approvers: ["U01234567"]
        allowModeChange: false
    # Optional per-tool overrides for native tools:
    # tools:
    #   http_request: false   # skip approval for this native tool
    #   shell_exec: true      # in auto, a card on every shell call
```

Per-tool overrides for **native** tools are documented in
[mcp-host README](../../mcp-host/README.md). MCP tools use server/tool naming
and platform defaults — treat “require approval” as the safe baseline.

## Approval modes

Each interactive session stores `manual`, `auto`, or `allow_all`. A new session
is `manual`, except a Desktop chat whose first message carries a mode picked
before the chat existed: that chat stores the carried mode. Rank is
`manual` < `auto` < `allow_all`. Desktop labels the higher two "Auto-approve"
and "Allow all". The email command uses `allow-all`. A session requests its
stored mode, except a Telegram, Slack or Microsoft Teams session, which
requests `allow_all` whatever it stored. The effective mode is the minimum of
the requested mode, the ceiling, and the channel cap. On a messaging channel the cap also carries the approver policy (see
[Approver policy](#approver-policy)). A lower ceiling or cap keeps the stored
choice, so raising it again restores that choice.

| Mode | What a gated call does |
| --- | --- |
| `manual` | Today's card. The classifier is not called. |
| `auto` | Judges `shell_exec` on the models below. Read-only commands inside the workspace run; anything else shows the shell card. A typed `git` command that only lists repository state (`git status`, `git log` without a patch, branch and tag listings) is answered once with a pointer to `git_read` instead, when no guardrail rule is configured and you have not denied the shell in that session; sending it again takes the shell path. `http_request` runs with no card, and so does a `git_read` call that returns only names, ids and metadata (commit messages, authors, dates, sizes); a `git_read` call that can return file content shows a card. Every other tool still shows a card. |
| `allow_all` | Runs every call that would have shown a card, with two exceptions that depend on the channel (see below): `cron_manage`, and a guardrail `ask` (an explicit `ask` rule, or the `unmatched_ask` default of a Host with guardrail rules). |

Outside Telegram, Slack and Teams, `cron_manage` asks exactly when manual
would, in every mode. A task grant already stored for it still covers a later
create, including while the chat is allow-all, except on a stateless Host:
there every create and enable asks, whatever grant is stored. The mode does
not change that forced gate.

Telegram, Slack and Teams have no approval step at `allow_all`. There a
guardrail `ask` is refused: the tool does not run, and the model gets
`Blocked by guardrail policy (<reason>): "<tool>" needs an approval and this channel has no approval step.`
A `cron_manage` `create` or `enable` on a stateless Host is refused and
creates nothing: `Blocked: "cron_manage" cannot create or enable a scheduled task on a stateless agent from this channel.`,
or the tool's own stateless refusal. Every other `cron_manage` call runs with
no card. A Telegram, Slack or Teams session that the ceiling or its cap keeps
below `allow_all` shows the cards of its effective mode, and `/approve` and
`/deny` answer them.

Any change of a session's effective mode, up or down, clears its mode-scoped
grants: every task grant (a plain approval that covers the rest of the task)
except `cron_manage`'s, so the `http_request` one goes too, not only the
`shell_exec` one; the Always grant for `shell_exec`; and the auto shell grants
(Allow this command and Always allow shell). Always grants for other tools
stay.

Except in a Telegram, Slack or Teams session at `allow_all`, a guardrail `ask`
shows its card in every interactive mode, scoped to that one call, with no Always option. Allow-all still runs these with no card: a tool an
admin forces to ask with `spec.approval.tools.<tool>: true`, a tool the user
denied earlier in the chat, and a GFS download (`clerum__gfs_download`), which
otherwise asks on every call. A guardrail `deny` still blocks in every mode.

### Ceiling

`Host.spec.approval.modeCeiling` is `manual`, `auto`, or `allow_all`. On a
Host that mcp-host has read, absent (or no `spec.approval`) means
`allow_all` for Desktop, Telegram, Slack and Microsoft Teams sessions and
`manual` for email and every other session. Any other value means `manual`, and so
does a Host that mcp-host has not read yet. mcp-host reads it from the Host CR only.
The same field in `CLERUM_APPROVAL_CONFIG` is not a live control, except in
dev mode.

The upgrade raises Telegram, Slack and Teams sessions on a Host with no
ceiling to `allow_all`, up to their channel cap, including one that stored a
mode with the old `approval-mode` command. It also lets Desktop chats on such a
Host go up to `allow_all`: a new chat still starts at `manual`, and a chat that
had already stored `auto` or `allow_all` runs at it. Email sessions keep
reading an absent ceiling as `manual`. Apply the Host CRD first. To keep cards
in Desktop and those three channels, set `modeCeiling` before upgrading mcp-host, through
control-api or by writing the Host CR directly (`kubectl`). While a Telegram,
Slack or Teams channel of the Host is active, control-api answers that write
with a warning that those sessions get approval cards again.

A control-api admin, or a Kubernetes principal who can write
`hosts.clerum.io`, sets it. The mcp-host service account cannot write the Host.
While a Telegram, Slack or Teams channel of the Host is active, control-api
accepts a lower value and answers with a warning (see
[Kill switch](#kill-switch)). Setting `auto` or
`allow_all` accepts unattended shell on this Host, and so does leaving the
ceiling unset: a Desktop chat can then pick `allow_all`, and Telegram, Slack
and Teams sessions run at it. Treat each as suitable only for a
single-user Host. v1 does not enforce that.

On Hosts that run the `mcp-host-slim`, `mcp-host-full` or `mcp-host-desktop`
image, which ship developer tools, treat `auto` with the same caution as
`allow_all`. The classifier judges the command text only, so an approval is not
a guarantee that the command is read-only. Keep the ceiling at `manual` on those
Hosts unless the Host is single-user and you accept that risk.

An `allow_all` ceiling accepts, among other things: shell that can read the
process environment, the runtime-token Secret, and the Host GFS token; HTTP to
any public host on ports 80 and 443 when the allowlist is empty; MCP servers
running under the user's own OAuth identity; and edits to shared identity files.
Outside Telegram, Slack and Teams, `cron_manage` still asks exactly when manual would, and a guardrail `ask` still shows its card; in those three channels a guardrail `ask` is refused instead (see [Approval modes](#approval-modes)). In `auto`, `http_request` runs with no card unless
`tools.http_request` is `true`, which keeps the card.

### Channel cap

The cap comes from the session's channel type, not from the session key, and,
on a messaging channel, from the [approver policy](#approver-policy) for the
session's owner.

| Session | Cap |
| --- | --- |
| Desktop (`rpc`) | `allow_all`. The approver policy never applies |
| Telegram, Slack, or Microsoft Teams | `allow_all` unless `approval.channels.<type>.allowModeChange` is `false`. The switch defaults to on. `manual` for an owner the approver policy does not allow |
| Email | `allow_all` only when `approval.channels.email.allowModeChange` is `true`. The switch defaults to off, because the From address can be forged. `manual` for an owner the approver policy does not allow |
| Any other channel | `manual` |

A malformed value caps sessions at `manual`. A `channels` value that is not an object
caps every messaging channel: Telegram, email, Slack and Microsoft Teams. A
channel block that is not an object, or an `allowModeChange` that is not a
boolean, caps that channel only. Desktop is not affected. mcp-host logs
`approval_config_invalid` with the field name when the config arrives.

The table assumes the approver policy allows the channel session's owner. For
an owner it does not allow, the column is the same as a switch that is off.

| Ceiling | Desktop can use | A channel whose switch is on can use | A channel whose switch is off can use |
| --- | --- | --- | --- |
| `manual` | manual | manual | manual |
| `auto` | manual, auto | manual, auto | manual |
| `allow_all` | all three | all three | manual |

Telegram, Slack and Teams sessions do not choose: each runs at the highest
mode its column allows.

The `approval-mode manual`, `approval-mode auto` and `approval-mode allow-all`
command changes the mode on email only. In Telegram, Slack and Teams the
approval mode is fixed. A message that is exactly one of these commands is not
sent to the agent and changes nothing; the Host answers
`Approval mode is fixed at allow_all on this channel and cannot be changed. Effective mode is <mode>.`,
where the mode is the lowest of `allow_all`, the Host ceiling and the sender's
channel cap. On email the command may always store
`manual`. It may store `auto` or `allow_all` only while the email switch is
on. When the switch is off, the command stores `manual` and says the channel
is limited to manual. Turning a switch off lowers every session on that
channel at the next tool call.

### Approver policy

An explicit `defaultPolicy` also limits whose messaging sessions run above
`manual`, and who can raise the mode from email. The owner of a messaging
session is the sender it belongs to. Under `cli_only`, every messaging session
runs as `manual` and no email raise is accepted. Under `designated_approvers`,
only an owner listed in that channel's `approvers` runs above `manual`, unless
that channel block sets `enabled: false`. Every other messaging session runs
as `manual`, whatever it stored and whenever it stored it. Desktop sessions are never affected. An
entry must equal the ID the channel reports:

- Telegram: the numeric Telegram user ID, not the `@` username. A
  CommunicationChannel that filters Telegram senders lists the same IDs in
  `spec.telegram[].userIds` (see
  [Connect Telegram](connect-telegram.md#any-cluster-crd-path)).
- Slack: the Slack user ID, the member ID that starts with `U` or `W`. When a
  person confirms a Slack conversation, control-api adds their ID to the
  CommunicationChannel's `spec.slack[].userIds` (see
  [Connect Slack](connect-slack.md)).
- Microsoft Teams: the person's Bot Framework user ID, the `from.id` of their
  messages to the agent. It starts with `29:`, and it is not their email
  address or their Microsoft Entra object ID. Under
  `designated_approvers`, a Host with no `teams.approvers` list runs every
  Teams session as `manual`.
- Email: the From address, compared case-sensitively, so
  `Ana@example.com` and `ana@example.com` are different entries.

In Control UI these are the **Listed people** of the **Modes and channels**
card (see [Modes and channels](#modes-and-channels)). Each entry is stored
as typed.

On email, a refused raise leaves the stored mode unchanged, and the reply says why;
lowering the mode is always allowed. The reply's effective mode includes the
policy, so an owner it does not allow sees `manual`. An unset policy or
`channel_users` adds no check. Any other value runs every messaging session as
`manual`, refuses every raise, and logs `approval_config_invalid` for
`defaultPolicy`.

The policy on the Host CR is read live, like the ceiling. Changing
`defaultPolicy`, or removing an owner from `approvers`, lowers that owner's
sessions at their next tool call, with no restart. The stored choice is kept, so allowing the owner
again restores it (`allow_all` for a Telegram, Slack or Teams session).

### Kill switch

Lower `modeCeiling`, set a channel's `allowModeChange` to false, or narrow
the approver policy (set `defaultPolicy` to `cli_only` or
`designated_approvers`, or remove an owner from a channel's `approvers`), with
an edit to the Host CR. That stops new unattended tool calls at the next tool call of every
affected session, with no restart. Mode-scoped grants (see
[Approval modes](#approval-modes)) are cleared as soon as the new config
arrives, even for a session that makes no tool call before the change is
undone. A card answered after the change resolves under the lower
mode.

Make any of these edits through control-api or by writing the Host CR
directly (`kubectl edit` or `kubectl apply`). While the Host has an active
Telegram, Slack or Teams channel (defined below), control-api stores a lower
`modeCeiling`, a more restricting `defaultPolicy` and `allowModeChange: false`
for Telegram, Slack or Teams, and its answer carries a warning for each
(below). Removing an owner from a channel's `approvers` carries no warning.

While a Telegram, Slack or Teams channel of the Host is active (a
CommunicationChannel whose `spec.hostRef` names the Host and whose `telegram`,
`slack` or `teams` list is not empty), control-api accepts a Host create or
update that caps those sessions. Its answer's `warnings` list carries one
entry for each change it checks, each with a `code`, a `field` and a
`message`, in this order:

- A lower `modeCeiling`: `code` `approval_ceiling_lowered`, `field`
  `spec.approval.modeCeiling`, message
  `spec.approval.modeCeiling is lowered while a Telegram, Slack or Teams channel is active for this Host: the Telegram, Slack and Teams sessions of this Host will get approval cards again`.
- `defaultPolicy` moved to a more restricting value (from unset or
  `channel_users` to `designated_approvers` or `cli_only`, or from
  `designated_approvers` to `cli_only`): `code` `approval_policy_restricted`,
  `field` `spec.approval.defaultPolicy`, message
  `spec.approval.defaultPolicy limits who runs above Manual while a Telegram, Slack or Teams channel is active for this Host: the Telegram, Slack and Teams sessions of owners it does not allow will get approval cards again`.
- `allowModeChange: false` set for Telegram, Slack or Teams, one entry per
  channel in the order Telegram, Slack, Teams: `code`
  `approval_channel_capped`, `field`
  `spec.approval.channels.<type>.allowModeChange`, message
  `spec.approval.channels.<type>.allowModeChange is false while a Telegram, Slack or Teams channel is active for this Host: the <Type> sessions of this Host will get approval cards again`.
  `<type>` is `telegram`, `slack` or `teams`, and `<Type>` is `Telegram`,
  `Slack` or `Teams`.

If control-api cannot list the CommunicationChannels, it cannot tell whether
such a channel is active. It logs the failure and still accepts the write, so
the kill switch keeps working. Each checked change then gets an entry with
`code` `approval_channels_unchecked` in place of its own, with that change's
`field` and this message:

- Ceiling:
  `spec.approval.modeCeiling is lowered, and control-api could not check whether a Telegram, Slack or Teams channel is active for this Host: if one is, its sessions will get approval cards again`.
- Policy:
  `spec.approval.defaultPolicy limits who runs above Manual, and control-api could not check whether a Telegram, Slack or Teams channel is active for this Host: if one is, the sessions of owners it does not allow will get approval cards again`.
- Channel:
  `spec.approval.channels.<type>.allowModeChange is false, and control-api could not check whether a Telegram, Slack or Teams channel is active for this Host: if one is, its <Type> sessions will get approval cards again`.

An answer carries the active-channel entries or the
`approval_channels_unchecked` ones, never both. A write that makes none of
the checked changes does not list the CommunicationChannels.

A warning comes only in the answer to the write that made the change. If
**Set to Manual now**, a per-tool save or a **Modes and channels** card save
gets no answer to its write and then finds the change on a later read, it
shows no warning, though those sessions
get cards again all the same. On a Host CRD that does not declare the field
(`modeCeiling` on v0.12.1), control-api refuses the write with 422 and the
answer carries no warning (see the older-CRD answer below).
The check compares the incoming Host CR with the stored one, not the
effective policy: an absent stored ceiling ranks `allow_all`, so adding
`manual` or `auto` warns, and so does copying a `cli_only` or
`designated_approvers` policy from the ConfigMap into the CR. A Host that
already stores such a value saves unchanged, with no warning. No warning comes
for:

- a direct `kubectl edit` or `kubectl apply` of the Host CR, which the API
  server accepts;
- a value set while no such channel was active, kept after one becomes active;
- a channel that becomes active between the check and the Host write;
- a change under a stored `designated_approvers` that removes an owner from a
  channel's `approvers`, sets that channel's `enabled: false`, or removes
  `channels` or that channel's block: the check compares `defaultPolicy`
  values, does not read a channel's `approvers` or `enabled`, and does not
  treat a missing `channels` or channel block as a change;
- removing `spec.approval` while mcp-host's `CLERUM_APPROVAL_CONFIG` sets
  `cli_only`, `designated_approvers` or a value mcp-host does not know:
  mcp-host then applies that policy, and the check reads the Host CR only;
- a channel in a namespace other than the one control-api lists
  CommunicationChannels in. channel-reader watches its own namespace
  (`channels`, or `channels-<slug>` under MCC). The check misses a channel
  only when that namespace differs from control-api's configured
  CommunicationChannel namespace.

In each of these cases the Telegram, Slack and Teams sessions run at the
lower mode and show its cards. A channel entry that channel-reader does not
serve still counts as active, so the check warns for it too.

control-api sends a Host create that sets `spec.approval`, and a Host update
that changes it, to the API server with strict field validation. If the
request carries a field the cluster's Host CRD does not declare, the API
server stores nothing, and control-api answers 422 with `error`
`approval_field_unsupported`, `fields` and `errors`. `fields` lists each such
path under `spec.approval`, named at its topmost undeclared key (for example
`spec.approval.channels.teams`). `errors` has one entry per undeclared path,
inside or outside `spec.approval`, with that path as `field` and the message
`<path> is not in this cluster's Host schema`. The v0.12.1 Host CRD, for
example, does not declare `modeCeiling`, `shellClassifierModel`,
`allowModeChange` or `channels.teams`: apply the current Host CRD. When every
undeclared field is outside `spec.approval`, the answer is the ordinary 422
with only `errors`, on any Host CRD; the API server used to prune such a
field. A strict-validation refusal that names no readable field gets that
answer too, with one entry naming `spec`; any other 400 is passed through
as before. Any other Host write is sent as before, and the API server
still prunes a field its CRD does not declare.

Check the spelling of `allowModeChange` and the channel names. The CRD drops
an unknown key under `spec.approval.channels` instead of storing it. `kubectl
apply` refuses such a key by default (strict field validation), but a client
that does not validate strictly gets only a warning, and the channel then keeps
its default: on for Telegram, Slack and Teams. After the edit, read the Host
back (`kubectl get host <name> -o yaml`) and confirm the field is there.

A slower older Host event does not restore the ceiling, the channel cap or the
approver policy. The config that stays is the latest observed Host event.

`cron_manage` asks exactly when manual would, except in a Telegram, Slack or
Teams session at `allow_all`. Its task grant stays across the change. The switch does not stop a `shell_exec` the tool still tracks until
that command's own timeout. A child started with `setsid` or a detached spawn
is not signalled and runs until the pod restarts. It does not stop a cron job
already created, a workflow step already waiting, or an HTTP or MCP side
effect already in flight, and it does not undo a write. Editing
`CLERUM_APPROVAL_CONFIG` is not this switch: that variable is parsed once at
startup.

### Classifier coverage

The classifier approves only commands that read, list or search inside the workspace, read-only git commands, and commands that compute a result without writing files, reading secrets or using the network. Deletes, installs, network calls, secrets, identity and memory files, scheduling, privilege changes and hidden commands show the card. So does a command that argues for its own approval. An approval is a model's judgment, not a security boundary: in auto, `http_request` still runs with no card.

When the Host's model provider (`spec.model.provider`) is `openai`, auto
judges shell with `spec.approval.shellClassifierModel`, using the Host's
OpenAI key. Absent or blank means `gpt-5.5`. That
call does not follow the chat model: a `gpt-5.4-mini` chat, and a failover
pair, are still judged by the shell classifier model. The call asks for
reasoning effort `none`, so the short reply is not spent on hidden reasoning.
The session read's `shellClassifierAvailable` reports that same model, and
the usage event names it.

The OpenAI models the classifier may call are an allowlist. It contains
`gpt-5.5`. `gpt-4o`,
`gpt-4.1`, `gpt-4.1-mini`, and `gpt-5.4-mini` show the shell card. Pinning
`shellClassifierModel` to one of those shows the card too.

On any other provider, the classifier model is not used: mcp-host builds it
only from the credentials of the Host's own provider, so neither an
`openai-api-key` in the Host's Secret nor an OpenAI fallback's key enables it.
Auto then judges shell on Claude and on Bedrock
Anthropic models, using the model serving the turn. When failover is serving
a fallback, that pair is the one checked and called. A pair the table refuses
shows the card. Azure, the subscription providers, and Vertex and Gemini show
the card. `http_request` still runs with no card. In dev mode, which reads keys
from the environment, any `OPENAI_API_KEY` enables the classifier model.

An explicit `tools.shell_exec: true` keeps a card on every shell call in auto,
with no classifier and no shell memory. Remove the line if auto should judge
shell. It does not keep a card in allow-all; a guardrail `ask` rule does,
outside Telegram, Slack and Teams, where it refuses the call instead. It
also makes `git_read` card. See
[Host CRD](../crds/host.md#approval-mode-ceiling).

### Helpers

When `spec.subAgents.enabled` is `true` on the Host, the agent can start up to
four helpers in one call with `clerum__spawn_agent`, in a chat on a channel or
the Desktop. At most eight helpers run on a Host at once. Each helper runs a
short task with its own context and returns one answer. The agent decides when
to start helpers: it starts them for a request with independent parts that each
need several steps, and does short or dependent work itself. By default, the
spawn call itself shows no card. A `spec.approval.tools` entry or a guardrail `ask`
rule that names `clerum__spawn_agent` can still card it.

A helper follows the chat's approval mode, with one difference: where a
helper call that would show a card goes. If Desktop helper cards apply
(below), the person decides it on a card in the parent chat. Otherwise, the
call does not run and no card is shown to the person: it is handed back to the
agent in the result, as an entry in `needs_approval`. The agent says which
helper asked for it and why, and may make the call itself. The person then
sees the normal card. In `allow_all`, a helper's calls run as the chat's own
do. A helper cannot start helpers or
workflows, change schedules, or use the browser or desktop. It has no
`memory_write` tool, and its `file_write` refuses `MEMORY.md`, `daily/` and
`memories/`. Its `shell_exec` is not limited the same way: where the chat's
mode lets the command run (`allow_all`, or `auto` when the classifier approves
it), the command can change files in the person's workspace, memory files
included, as the chat's own `shell_exec` can.

A person's EvenDrive (GFS) file downloads run one at a time by default
(`MCP_HOST_GFS_CALLER_DOWNLOAD_CONCURRENCY`, see
[GFS large-file Host downloads](../operations/gfs-large-file-host-downloads.md)).
Helpers that read files at the same moment can get a `download_busy` error; a
retry succeeds once the other download ends.

| Field | Default | Meaning |
| --- | --- | --- |
| `spec.subAgents.enabled` | `false` | Registers `clerum__spawn_agent` on interactive turns |
| `spec.subAgents.helperTimeoutSeconds` | `300` | Running time of one helper, 30 to 900 seconds |
| `spec.subAgents.helperApprovalCards` | `false` | Shows a helper's approval card on a Desktop turn; elsewhere, and when `false`, the call is handed back |

The switch is read live: turning it off stops new spawns without a restart.

#### Helper cards on the Desktop

With `spec.subAgents.helperApprovalCards` set to `true`, a helper call that
needs the person's approval on a Desktop turn shows a card in the parent chat
instead of being handed back. The setting is read once, when the spawn starts.
A connector sign-in is still handed back to the parent. A call to a tool the
helper does not have gets an error result and is not listed, as without cards.

- One card is visible at a time for each parent turn. The other calls wait in
  order. The card's name is `Helper <label>: <tool>`, with ` (N more waiting)`
  added while other cards wait.
- A card expires 10 minutes after it becomes visible. This time is fixed and
  is not the Host's approval timeout.
- The card shows the same reason as the parent's own card, and the same input
  preview where the parent's card has one (for shell calls). It has no "always
  approve" choice, and a helper's decision never stores a grant.
- If the person denies the call, or the card expires, the call does not run. The
  helper is told so, and a later call to the same tool in the same spawn (for
  `shell_exec`, the same command) is refused without a card. The spawn result
  lists each such call in `denied`, with the reason `denied` or
  `approval_timeout`.
- A deny on a helper card is also recorded on the chat, as a deny of the
  agent's own card is: it removes the tool's "always" grant and its grant for
  the rest of the task (for `shell_exec`, also the auto shell grants), and the
  chat's later calls to that tool ask again, except at `allow_all`. An expiry
  is not recorded on the chat.
- Cards apply to every `rpc` turn, which includes an API client sending
  through rpc-proxy. A client that only polls
  `GET /api/v1/rpc/hosts/<host>/tasks/<taskId>/result` sees the open card as
  `status: "waiting_approval"` with its `approval.requestId`, and decides it
  with that id as it would the agent's own card. The poll's `approval` also
  carries the card's `displayName` and, for a shell call, its `inputPreview`,
  never the call's raw arguments. Nothing is stored for the card; once it is
  decided or expires, the poll no longer shows it. A client that sends its
  message without `async=true` and waits for the reply gets the turn's first
  card in that reply, as the poll shows it, with the parent task id in
  `approval.taskId`. It decides the card by its request id and polls that
  task for the rest of the turn, which also shows any later card.
- On every other surface (a channel such as Telegram, Slack or Teams, or a
  Desktop turn with the setting off), the behaviour described above applies:
  the call is handed back to the agent in `needs_approval`.
- When cards apply, the spawn's overall time limit is 30 minutes, card waits
  included. Otherwise it is the helper running-time limit plus 30 seconds.

Two counters record the outcome. `clerum_mcp_host_helper_cards_total` counts
helper cards by `outcome` (`allow`, `deny` or `expired`) and the approval mode
in force when the card was decided. `clerum_mcp_host_helper_needs_approval_total`
counts calls handed back, by mode, surface and reason; a call that gets a card is
not counted there.

## Option C — the Control UI

Open the agent in Control UI and choose the **Approvals** tab, between
**Access** and **Advanced** (`/agents/<name>/approval-settings`; the older
`/agents/<name>/approvals` link redirects there). It does three things.

- **Shows and changes the approval settings** in the **Modes and channels**
  card: the highest mode and what it lets run, who can run above Manual from
  a channel, each channel type's switch and listed people, and the mode each
  kind of chat runs at as a result. Unless the highest mode is Manual, it
  also shows the shell judge, which it does not change. The card is described
  next.
- **Lowers the ceiling with one button.** **Set to Manual now** is the off
  switch, described after the card.
- **Edits per-tool overrides.** Each native tool is **Default / Required /
  Skip**. A change that loosens approval (a tool set to Skip, or Required put
  back to Default on a tool whose default is Skip, among others) lists each
  loosening item in a confirmation dialog, and the save is sent only after
  you confirm. Removing the last Required on `shell_exec` or `file_read` also
  lists `git_read`, which follows them, wherever it would then run without a
  card. Saving writes `spec.approval.tools` and nothing else on the
  Host, except on a first save (below). Nothing set here changes MCP tools:
  they ask in `manual` and `auto` sessions and run with no card at
  `allow_all`.

The per-tool editor used to live under **Advanced**; **Advanced** now holds a
pointer to the **Approvals** tab. The Overview, Model and guardrails saves on
the agent page read the Host's version first and refuse to save without one
(the page says "Reload the page to save").

### Modes and channels

The card shows the agent's approval settings, and **Edit** changes them. It
writes `modeCeiling`, `defaultPolicy`, and each channel type's
`allowModeChange` and `approvers` on the Host. It removes a channel's
`enabled` only through **Unblock** (below), and it never writes `tools` or
`shellClassifierModel`. These are the agent's settings for each channel type,
whether or not it has that channel connected. The tab's **How approvals work**
link points to [Approval modes](#approval-modes), which explains each setting.

**Highest mode** has four choices:

- **Manual**, **Auto** and **Allow all** store `modeCeiling`. In the edit view
  each shows one line, and **Details** shows its full description; Auto's adds
  that `git_read` runs with no card when it returns only names and metadata.
- **Allow all, except email** removes `modeCeiling`. Telegram, Slack and
  Teams sessions then run at Allow all, up to each channel's cap. A new
  Desktop chat starts at Manual, and the person in it can pick Auto or Allow
  all. Email sessions stay at Manual (see [Ceiling](#ceiling)). The card shows
  this choice for a block with no `modeCeiling`, and for an agent with no
  approval settings of its own.

**Who can run above Manual from a channel** writes `defaultPolicy`:
**Everyone** is `channel_users`, **Only listed people** is
`designated_approvers`, and **Nobody (Desktop only)** is `cli_only`. A stored
value that is none of the three shows
`Unknown policy "<value>": nobody (Desktop only). Choose a policy to save.`,
with no choice selected. The policy and the listed people decide whose
Telegram, Slack, Teams and email sessions run above Manual, and how a
channel's approval card is worded. Under **Nobody (Desktop only)** every
Telegram, Slack, Teams and email chat runs at Manual. Desktop is never
limited by the policy.

**May run above Manual** is one switch per channel type, which writes
`channels.<type>.allowModeChange`. For Telegram, Slack and Teams, on runs
chats at the highest mode, for the people the policy allows, and off keeps
them at Manual. For email, on lets a sender raise their own chat by sending
`approval-mode auto` or `approval-mode allow-all`, up to the highest mode.

**Listed people** shows only while **Only listed people** is chosen. Each
channel type has a box with one ID per line, which writes
`channels.<type>.approvers`; [Approver policy](#approver-policy) says which ID
each channel uses, and the card's **How to find these IDs** link points there.
Blank lines are dropped, and every other entry is stored as typed. An entry
with a space or an invisible character, and an entry listed twice, keep
**Save** disabled; the message names the line. An entry that does not look like
the channel's ID form gets a hint and is saved as typed. Only a list you
changed is checked. A list hidden by a change of policy keeps what you typed.
It is saved too, unless it has an error: then the stored list stays, and the
card says so.
Listed people's IDs and email addresses show on this page, which any admin
who can open the agent can read. The Host stores them, in
`spec.approval.channels.<type>.approvers`. The `host_approval_changed` line
records only how many were added and removed for each channel (see
[The audit line](#the-audit-line-and-its-retention)); their history is in the
Kubernetes API server's audit log, where your cluster keeps one.

A channel type whose block stores `enabled: false`, which is set outside this
page, shows under **Only listed people**: "Blocked for listed people. Set
outside this page: the people listed here stay at Manual." **Unblock**
removes `enabled` from your draft, and the row then reads "Unblocked. Save to
apply." The card never sets `enabled: false`.

**Result** has one line for each kind of chat, and follows every change of
the draft:

- **Desktop** stands for every session over the RPC channel: the Desktop app
  and the API clients of members with access to the agent. It reads
  `Each chat runs at the mode its user chose, up to <mode>`.
- **Telegram**, **Slack** and **Teams** read `<mode> for everyone`, or
  `<mode> for <n> listed people, Manual for everyone else`.
- **Email** reads
  `Manual, until a sender raises their own chat by command (up to <mode>). Earlier raises apply again.`,
  or the same with `one of <n> listed people` as the sender.
- A line at Manual says why, with the first reason that applies: the highest
  mode is Manual (or keeps email at Manual), its **May run above Manual**
  switch is off, the policy is **Nobody (Desktop only)** or a stored value the
  card does not know, its listed people are blocked, or no one is listed.

In the read view, under **Only listed people**, the line of each channel
with listed people is followed by `Listed: <IDs>`; for email it adds
`Anyone who can send mail as this address counts.` A Desktop or email chat
keeps the mode it chose when a change lowers it, so a chat that chose a
higher mode earlier runs at it again as soon as the settings allow it.

**Saving.** A change that lets some chat run at a higher mode opens **Confirm
looser approval**. It lists each kind of chat that rises, with its **Now** and
**After save** lines, the IDs added to a list, and the description of each
mode a chat newly reaches; when the Desktop or email line rises it adds
`Chats that chose a higher mode earlier go back to it at once, up to
<mode>.` Nothing is sent until you choose **Save these changes**. A change
that raises nothing saves with no dialog.

The save reads the Host again and writes only the settings you changed, with
the version it read. If one of the card's settings changed since you pressed
**Edit**, nothing is saved and the card says so; **Cancel** shows the latest
values. A save that raises something also needs the agent's spec to be
unchanged since **Edit**, apart from this page's own **Set to Manual now**
and per-tool saves, which the card takes into account. If anything else
changed it, for example **Set to Manual now** pressed in another browser tab
or by another admin, nothing is saved and the dialog shows again, with a
line above its table that says so, for you to confirm. With an active
Telegram, Slack or Teams channel, a save that lowers the highest mode, makes
the policy more restricting, or turns off **May run above Manual** for
Telegram, Slack or Teams is stored, and the card shows a notice that the
chats it lowers will show approval cards again (see
[Kill switch](#kill-switch)). Removing a listed person brings no such notice.

**On an agent with no approval settings of its own** no policy is chosen, and
the group reads "Set by the cluster default (not shown here). Choose one to
save." Until you choose one, the Telegram, Slack and Teams lines read `<mode>
for anyone the cluster default allows (not shown here)`. The first save
always shows the dialog, because the cluster default it replaces cannot be
read and may have been stricter: each of Telegram, Slack and Teams that will
run above Manual for anyone is listed with "Depends on the cluster default
(not shown here)" under **Now**, and the dialog says: "This replaces the
cluster default for this agent, which may have been stricter: a tool it set to
Required may now run without a card." Copy a stricter `CLERUM_APPROVAL_CONFIG`
into the Host first (see [Other things to know](#other-things-to-know)).

**Known limit: a raise from Manual elsewhere.** **Set to Manual now** stops a
save of this card that the same page sent, even one that got no answer (see
[Set to Manual now](#set-to-manual-now)). It does not know of one sent from
another browser tab, by another admin, or by this page before a reload. If
that card was opened while the highest mode was Manual, and the button then
finds Manual and writes nothing, that save can still raise the highest mode
afterwards: nothing changed on the agent in between, so it is accepted. Its
dialog listed the raise from Manual, and the audit line records it. Press the
button again after such a save.

### Set to Manual now

The button writes `modeCeiling: manual` and nothing else in `spec`. It needs
no confirmation, and it is available even when the tab could not load the
agent's settings. It reads the Host, and if the stored ceiling is already
`manual` it reports "Manual is saved. It was already Manual." and writes
nothing. A block with no `modeCeiling` is not Manual: its Telegram, Slack and
Teams sessions run at Allow all and its Desktop chats can go up to it, so the
button writes `manual` there too.

If a save of the **Modes and channels** card on the same page raised a
setting, and the Host has not changed since that save read it, the button
does not report "It was already Manual". It writes `manual` at the version it
read, so a write of that save that is still on its way, or that got no
answer, is refused. The page then reads "Manual is saved." If that save lands
first, the button reads again and writes `manual` over it. A save from
another browser tab or another admin is not covered (see the known limit in
[Modes and channels](#modes-and-channels)).

When the button saves Manual, or finds it, while the card on the same page is
open in **Edit** and not saving, the card's highest mode becomes Manual, and
the card says "Highest mode was set to Manual just now." (or "Highest mode is
Manual."). The rest of your draft stays. A card save that raises something
and has not sent its write yet stops: '"Set to Manual now" ran during this
save, so nothing was saved. Check the result above, then save again.' The
draft is kept. One whose write is already on its way is refused by the
button's own write, or overwritten by it, as above.

On a Host with no `spec.approval`, Telegram, Slack and Teams sessions run at
Allow all and Desktop chats can go up to it, so the button writes there too: it
creates the approval block `{ modeCeiling: manual }`. mcp-host then uses that
block instead of the cluster default as a whole, so the page adds that the
agent now has its own approval settings in place of the cluster default: a tool
the default set to Required may now run without a card, and "Who can run above
Manual from a channel" is "Everyone". Review both before you raise the highest
mode again. To keep the cluster default's `defaultPolicy`, `channels` and
`tools` for this agent, set them on the Host (see [Dev mode](#dev-mode-no-cluster)).

If the button fails and its last read found no `spec.approval`, the page
shows this command, which creates the same block, except after the older-CRD
failures in the known limit below:

```bash
kubectl -n <namespace> patch host <name> --type=merge \
  -p '{"spec":{"approval":{"modeCeiling":"manual"}}}'
```

This command needs a Host CRD that declares `modeCeiling`. On an older CRD
(v0.12.1) the field is unknown: depending on the client's field validation,
`kubectl` refuses it, or the API server prunes it and the patch leaves an
empty `spec.approval`, which replaces the cluster default for this agent and
sets no ceiling. The v0.12.1 mcp-host has no approval modes, but a current
mcp-host reads an absent ceiling as `allow_all` for Desktop, Telegram, Slack
and Teams, so that patch does not lower them. Apply the current Host CRD
before you run the command. The page says so in one line under the command.

When it writes, it sends the Host with the version it just read, and retries on a version
conflict, a 429, a server error or no answer, starting no new attempt more
than 20 seconds after the click. Running chats apply the lower ceiling at
their next tool call, as in [Kill switch](#kill-switch). If it gives up after
a write that got a server error or no answer, that write may still have
stored Manual, so the page says "Manual may have been saved. Reload to
check." rather than "Manual was not saved."

**What it does not stop.** The message after a save lists what still runs
without a card:

- tools set to Skip, and tools that never ask (the page lists them);
- approvals chats already gave: "Always allow" for every tool except shell, in
  every chat; "Always allow" for shell and approvals for the rest of a task on
  `shell_exec`, `http_request` and `git_read`, in chats that were already in
  Manual (a shell approval also covers `git_read`);
  `cron_manage` approvals, in every chat;
- scheduled tasks (on stateless agents they still ask before creating or
  enabling another schedule).

[Kill switch](#kill-switch) also covers a shell command, cron job, workflow
step or HTTP or MCP side effect already running. None of this has an effect
if approvals are off for the cluster (below).

**On a Host with an active Telegram, Slack or Teams channel** control-api
accepts the lower ceiling and answers with a warning that those sessions get
approval cards again (see [Kill switch](#kill-switch)). If control-api cannot
list the CommunicationChannels, it still accepts the lower ceiling and
answers with a warning that it could not check whether such a channel is
active. The page shows its own sentence for either warning, by its code, with
the result, and in the message it leaves if you navigate away before the
switch ends.

**It can be refused.** The general Host save validates the whole spec, so an
unrelated field can refuse it. One case: a Host whose spec names the
`codex-subscription` or `grok-subscription` provider while control-api's
`CONTROL_API_CODEX_SUBSCRIPTION_ENABLED` or
`CONTROL_API_GROK_SUBSCRIPTION_ENABLED` is `false` (the `deploy/base` default;
the minikube overlay sets both to `true`) is answered with 422
`provider "..." is disabled`. The page then shows the error and this command,
which changes only the ceiling and does not go through control-api:

```bash
kubectl -n <namespace> patch host <name> --type=json \
  -p '[{"op":"add","path":"/spec/approval/modeCeiling","value":"manual"}]'
```

The patch needs `spec.approval` to exist, and sets `modeCeiling` whether or not
the block already has one. The page shows it when its last read found
`spec.approval`, including a block another writer created while the button
ran, or when no read of the button answered, and the merge patch above when
its last read found none. If the JSON patch
fails because the block is gone, run the merge patch above: it creates the
block, and on a Host that has one it sets only `modeCeiling` and keeps the
rest.

**Known limit: a Host CRD rolled back.** After a rollback to a Host CRD without
`modeCeiling`, control-api refuses the switch's write (see
[Kill switch](#kill-switch)) and nothing is stored. The page says "Manual was
not saved." followed by the older-CRD message, "This cluster's Host schema is
older than this Control UI and cannot store: spec.approval.modeCeiling.
Nothing was saved. Ask your platform team to apply the current CRDs.", then
'Until then, choosing "Nobody (Desktop only)" in Modes and channels puts
Telegram, Slack, Teams and email chats at Manual. Desktop chats can still go
up to Allow all.', and shows no command: on that CRD the command stores
nothing either. On a Host with no `spec.approval` no block is created, so the
cluster default keeps applying. A per-tool
save that control-api refuses the same way shows the older-CRD message, with
the fields it names, and keeps your draft.

Strict field validation is control-api's. Where it is not applied, the API
server drops the ceiling instead: an API server that ignores strict field
validation, or a control-api older than this Control UI (Control UI rolled
out first, or control-api rolled back alone; see the
[upgrade note](../deploy/releases-and-upgrades.md#control-ui-approval-settings-rollout-order)).
On a Host whose approval settings hold more than a highest mode, the page
then says "This cluster's Host schema is older than this Control UI and did
not store: modeCeiling. Ask your platform team to apply the current CRDs."
with the command. On a Host with no `spec.approval` the drop leaves an empty
block, `spec.approval: {}`, which replaces the cluster default. The button
does not remove it. When the answer to its write shows an empty block, the
page shows this message, and no command:

> Manual was not saved. This cluster's Host schema is older than this Control
> UI and did not store the highest mode. The agent may now have empty
> approval settings of its own, which replace the cluster default. To remove
> them, see "Set to Manual now" in the approvals how-to, then ask your
> platform team to apply the current CRDs. Until then, choosing "Nobody
> (Desktop only)" in Modes and channels puts Telegram, Slack, Teams and email
> chats at Manual. Desktop chats can still go up to Allow all.

An agent whose own settings held only a highest mode, or nothing, ends the
same way. To remove the empty block and go back to the cluster default,
reload the page first: if the agent shows no approval settings of its own,
there is nothing to remove. Otherwise run:

```bash
kubectl -n <namespace> patch host <name> --type=json \
  -p '[{"op":"test","path":"/spec/approval","value":{}},{"op":"remove","path":"/spec/approval"}]'
```

The `test` operation makes kubectl refuse the patch unless the stored block
is still exactly `{}`, so it does not delete settings another writer has
stored since. It cannot tell an empty block another writer stored from the
button's own. If the page showed the older-CRD message after a request
that got no answer, reload it: control-api may have applied that request, or
can still apply it later, and leave the empty block. The page then shows the
agent with approval settings of its own. Upgrade the CRD again, then set the
ceiling.

### Other things to know

- **Agents with no approval settings of their own.** The tab says the agent
  uses the cluster default, which the page cannot show. mcp-host reads the
  ceiling and the channel switches from the Host's own block only, so such an
  agent runs email sessions at Manual, lets Desktop chats go up to Allow all
  and runs Telegram, Slack and Teams sessions at Allow all. **Set to Manual
  now** writes `{ modeCeiling: manual }` as the agent's own block, which
  replaces the cluster default. Only when that write fails does it show a
  command: the one that fits its last read (see
  [Set to Manual now](#set-to-manual-now)),
  and none when an older Host CRD refuses the ceiling or drops it (see the
  known limit there). The card's first save
  asks for a policy (see [Modes and channels](#modes-and-channels)). The
  first per-tool save asks you to pick who can
  run above Manual from a channel ("Everyone" or "Nobody (Desktop
  only)") and writes that `defaultPolicy` with the tools. With an active
  Telegram, Slack or Teams channel, choosing "Nobody (Desktop only)" saves,
  and the section shows "Telegram, Slack and Teams chats that this change
  lowers will show approval cards again." If control-api could not check for
  such a channel, it shows "Could not check whether this agent has a
  Telegram, Slack or Teams channel. If it has one, chats this change lowers
  will show approval cards again." instead. The dialog warns that the cluster
  rules stop applying for this agent and may have been stricter than the
  values the page shows. The reason is that mcp-host uses `spec.approval` or
  `CLERUM_APPROVAL_CONFIG` as one whole object, never a merge.
- **Copy a stricter `CLERUM_APPROVAL_CONFIG` first.** If you made it stricter
  than the default, copy `defaultPolicy`, `channels` and `tools` into the Host
  with `kubectl` before that first save, as [Dev mode](#dev-mode-no-cluster)
  describes.
- **`CLERUM_ENABLE_APPROVAL`.** It defaults to `true` in `deploy/base` and the
  minikube overlay (neither sets it). If it is `false` for the cluster there is
  no approval gate, and nothing on this tab has an effect.
- **Agents set by a deployment manifest.** A banner appears when a manifest
  also sets `spec.approval`: a `kubectl apply` that recorded
  `spec.approval` in its `last-applied-configuration` annotation (the banner
  then shows the values it set), or a server-side apply that owns
  `spec.approval` (the banner shows no values). Edits made in the tab,
  `kubectl patch` and `kubectl edit` do not raise it. The next deploy puts the
  manifest's values back, including a higher ceiling, so change the manifest
  too. If a server-side apply owned only `modeCeiling`, the off switch's write
  takes that field over: the switch's message still warns, but after a reload
  the banner is gone, and a re-apply that forces conflicts
  (`kubectl apply --server-side --force-conflicts`) puts the manifest's
  ceiling back.
- **HTTP allowlist.** In Auto, `http_request` runs with no card. Unless
  `CLERUM_HTTP_ALLOWLIST` is set on mcp-host, it can reach any public address
  (it refuses private ones). Neither `deploy/base` nor the minikube overlay
  sets it. Setting `http_request` to Skip without an allowlist logs an
  `[approval-config]` warning at startup and again on every Host change.
- **In-flight action checks.** With `CONTROL_API_USER_ACCESS_ACTION_CONTEXT_V2` on
  (off by default), any `spec.approval` change, the off switch included, makes an
  action check bound to the earlier policy come back `access_path_stale`, so it is
  checked again.
- **Concurrent edits.** A Host PUT whose approval block differs from the
  stored block, compared literally (CRD defaults and pruning are not applied),
  must carry the `metadata.resourceVersion` it read. Without it control-api
  answers `409 {"error":"conflict","reason":"approval_requires_version"}`. A
  PUT that sends the stored block exactly needs no version. A PUT or create
  with no `spec` is refused with 422. Scripts and clients that change
  approval through the Host API must read the Host first and send its version.
  `kubectl` is not affected.
  - A version-less PUT must copy the stored block exactly, including the
    values the CRD filled in by default (for example
    `channels.<type>.allowModeChange`), or send `metadata.resourceVersion`. A
    manifest that leaves those values out is refused without a version even
    when it changes nothing.
  - On a Host CRD that does not declare `modeCeiling` (v0.12.1), a
    version-less PUT that includes `modeCeiling` is always refused with 409,
    because the stored block never holds it. With the version it is refused
    with `422 approval_field_unsupported`, because that CRD cannot store the
    field (see [Kill switch](#kill-switch)). Apply the current Host CRD.

### The audit line and its retention

Each Host create or update through control-api that changes `spec.approval`
writes one structured log line, event `host_approval_changed` at `info`, from
the control-api logger. It records the Host, namespace, the admin's `operatorSub`, the
`operationId` of the administrative operation record, and `via` (`host_put` or
`host_create`). Then:

- `fields`: old and new for `modeCeiling`, `defaultPolicy`, `shellClassifierModel`
  and each channel's `enabled` and `allowModeChange`. A `defaultPolicy` that
  is not one of the three CRD values is recorded as `(not a policy value)`. A
  value that looks like a credential (a key or token name, `password`,
  `secret`, or a known key prefix) is recorded as `(redacted)`, in the line
  and in the stored summary.
- `tools`: a list of `{ name, old, new }`. Changed native tools of mcp-host come
  first, then at most 50 other changed keys, with `toolsTruncated` for the
  rest. Names are cut to 64 characters and string values to 128. Tool names
  are never redacted, so the line always says which tool changed.
- `approvers`: counts added and removed per channel. Approver IDs and
  addresses are never logged.
- `blockRemoved` and `inheritedBefore`.

String values are written with control, C1, bidirectional and line-separator
characters as `\uXXXX` escapes.

A Host create, or an update that carries a version, also stores the intended
change as JSON in the `summary` of the administrative intent event for the
request, readable
through the administrative event detail in control-api's tracing API. It is
built from the request and, for an update, the read just before the write, not
from what the cluster stored: under an older Host CRD it can record a change
that control-api then refuses with `422 approval_field_unsupported`; the
operation then records a `failed` outcome, and no `host_approval_changed` line
is written. It records the literal requested change: a
field the request leaves out but the CRD fills in by default shows as
`new: null` in the summary, while the `host_approval_changed` line follows what
was stored and does not list it. It is capped at 4096 characters. If the change
is larger, other tools are dropped first, then long string values become
`(value too long)`, then the summary is reduced to counts marked
`truncated: true`. The reduced summary keeps the old and new values of every
field that decides whether a person is asked, who, and through which channel:
the changed `modeCeiling`, `defaultPolicy`, and each channel's `enabled` and
`allowModeChange`. `shellClassifierModel` shows only as a count, approvers
only as totals, and every native tool entry stays. If even that cannot fit,
control-api logs a `host_approval_summary_oversize` warning and cuts native
tool entries from the end, counting them in `nativeToolsTruncated`; it never
cuts those decision fields. A PUT without a version
cannot change `spec.approval`, so it stores no summary.

Retention is not set by this feature. Log lines last as long as your log
collection keeps them; control-api does not store them. The stored `summary`
is an administrative event, which the trace maintenance worker prunes after 90
days ([Governed tracing](../architecture/governed-tracing.md)). Where you need
longer evidence, keep the log line.

## Where humans approve

| Surface | Typical use |
| --- | --- |
| Desktop app | Operators watching live tasks |
| Telegram / Slack / Teams | Mobile / chat-native approve-deny, for workflow approvals and for sessions the ceiling or channel cap keeps below `allow_all` |
| Control plane APIs | Automation and integration tests |

Tool approvals typed in Telegram do not arrive as signed callbacks:
channel-reader polls Telegram (long polling) with the bot's own token.
channel-reader does not poll Slack: a Slack message, a typed approval command
included, arrives at the workflow approval reader's webhook, which has
control-api check Slack's HMAC signature and then hands the message to
channel-reader. In both cases channel-reader drops messages from senders the
channel does not allow. Workflow approvals are
different: the workflow approval reader takes inbound callbacks and checks
Telegram's webhook secret token, Slack's HMAC signature, or Teams'
authorization. Wiring a chat surface up:
[Connect Telegram](connect-telegram.md), [Connect Slack](connect-slack.md),
[Connect Teams](connect-teams.md).

### Teams identity linking

In Profile UI, the Teams list under **Social channels** shows the Teams
accounts linked to your profile, which decide where approval requests reach
you. Automatic recognition comes first: a person whose Teams account email
matches their Profile email is recognised on their first message, with no code.
The verification code is the fallback: choose **Connect Teams**, pick the Teams
channel, and send the code the dialog shows in a Teams message to the bot
(mention the bot in a channel).

## Verify

1. Trigger a tool-using prompt (or E2E suite that exercises approvals).
2. Confirm a pending approval appears on the configured surface.
3. Deny once and confirm the tool does not run; approve and confirm it does.
4. On a Host that uses the SQLite store, restart `mcp-host` with a pending
   approval and confirm it still resolves.

Cluster E2E coverage: [E2E guide](../testing/e2e-guide.md).

## Related

- [Configure guardrails](configure-guardrails.md): rules whose `ask` decision uses this approval flow
- Root [Security model](../../README.md#security-model)
- [Host CRD](../crds/host.md)
- [Connect Telegram](connect-telegram.md)
