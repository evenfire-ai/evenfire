# How to: connect Slack

Reach an evenfire agent from Slack.

Slack works differently from Telegram. Telegram is polled: `channel-reader`
long-polls the bot and nothing has to reach your cluster. Slack is pushed:
`channel-reader` skips Slack polling entirely, and every Slack message arrives
as an Events API callback on `webhook-proxy`, which hands it to
`workflow-approval-request-reader` and on to `channel-reader`. Slack has to be
able to reach your cluster before anything works, including the setup code you
send to link your account.

## Create the Slack app, the long way

> Start at [In the Control UI](#in-the-control-ui) instead. It hands you a
> manifest that does every step below in one paste, including the two Request
> URLs and the Messages Tab that are easiest to miss. This section is here for
> repairing an existing app, or for setting one up without the Control UI.

1. Go to [api.slack.com/apps](https://api.slack.com/apps), **Create New App**,
   **From scratch**, and pick the workspace.
2. Under **OAuth & Permissions**, add these **Bot Token Scopes**:

   | Scope                                                              | Used for                                                                                                                                                                                                                                                                                                                                                       |
   | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `app_mentions:read`                                                | receiving `app_mention` events                                                                                                                                                                                                                                                                                                                                 |
   | `channels:history`, `groups:history`, `im:history`, `mpim:history` | receiving `message` events from channels, private channels, and DMs, and reading the conversation around a message to the app (`conversations.history`, `conversations.replies`)                                                                                                                                                                               |
   | `chat:write`                                                       | posting and editing replies (`chat.postMessage`, `chat.update`)                                                                                                                                                                                                                                                                                                |
   | `files:read`                                                       | downloading files users share with the bot (`url_private_download`)                                                                                                                                                                                                                                                                                            |
   | `files:write`                                                      | delivering workflow result documents (`files.uploadV2`)                                                                                                                                                                                                                                                                                                        |
   | `channels:read`, `groups:read`, `im:read`, `mpim:read`             | reading conversation metadata at link time, and the name of the channel a message was sent in or mentions (`conversations.info`)                                                                                                                                                                                                                               |
   | `users:read`                                                       | naming DM conversations at link time, telling full members from guests in the conversation read, giving the agent names instead of Slack IDs, and telling whether a user named in a thread is a bot (`users.info`). Without it, a message that names other users in a thread the bot follows alone is refused unless one of them is already known to be a bot. |
   | `users:read.email`                                                 | linking a sender to the Evenfire user with the same email (required for email linking; leave it out in a workspace your company does not administer)                                                                                                                                                                                                           |
   | `assistant:write`                                                  | labelling the app as an agent in Slack, and showing a run's progress as Slack's own status in a thread (`assistant.threads.setStatus`)                                                                                                                                                                                                                         |

   Drop the `im` / `mpim` entries if the agent will only live in channels, and
   the `groups` entries if only public channels are in play.

   > **Apps installed before v0.13.0 (2026-12-08).** The app manifest gained
   > `assistant:write` in that release. An app created from an older manifest
   > does not have the scope, so Slack refuses every status call: a run answered
   > in a thread shows no progress. The answer still arrives, and channel-reader
   > logs `run_status_failed` with Slack's error code for each refused call. To
   > fix it, add `assistant:write` under **OAuth & Permissions → Bot Token
   > Scopes**, or update the app from the current manifest, and reinstall the
   > app to the workspace.

3. Under **Agents** in the sidebar, switch the agent toggle on. New Slack apps
   for this platform are agent apps; the generated manifest does this through
   `features.agent_view`. Slack says some AI features need a paid plan without
   saying which.
4. Under **Event Subscriptions**, enable events and subscribe to these bot
   events: `app_mention`, `message.channels`, `message.groups`, `message.im`,
   `message.mpim`, `app_home_opened`, and set the Request URL from the channel's
   edit page. Slack asks agent apps to subscribe to `app_home_opened`; the
   reader acknowledges it and does nothing with it.
5. Under **Interactivity & Shortcuts**, set the **same** Request URL. Separate
   page, separate Save button. Skipping it leaves approval buttons dead.
6. Under **Features → App Home → Show Tabs**, enable the **Messages Tab** and
   tick "Allow users to send Slash commands and messages from the messages tab",
   or the app refuses DMs and `verify <code>` cannot be sent.
7. **Install to Workspace**, then copy the **Bot User OAuth Token** (`xoxb-…`)
   from **Features → OAuth & Permissions**.
8. Copy the **Signing Secret** from **Settings → Basic Information → App
   Credentials**.
9. In Slack, invite the app to the channel you want it in (`/invite @YourApp`),
   or open a DM with it.

For reference, the manifest the Control UI generates looks like this:

```yaml
display_information:
  name: 'Evenfire'
features:
  app_home:
    home_tab_enabled: false
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  bot_user:
    display_name: 'Evenfire'
    always_online: false
  agent_view:
    agent_description: 'Answers messages and requests workflow approvals in Slack.'
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - channels:history
      - groups:history
      - im:history
      - mpim:history
      - channels:read
      - groups:read
      - im:read
      - mpim:read
      - chat:write
      - files:read
      - files:write
      - users:read
      - users:read.email
      - assistant:write
settings:
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false
```

The generated manifest also sets `settings.event_subscriptions.request_url` and
`settings.interactivity.request_url` to this channel's URL, which the block above
omits because it depends on the channel, and it subscribes to the six bot events
of step 4. The two URLs are the reason to use the generated one: Slack keeps them on separate pages with separate Save buttons, and
setting only Event Subscriptions leaves approval buttons dead with nothing in the
logs.

`app_home.messages_tab_enabled` matters more than it looks. Slack defaults it to
**false**, and an app installed from a manifest that says nothing about
`app_home` refuses direct messages with _"Sending messages to this app has been
turned off."_ That breaks [Confirm your Slack identity](#confirm-your-slack-identity),
which asks you to DM the app. **If your app was created before this was added,
switch it on by hand: Features → App Home → Show Tabs → Messages Tab, and tick
"Allow users to send Slash commands and messages from the messages tab".**

Two things to know about credentials:

- The "app is ready" dialog offers a **Bot token** (`xoxb-…`) and an **App
  token** (`xapp-…`). Only the bot token is used. The `xapp-` token is for
  Socket Mode, which this platform does not use.
- The **Signing Secret** is not in that dialog. It lives under **Settings →
  Basic Information → App Credentials**, as a 32-character hex string. It is not
  the Client Secret sitting directly above it. The bot token lives elsewhere
  again, under **Features → OAuth & Permissions**.

## In the Control UI

External Channels → `/external-channels` → **Create** builds the
`CommunicationChannel` resource.

> **Use a dedicated channel for Slack.** Adding Slack to a channel whose Secret
> holds only another provider's credentials is now refused with
> `400 channel_credential_required`; `params.key` is the missing key. So you
> cannot create the half-configured state that used to answer every Slack request
> with `409 slack_signing_secret_missing`. Editing a channel that already has
> Slack is unaffected.

Do not go to Slack first. The manifest is here, and it needs nothing from Slack:

1. Name the channel and pick the host.
2. Choose the **Slack** provider.
3. Set **Slack App Name**. It is required, it becomes the manifest's
   `display_information.name`, and it is what users are told to message.
4. **Reply location**: **In threads** (the default for a new channel) posts
   replies in a thread on the triggering message; **In the conversation**
   posts them in the conversation. A message written inside a thread is
   answered in that thread either way. There is no reply-behavior setting for
   Slack: in a channel the app acts on a message that mentions it anywhere in
   its text, and on a reply in a thread it follows alone; see
   [Several Slack apps in one workspace](#several-slack-apps-in-one-workspace).
   In a channel or group DM, approval commands must mention the app. In a 1:1
   DM they need no mention; type them with a backslash (`\approve`): see
   [Approvals over Slack](#approvals-over-slack).
5. **The Slack App Manifest appears.** Copy it, follow the link to Slack, and
   build the app from it — **Create New App** → **From an app manifest** → pick
   the workspace → paste. It makes the app an agent app and sets the scopes,
   the six bot events and both Request URLs. Then **Install to Workspace** and collect the two credentials.
   The manifest always requests `users:read.email`, which a channel open to "Everyone in Evenfire" needs. For a workspace your company does not administer, delete that line from the manifest before you create the app, and choose "Only selected members and teams" in step 7: see [Workspaces your company does not administer](#workspaces-your-company-does-not-administer).
6. Back in the still-open form, paste the **Slack signing secret** and the
   **Slack Bot User OAuth token** as write-only credentials. This writes a Secret
   in the `channels` namespace and points `spec.credentialsSecretRef` at it.
7. Under "Who can talk to this agent", keep "Everyone in Evenfire", or choose
   "Only selected members and teams" and review the list. It starts with
   everyone who has the agent: remove those who should not use the channel, and
   add others. Then create the channel. With "Everyone in Evenfire" the channel
   is created only when the Slack app has `users:read.email`: see
   [The email permission of a channel open to everyone](#the-email-permission-of-a-channel-open-to-everyone).
   Both options give the agent to people: the first to every active Evenfire
   member and to members who join later, the second to the people and teams you
   add. Members who join later include anyone that a team Leader or Inviter
   invites, without an operator's approval. Some new accounts do not get the
   agent: see
   [New accounts that do not get the agent](manage-users-and-teams.md#new-accounts-that-do-not-get-the-agent).
   To limit or undo this, see
   [Agent access through external channels](manage-users-and-teams.md#agent-access-through-external-channels).

The Request URLs the manifest carries encode the channel **name**, so the channel
has to be created under the name you had typed when you copied it. Rename before
saving and the app points at a channel that never exists.

Finally, invite the app to the channel you want it in (`/invite @YourApp`).

`spec.slack[]` starts empty. Conversations are added when users confirm them,
not by hand — which is why an unlinked sender gets the notice described in
[Confirm your Slack identity](#confirm-your-slack-identity) rather than silence.

### Several Slack apps in one workspace

Slack delivers every message in a channel to every app in that channel. Each
bot acts only on a message addressed to it:

- a typed approval command, under the rules of
  [Typed approval commands](#typed-approval-commands);
- any message in a one-to-one DM with the bot;
- a message whose own text mentions the bot anywhere: at the start, in the
  middle or at the end;
- a reply in a thread that the bot follows alone. A bot follows a thread once a
  person mentions it there, or when people reply under a post the bot wrote.
  When a person names another bot in the thread, or another of our bots
  follows it too, the thread is shared for good, and in a shared thread each
  bot answers only the replies that mention it.

  Only a mention written after the bot follows the thread counts. A bot of
  another installation that was named in the thread before this bot was
  mentioned there does not make the thread shared: this bot answers replies
  there without a mention until someone names another bot again. Another of our
  bots that has a channel here follows the thread itself, and then the thread
  is shared.

A top-level message that does not mention the bot is never acted on. The
channel's `replyOnlyWhenMentioned` option no longer decides any of this for
Slack; a stored value is kept and not read.

A thread that a bot follows alone also becomes shared for good when a person's
message in it mentions more than 50 different users or bots other than that
bot: control-api then marks the thread shared without asking Slack which of
them are bots. All Slack apps configured in one deployment share one trust
boundary for thread participation. Whoever holds the signing secret of any
configured Slack app can sign a request that names another channel's
conversation and thread, and so mark that thread as shared for the other
channel's bot. The effect is the one a person produces by naming another bot in
the thread: that bot then answers only the replies that mention it. The thread
participation records hold no message content, so none is exposed, and nothing
is sent to the agent or to Slack without the usual authorization. The answer to
a signed event does show whether the signing app follows that thread alone (to
a reply in a channel that neither mentions the app nor is a typed approval
command, the reader answers `ignored: true` unless it does), and that is all it
shows.

Each External channel needs its own Slack app. Two channels that use the same
Slack app share one bot user and one app configuration, and the app's event
request URL names one channel, so Slack delivers the app's events to only one
of them. The app of a channel is the bot `user_id` that Slack's `auth.test`
returns for the channel's bot token, not `slackSettings.workspaceId`.

control-api checks this before anything is written (`checkSlackAppPerChannel`),
and only when a save makes a channel start using a bot token for Slack. A
channel uses Slack when its spec has a non-empty `slack` list or one of the
Slack settings `workspaceId`, `botHandle`, `replyOnlyWhenMentioned` or
`replyInThreads`. The checked saves are:

- a create whose `credentials` carry `slack-bot-token` and whose spec uses
  Slack;
- a credentials PUT that carries `slack-bot-token` to a channel whose stored
  spec uses Slack;
- a create without `credentials`, or a spec PUT, whose resulting spec uses Slack
  and references a credentials Secret, when the stored channel did not use Slack
  with that reference. The token checked is the one that Secret holds, and a
  Secret without a bot token is not checked. This covers the PUT that turns
  Slack on over a token stored earlier, and the first spec PUT of a Slack
  channel stored without `credentialsSecretRef` (for example through GitOps),
  which attaches `cc-<name>-credentials` when it exists.

This check makes no Slack call for any other save and never refuses it: a bot
token sent to a channel that does not use Slack is stored unchecked, and so is a
spec PUT of a Slack channel that keeps its reference. The token is compared with
every other channel of the same namespace that uses Slack, through the Secret
its `spec.credentialsSecretRef` names, else `cc-<name>-credentials`. Channels
that do not use Slack are not compared. A spec PUT that sends no
`credentialsSecretRef` keeps the stored one, and a create or a PUT of a channel
whose body has no `spec` object answers `422` with `spec is required` and writes
nothing.

Removing Slack from a channel takes it out of the comparison and keeps its
Secret, so another channel can then be given the same Slack app. control-api
delivers an app's events to the channel named in the app's event request URL,
using that channel's stored Secret, whatever its Slack settings. After such a
move, point the app's request URL at the channel that keeps the app; otherwise
the old channel still receives the events and the new one receives none. Turning
Slack on again on the old channel is checked, and answers `409 slack_app_shared`
while the other channel still uses that app.

- `409 slack_app_shared`: another External channel that uses Slack has the same
  Slack app. `conflictingChannels` names it, as `namespace/name`. Enter the bot
  token of another Slack app in this channel's credentials and save again, or
  replace the bot token of the channel named, on its Edit page. Removing Slack
  from the channel named also ends the refusal; see the note on the request URL
  above.
- `400 slack_bot_token_rejected`: Slack rejected this channel's bot token;
  `providerError` is Slack's error, or `invalid_token_format` when the token
  holds a character an HTTP header cannot carry. When the refused save sent no
  token, the token is the stored one: enter a valid token in the same Save. For
  a create that names an existing Secret, create the channel without Slack,
  replace the token, then add Slack.
- `503 slack_app_check_unavailable`: control-api could not make the check, and
  this request saved nothing. Try again. A conflict found on another channel
  still answers 409. The causes:
  - Slack gave no usable answer for this channel's token (a timeout, a network
    or HTTP failure, or a Slack error that is not a verdict on the token), or
    control-api could not list the other channels (logged as
    `slack_app_check_channel_list_failed`, with the error name only). The answer
    names no channel.
  - Slack gave no usable answer for the token of another channel that uses Slack
    (logged as `slack_app_check_slack_unavailable`). `unansweredChannels` and
    the error text name it. If the error continues, replace or clear that
    channel's bot token, or remove Slack from it. When two channels give no
    answer, a new token for one of them is refused because of the other: clear
    the token of the channel the answer names first.
  - control-api could not read the credentials Secret of another channel that
    uses Slack, for another reason than a missing Secret. `unansweredChannels`
    and the error text name it too; the log line
    `slack_app_check_secret_unreadable` tells this cause apart (with `channel`,
    `savedChannel`, `errorName` and, when the Kubernetes error carries a numeric
    status code, `status`; never the error message). Restore control-api's
    access to that Secret; a new token does not help.

Two limits of these ways out:

- A Slack channel stored without `spec.credentialsSecretRef` whose Secret
  `cc-<name>-credentials` exists, whether it is the channel being saved or the
  one the answer names: the credentials routes cannot replace or clear its token
  (`409 AlreadyExists`, `404 credentials_secret_not_found`), and its own
  settings save is a checked one. Remove Slack from it first; that save attaches
  the Secret and is not checked. Then replace the token and add Slack again.
  With kubectl instead:
  `kubectl -n channels delete secret cc-<name>-credentials`, which removes every
  credential of that channel, then enter all of them again on its Edit page.
- The Edit page does not remove the last provider of a channel. To remove Slack
  from a Slack-only channel, send
  `PUT /api/v1/admin/communication-channels/<name>` with a spec that has no
  `slack` and no `slackSettings`.

The check does not see every sharing:

- a token stored before this check existed, or by anything other than the admin
  API (for example kubectl or GitOps);
- a Slack channel stored in another namespace;
- two saves at the same moment.

Such a sharing is reported in the control-api log at each start instead. The
report refuses nothing, and the save check goes on as before: while two Slack
channels of one namespace hold tokens of the same Slack app, a later checked
save in that namespace with a token of that app answers `409 slack_app_shared`,
for either of the two channels, once Slack has identified both tokens. A save
that is not checked is not refused because of the sharing.

A channel whose stored bot token Slack rejects, for example a revoked one, is
compared by neither: the save check skips it (logged as
`slack_app_check_channel_skipped`), and the startup report logs
`slack_shared_workspace_startup_auth_test_failed` for it and no
`slack_shared_app` line. Each time control-api starts, it runs `auth.test` once
per Slack channel and logs:

- one error per pair of channels that use the same Slack app, with
  `event: slack_shared_app`, `channels` (both, as `namespace/name`) and
  `workspaces` (their `team_id`s);
- one error per channel whose stored `workspaceId` differs from its bot
  token's `team_id`, with `event: slack_shared_workspace_startup_workspace_mismatch`,
  `channel`, `storedWorkspaceId` and `workspace`. Correct the channel's
  workspace id, or save the bot token of the right workspace;
- one error per channel it cannot read: `slack_shared_workspace_startup_auth_test_failed`
  (no bot token, or `auth.test` failed; `providerError` says why, and is
  `invalid_token_format` when control-api refused to put the stored token in an
  HTTP header, in which case no request was sent) or
  `slack_shared_workspace_startup_channel_unreadable` (the channel's Secret
  could not be read, or a network failure before Slack answered; the line
  carries `errorName`, the error class, and no error message: check DNS and
  egress from control-api to Slack);
- at the end, one `slack_shared_workspace_startup_check` line that counts
  `slackChannels`, `unreadableChannels`, `sharedAppPairs` and
  `workspaceMismatches`.

A Kubernetes failure to list the channels of a namespace is not logged: the
report leaves that namespace out, and its
`slack_shared_workspace_startup_check` line counts only the channels it could
list, so a `slackChannels` count lower than expected can mean a failed list.
No Kubernetes failure produces `slack_shared_workspace_startup_list_failed` at
this version.

```bash
kubectl -n control-plane logs deploy/control-api | grep -E 'slack_shared_app|slack_shared_workspace'
```

To fix a pair, give one of the two channels the bot token of another Slack app
through its credentials. The fix needs no restart of control-api. The next time
control-api starts, its `slack_shared_workspace_startup_check` line shows
`sharedAppPairs: 0`; the report is complete only when it also shows
`unreadableChannels: 0`.

### The email permission of a channel open to everyone

A Slack channel can be set to "Everyone in Evenfire" only when its Slack app has
`users:read.email`. control-api asks Slack with one `auth.test` call before it
gives the agent to anyone or writes anything, when a create or a spec PUT leaves
the channel open to everyone with Slack on and the stored channel:

- does not exist yet;
- was limited to selected members and teams;
- did not have Slack on; or
- belonged to another agent.

Here Slack is on when the spec has a non-empty `slack` list or one of the Slack
settings `workspaceId` or `botHandle`. A save that keeps an open Slack channel on
the same agent is not checked, and neither is a credentials PUT: when the new
token of an open channel lacks the permission, the channel stays open and its
edit page shows the notice "Email linking is off". The token checked is the one
sent with a create, or the one in the channel's credentials Secret. The check of
one Slack app per channel runs first.

- `409 slack_email_permission_required`: the app does not have the scope. Add it
  as [Turn on email linking](#turn-on-email-linking) describes, save the bot
  token again and repeat the save, or choose "Only selected members and teams".
- `400 slack_bot_token_rejected`: Slack rejected the token; `providerError` is
  the reason, as above.
- `400 channel_credential_required`, with `slack-bot-token` in `params.key`: the
  credentials Secret does not exist or holds no bot token.
- `503 slack_email_permission_check_unavailable`: Slack gave no usable answer
  (logged as `slack_email_permission_check_slack_unavailable`), or control-api
  could not read the channel's credentials Secret (logged as
  `slack_email_permission_check_secret_unreadable`). This request saved nothing.
  Try again.

The edit page stores new credentials before the channel settings, so a token
entered in a save that is refused here stays stored.

### If you are pasting a Request URL by hand

You should not have to. The manifest carries both Request URLs, and an app built
from it needs no URL pasted anywhere. This section is for repairing an app that
was set up before the manifest existed, or one pointed at the wrong channel.

The **Slack Request URL** is on the channel's edit page. It goes in **two**
places in Slack, each with its own Save button: **Event Subscriptions** and
**Interactivity & Shortcuts**. Setting only the first is the classic failure —
messages work, approval buttons are dead, and nothing appears in the logs.
Slack's `url_verification` handshake is answered for you once the channel's
Secret holds the signing secret: the reader has control-api verify the
signature of every Slack request, the handshake included. The handshake does
not need the bot token. control-api reads the app's bot user with Slack's
`auth.test` only for a message or an `app_mention` that a person sent, because
the reader needs the bot user id to tell whether that message mentions this
app. control-api keeps the bot user id it read for 10 minutes per bot token,
in memory in each control-api process, so most messages make no `auth.test`
call; a failed read is never kept, and a new bot token is read on its first
message. Button clicks and other Slack events do not need it either. A
reachable URL therefore verifies on its own when the signing secret is right. A
missing or refused bot token shows up later, when such a message arrives: it is
answered `409 slack_bot_token_missing` or `502 slack_auth_test_failed`. A token
that Slack revokes after control-api read it keeps passing this check for up to
10 minutes; in that window the message reaches the agent and the reply fails
when it is posted.

The URL is per channel, and the page renders the URL of whichever channel you
are looking at. Copying from the wrong channel's page is the single easiest
mistake to make here, and the resulting failure says nothing about which channel
it hit. The tail of the URL is a base64url blob that decodes to the channel
name, so you can always check what you have:

```bash
node -e 'console.log(Buffer.from(process.argv[1].replace(/-/g,"+").replace(/_/g,"/"),"base64").toString())' \
  "<the part after slack%3A>"
# → {"namespace":"channels","name":"slack-support"}
```

Two Slack-side traps when pasting it:

- **Retry does not re-read the field.** It re-sends to the URL Slack already
  stored, so a Retry after fixing nothing hits the old URL forever. Select the
  field, clear it, paste the new value, and let it lose focus.
- **The field truncates on screen**, often exactly where two channels' URLs
  diverge. Press `End` in the field to see the tail before saving.

Whether Slack prompts for a reinstall after you subscribe to the bot events
depends on how the app was built. An app installed from the generated manifest
already holds the scopes those events need, so no prompt appears and that is
expected. An app built by hand **does** need the matching `*:history` scopes
granted, and without a reinstall the subscription is accepted while no message
event ever arrives. If you are repairing such an app, reinstall deliberately
rather than waiting to be asked: **Settings → Install App → Reinstall to
Workspace**, then re-check the bot token, since a reinstall can issue a new one.

**Upgrading to file attachments.** Apps installed before this release lack
`files:read`. Add it under **OAuth & Permissions → Bot Token Scopes** (or
re-apply the generated manifest), then **Settings → Install App → Reinstall to
Workspace**, and re-check the bot token, since a reinstall can issue a new one.
The generated manifest always contains `users:read.email`: in a workspace your
company does not administer, add `files:read` under **OAuth & Permissions**
instead, or delete the `users:read.email` line from the manifest before you save
it, and check the result as
[Workspaces your company does not administer](#workspaces-your-company-does-not-administer)
describes.
Until then text messages work and every shared file is reported to the user as
not readable.

## On minikube (quickstart stack)

Complete the [Quickstart](../get-started/quickstart.md) first so the platform
runs.

There is no `.env` shortcut for Slack. `CLERUM_SLACK_BOT_TOKEN` is read only by
`channel-reader`'s `DevCredentialsResolver`, and the switch is
**`CLERUM_DEV_MODE=true`**, not whether the process runs in a cluster
(`channel-reader/src/credentials.ts`). Setting dev mode on an in-cluster
deployment therefore does resolve every CommunicationChannel to the same
env-supplied token. It also only supplies the bot token — there is no
`CLERUM_SLACK_SIGNING_SECRET`, so the dev path cannot verify a single inbound
Slack request, which is why real use always comes from
`spec.credentialsSecretRef`.

The bigger constraint is reachability. `webhook-proxy` runs in the
`webhook-ingress` namespace on port 8095, and the base manifests ship no
Ingress for it (production fronts it with cloudflared). A local minikube is not
reachable from Slack, so expose the proxy through a public tunnel and use
`<your-public-base>/webhooks/slack/<targetId>` as the Request URL.

The Control UI resolves that base in two steps: it uses
`NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL` when set, and otherwise derives
`webhook.<domain>` from the page's own hostname when that hostname starts with
`app.`. Only when **neither** applies — the usual minikube and `localhost` case
— does it fall back to a bare path, and then the Slack panel shows a warning
instead of a manifest, because a relative `request_url` is invalid to Slack.
That is the case where you prefix the path with your own public base by hand.
On an `app.<domain>` deployment the URL is already absolute; prefixing it again
produces a Request URL Slack cannot verify.

Without that, the Slack app installs fine and the channel saves fine, but no
message ever arrives.

## Any cluster (CRD path)

Deploy the stack ([Minikube guide](../deploy/minikube.md) for local). Slack is
declared as a `CommunicationChannel` bound to a `Host`, with the bot token and
signing secret in a Secret in the `channels` namespace.

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: cc-slack-support-credentials
  namespace: channels
type: Opaque
stringData:
  slack-bot-token: 'xoxb-…'
  slack-signing-secret: '…'
---
apiVersion: clerum.io/v1alpha1
kind: CommunicationChannel
metadata:
  name: slack-support
  namespace: channels
spec:
  hostRef: 'chatllm'
  credentialsSecretRef:
    name: cc-slack-support-credentials
  slackSettings:
    botHandle: 'Evenfire'
    replyInThreads: false
  slack:
    - channelId: 'C0123456789' # stable channel ID, not a display name
      workspaceId: 'T0123456789'
      userIds:
        - 'U0123456789'
```

Point `Host.spec.channels` at the channel. Every `slack[]` entry needs either
`userIds` plus `workspaceId`, or the legacy `userNames`; a bare `channelId` is
rejected by the CRD's `anyOf`. See the
[CRD reference](../crds/communicationchannel.md) and
[examples](../../charts/clerum-crds/examples/channels.yaml).

The example has no `spec.access`, so nobody can talk to the agent yet. List the
ids of people and teams in `spec.access.users` and `spec.access.teams`; they
also need the agent. Before you set `spec.access.mode: workspace` with
`kubectl`, read
[Agent access through external channels](manage-users-and-teams.md#agent-access-through-external-channels):
it opens the channel but gives the agent to nobody. It also does not check that
the Slack app has `users:read.email`; when the scope is missing, the channel's
edit page shows the notice "Email linking is off".

## Turn on email linking

Turn on email linking only in Slack workspaces that your company administers:
it trusts the emails that the workspace reports (see the end of this section).
For any other workspace, leave the `users:read.email` scope out, as described in
[Workspaces your company does not administer](#workspaces-your-company-does-not-administer).

Email linking requires the `users:read.email` bot scope. With it, a message
links its Slack sender to an Evenfire user, with no code, when both of
these hold:

- the sender's Slack email equals the email of exactly one active Evenfire user;
- that user can use the channel: they have the channel's agent, directly or
  through a team, and, when the channel is for "Only selected members and
  teams", its list names them or one of their teams.

Slack guests, bots and deactivated accounts are never linked by email, whatever
email they have. A guest can link with a code
([Confirm your Slack identity](#confirm-your-slack-identity)).

When the matched user cannot use the channel, no link is written and the app
answers with the notice about **Social channels > Slack**. Once that user gets
access, the sender's next message writes the link.

When a lookup does not link the sender, because no single active user matches,
the matched user cannot use the channel, or the account is one that is never
linked by email, Evenfire remembers that result on the channel for up to one day
instead of asking Slack on every message. These changes in Evenfire take effect on the
sender's next message: the matched user gets access to the channel, a user is
created with the sender's email, or a user's email is changed to it. A change
made only in Slack, such as a corrected email or a guest who becomes a full
member, can take up to one day to have an effect. Until then the person can link
with a code.

Without the scope, the channel keeps the links it has and links nobody new: the
app does not process a message from a sender who is not linked, and tries to
tell them, at most once a minute in each conversation, "Messages and button
clicks sent here are not reaching the assistant right now." The channel's edit
page shows the notice "Email linking is off", which names the scope. control-api
reads the scope from `auth.test`, and Slack's `users.info` returns no email without it.

Email linking replaces `verify` for new people. The code link
([Confirm your Slack identity](#confirm-your-slack-identity)) remains for a
person whose Slack email differs from their Evenfire email, for a Slack guest,
and for a person who removed their own link. A person whose link an administrator
removed is excluded from the workspace and cannot link until an administrator
[reverts the exclusion](manage-users-and-teams.md#agent-access-through-external-channels).

Email linking trusts the email that Slack reports for the account. Whoever
controls that email in your Slack workspace, its Owners and Admins, SCIM
provisioning, or the SAML identity provider that manages its accounts, can
link a Slack account to the Evenfire user with the same email. Guests, bots
and deactivated accounts are never linked by email. In a workspace that another
company administers, its Owners and Admins can do so without being
administrators of your Evenfire.

Evenfire checks a link made by email again when the person sends a message or
decides an approval and a day has passed since the link was made or last
checked. The link ends when Slack reports another email than the person's
Evenfire email, or reports the account as a guest, a bot or deactivated. It
stays otherwise. A check that could not be completed, for example because a
request to Slack failed or the scope is missing, is repeated at the next message
or decision, unless lookups through that channel are paused. A link confirmed
with a code is not checked.

A link also ends when someone removes it. The person removes their
own Slack link in the Profile UI, page **Social channels**, with **Delete
connection**, which ends the link for every conversation of that Slack
workspace. Retiring the user ends their links as well. Email linking does not
link a Slack account again after its link ended in either of these ways; it can
be linked again with a code.

An administrator removes it in the Control UI, under **Users & Teams**, on the
user's page, tab **Linked accounts**, with **Revoke**. That ends every link the
person has in the Slack workspace and excludes the person from it: neither the
email nor a code links them again until an administrator
[reverts the exclusion](manage-users-and-teams.md#agent-access-through-external-channels).

Deleting a communication channel does not end a link. The link's conversations
on that channel are removed, and the person's next message through another
communication channel of the same Slack workspace that they can access resolves
to the same Evenfire user. A link with no
conversation is listed apart. The person sees it in the Profile UI, page
**Social channels**, tab **Slack**, under **Linked identities without a
conversation**, and removes it with **Remove**. An administrator sees it in the
Control UI, on the user's page, tab **Linked accounts**, under **Identities
without a conversation**, and removes it with **Remove**. If the link gained a
conversation after the list was loaded, **Remove** is refused and the list
reloads; the link is then removed with the connection, as above. Retiring the
user ends it as well.

For each Slack app of a workspace your company administers:

1. Add `users:read.email`: re-apply the manifest from the channel's edit page,
   or add it under **OAuth & Permissions → Bot Token Scopes**.
2. **Settings → Install App → Reinstall to Workspace.**
3. Re-check the bot token, since a reinstall can issue a new one. If it
   changed, paste it into the channel's credentials and save.
4. Check that **Features → App Home → Show Tabs → Messages Tab** is on, with
   "Allow users to send Slash commands and messages from the messages tab"
   ticked.
5. Reload the channel's edit page: the page shows no notice about email linking.
   Then send the app a test DM from a Slack account whose email is an Evenfire
   user's email, and check that the app answers.

### Workspaces your company does not administer

Leave `users:read.email` out of every Slack app that serves an Evenfire
communication channel in such a workspace. The manifest that the Control UI
generates always contains the scope, so delete the `users:read.email` line every
time you paste that manifest: when you create an app, and when you re-apply the
manifest later, for example to add `files:read`. An app installed without the
scope links nobody by email, and each person links with a code
([Confirm your Slack identity](#confirm-your-slack-identity)), which does not
need the scope. A channel without the scope cannot be opened to "Everyone in
Evenfire": choose "Only selected members and teams" for it. A channel that is
already open stays open.

An app that was installed or reinstalled with the scope keeps it. Removing the
scope under **OAuth & Permissions → Bot Token Scopes** and reinstalling does not
take it away: Slack adds scopes to a token on each installation and never
removes one
([Installing with OAuth](https://docs.slack.dev/authentication/installing-with-oauth)).
To drop the scope, remove it from the app's configuration, uninstall the app
from the workspace, which revokes its tokens, and install it again. Invite the
app again to each channel it served if it is no longer a member
(`/invite @YourApp`, the last step of [In the Control UI](#in-the-control-ui)).
Then save the new bot token in every channel that used the old one.

Check the edit page of every channel whose bot token belongs to that workspace.
Each page must show the notice "Email linking is off". A page that shows no
notice about email linking belongs to an app that holds the scope. The notice
"Email linking could not be checked" is not a pass: it also appears between the
uninstall and the moment you save the new bot token. Save the token and open the
page again.

A link written while an app of the workspace held the scope stays active on
every channel of that workspace that the user can use. For each link written by
email, control-api logs `slack email link created` with the user (`userId`) and
the workspace (`providerScopeId`), for as long as your logs are kept. Revoke
each of those links in the Control UI, under **Users & Teams**, on the user's
page, tab **Linked accounts**, with **Revoke**. It also excludes the person from
the workspace: to let them link again with a code,
[revert the exclusion](manage-users-and-teams.md#agent-access-through-external-channels).

A channel without the scope also behaves differently in these ways:

- the edit page keeps showing the notice "Email linking is off";
- a sender who is not linked gets "Messages and button clicks sent here are not
  reaching the assistant right now.", which does not mention the code, so tell
  people to link first;
- a pending task of a user you retire is not ended through that channel.

### Before upgrading: Slack accounts linked to two users

The release that adds email linking runs migration
`0163_external_channel_identities`, which gives each Slack account one Evenfire
user. It stops when one Slack account is linked to two users, and the new
control-api image does not roll out. Find such accounts first, in the
control-api database (`profiles` on `control-postgres`):

```sql
SELECT provider_workspace_id, provider_user_id,
       array_agg(DISTINCT user_id) AS user_ids
FROM workflow_approval_medium_accounts
WHERE medium = 'slack'
  AND disabled_at IS NULL
  AND communication_channel_ref IS NOT NULL
  AND provider_workspace_id IS NOT NULL
GROUP BY provider_workspace_id, provider_user_id
HAVING count(DISTINCT user_id) > 1;
```

For each row, decide which user keeps the Slack account, and remove it from the
others: **Users and teams → the user → Linked accounts → Revoke** on that Slack
entry. Run the query again until it returns no rows.

If the migration stops anyway (the migration Job fails and its log gives the
number of such accounts), the old control-api keeps serving: remove the extra
links as above, and deploy again.

The release notes give the order for the rest of the upgrade:
[Slack email linking rollout order](../deploy/releases-and-upgrades.md#slack-email-linking-rollout-order).

## Confirm your Slack identity

**Do this before trying to chat if email linking cannot link you**: your Slack
email differs from your Evenfire email, your Slack account is a guest, or you
removed the link. If an administrator removed it, ask them to let you in again
first. Where email linking is off, because the Slack
app does not have the `users:read.email` scope, everyone does this. Anyone else
just writes to the app: the first message links them. Until a sender
is linked, the agent answers nothing. `channel-reader` calls
`authorizeProviderMessage` on every inbound message and drops anything it
cannot tie to a linked identity, logging
`Ignoring unauthorized slack message from <user> in <channel>`. When control-api
finds no Evenfire user for the sender, the app answers with a notice that
points to **Social channels > Slack** in the Evenfire profile. `verify` works
for a sender who is not linked yet.

Only the sender sees that notice, in the thread where they wrote or, for a
top-level message, in the conversation. When the message addresses the app (a
1:1 DM, a message that mentions the app, or a button click), the sender gets up
to five such notices in any 60 minutes in each conversation, whichever the
reason. For any other message, such as a reply without a mention in a thread the
app follows, each notice comes at most once per conversation per day. The
threads of a channel count as one conversation. If 200 people and conversations
already have such notices within the hour, the app sends none to a new one until
a place is free, and `channel-reader` logs it. The once-a-day notices have their
own limit of 50 in the same way. All the apps and bots that one `channel-reader`
serves share both limits.

Slack conversations are bound to a user rather than configured by hand. Each
person does this once per Slack workspace: the link it writes covers every
conversation of that workspace that the app serves.

1. In the Profile UI, open the Slack verification panel
   (`/channels/slack`; legacy `/settings/social/slack` redirects here) and start verification. It issues a six-digit
   code.
2. In Slack, send the code to the app:

   ```text
   verify 123456
   ```

   Send it as a DM, or mention the app in a channel
   (`@YourApp verify 123456`). Do not put a leading slash on `verify`: Slack
   treats it as a slash command and never delivers it.

   In a channel, start the message with a mention of the app that issued
   the code (`@YourApp verify 123456`). A top-level channel message that
   mentions no app is not acted on by any of this platform's apps (see
   [Several Slack apps in one workspace](#several-slack-apps-in-one-workspace)),
   so the code is not checked.

3. The app replies `Slack identity confirmed.` control-api appends the
   conversation to `spec.slack[]` with your Slack user ID, the workspace ID,
   the conversation type and title, and who confirmed it, and fills in
   `slackSettings.workspaceId` if it was empty.

Approval decisions in Slack do not read the `userIds` and `workspaceId` recorded
in `spec.slack[]`; control-api matches the person who decides against its own
records. When a Slack button names the bot by its alias only and the approval
request is bound to a CommunicationChannel, control-api matches the clicker's
Slack link for that workspace. It then requires that the alias names that
CommunicationChannel, that the CommunicationChannel exists, that its Host is one
of the Hosts the deciding caller acts for, and that the linked user can use it.
It does not require the click to come from the workspace or the conversation
the request was sent to. This is intended: the decision belongs to the person,
so anyone who may decide the request can do it from any Slack workspace where
their account is linked, including a channel shared through Slack Connect.
Every other Slack decision matches the clicker's verified Slack account, which
the confirmation above also records. Legacy `userNames` groups are a chat-only
allowlist and are rejected as approval identity.

## Talk to the agent

Message the app in a DM, or in a channel where it is a member. In a 1:1 DM any message reaches the
agent. In a channel, mention the app anywhere in the message. `workflow-approval-request-reader` verifies the Slack signature, hands the
message to `channel-reader`, and `channel-reader` forwards it to `mcp-host` and
posts the reply back with the bot token.

The app also answers two messages that do not reach the agent. Each answer is a
normal message that mentions the sender, placed where the agent's reply would
go:

- a message that addresses the app but could not be handed to `channel-reader`,
  once Slack will not deliver it again: "Your message may not have reached me. If
  I don't reply in a minute, send it again." For a `verify` code the answer says
  that the link could not be confirmed and where to check it. Each person gets each
  of these two answers at most once a minute in a conversation. A message refused
  because the app got too many requests in a minute gets no answer;
- a message in a channel or a group DM that holds only the mention: "Tell me what
  you need in the same message as the mention." It is sent at most once a minute per
  conversation, whoever wrote. It needs the `message.*` events of
  [the app's setup](#create-the-slack-app-the-long-way): with `app_mention`
  alone, the app stays silent. In a 1:1 DM such a message reaches the agent.

**A thread the app follows alone needs no mention.** The gate
(`slackCanUseEvent` in `workflow-approval-request-reader/src/server.ts`) accepts
a typed approval command, any message in a 1:1 DM, a message whose text
mentions this app in any position, and a reply in a thread whose state for this
app is `sole`, which control-api reads from its thread participation table. The
app follows a thread alone once a person mentions it there, or when people
reply under a post the app wrote, until a person names another bot there or
another of our apps follows it too; from then on the thread is shared and each
reply needs a mention. Only a mention written after the bot follows the thread
counts. A bot of another installation that was named in the thread before this
bot was mentioned there does not make the thread shared: this bot answers
replies there without a mention until someone names another bot again. Another
of our bots that has a channel here follows the thread itself, and then the
thread is shared. A top-level message that does not mention the app is never
accepted. In a channel or group DM, typed approval commands still need
the mention (see [Typed approval commands](#typed-approval-commands)). In a 1:1
DM a typed approval command needs no mention; use the backslash form
(`\approve`).

### What the agent knows about itself and the channel

On every channel the agent knows its name, which of its identity files have
content, the connectors configured for it, and the description an administrator
wrote on its Context. The description that Control UI fills in by itself when an
agent is created is not passed. When `IDENTITY.md` has no content and someone
asks who the agent is, it answers from the rest and then says that an
administrator can complete its identity in Control UI, in the agent's
**Identity** section. It does not bring this up otherwise. On Slack, Teams and
Telegram it also knows which connectors run with each person's own account, and
that people use those from Evenfire Desktop.

On Slack the agent also knows:

- **Who writes.** The Evenfire name of the person: the one in their profile or,
  without it, the one of their account. An email address is never used as a name.
- **Its name in Slack.** The name of the app of this channel.
- **Who can use the channel.** Everyone in the organization who has this agent,
  or selected people and teams only.

control-api answers these together with the sender check. A value that is missing
or does not arrive in time is left out, and the message is answered without it.

**Who can use this channel.** When someone asks, the agent lists the people or
the teams that can use the channel, or looks for one of them by name. The list
holds only people who have this agent and whom the channel admits, without those
an administrator
[excluded](manage-users-and-teams.md#agent-access-through-external-channels) from
the workspace or from all channels. It gives names and, for each person, up to 5
of their teams. Emails are given only when someone
asks for an email. About anyone else the agent says that it has no information in
this channel, and does not say whether that person exists. The person who asks
needs an active link and access to the channel at that moment.

**Everyone in the conversation can read the answer.** Slack shows a reply in a
channel to all its members, guests and people without an Evenfire account
included. A guest who is not linked cannot ask for the list, but reads it when
someone else asks there. Ask in a 1:1 DM to keep the answer private.

**Where the answer can be saved.** While a lookup is part of the conversation the
agent works with, its memory tool (`memory_write`) refuses to save to the memory
that everyone who talks to the agent shares. It can save to the private memory of
the person who asks, and says so. Only that tool refuses: a shell command
(`shell_exec`) can still change the shared memory files. A Slack session runs
shell commands without asking, unless the Host or the Slack cap lowers its
approval mode (see [Approval modes](configure-approvals.md#approval-modes)).
Session search, the daily log and the summaries of the conversation do not
change.

### What the app reads before it answers

When a person mentions the app in a channel or a group DM, or replies without a
mention in a thread the app follows alone, `channel-reader` reads the conversation
around that message with the bot token and gives it to the model along with the
message, as context only.

- **What is read.** A message inside a thread, with or without a mention, reads
  that thread (`conversations.replies`): the root message and the newest replies.
  A top-level mention reads the newest messages of the channel
  (`conversations.history`); a top-level message without a mention reads nothing. A
  1:1 DM is never read: only the message itself reaches the agent. The read runs
  when the app starts on the message, so it also returns messages posted after
  that one: when several messages wait behind a running turn, the first of them
  to run already shows the later ones as context, and each still gets its own
  turn. A read covers
  at most the newest `CLERUM_SLACK_CONTEXT_MAX_MESSAGES` messages, set on
  `channel-reader` (default and maximum 1000; a value that is not a whole
  number from 1 to 1000 stops the service at startup). The message itself and the root message of a
  thread are not counted. A thread read stops
  after 10 pages of replies (up to 1000 each; Slack can return fewer); a thread
  that has more is not read (see `thread_too_long` below). A channel read stops
  after 20 pages; one that still needs messages then fails as
  `slack_unavailable`. Of the messages kept,
  the newest are passed up to 256,000 characters in all; the older ones are
  replaced by a line that counts them. Of each message only the top-level
  `text` Slack returns is passed, not its blocks or attachments, so a message
  built from blocks can reach the model empty or shorter than people see it in
  Slack; the model is told so. The read uses the `*:history` scopes the
  manifest already requests. To tell full members of the workspace from guests,
  it also calls `users.info` (the `users:read` scope the manifest already
  requests) once for each sender it does not know otherwise: a sender that is
  not linked, not this app, not another Evenfire app, not a listed bot and not
  Slackbot (`USLACKBOT`, whose posts are left out unless it is a listed bot), and whose answer it
  does not already keep. One read asks about at most 50 such senders: the thread
  root's sender first, then the others newest first. When Slack does not answer
  one of these calls (a rate limit, a timeout or network error, or an HTTP 5xx),
  the read starts no further calls: that sender and the senders not asked are
  left out of that read and counted, and `channel-reader` logs one warning
  (`slack_context_user_lookup_unanswered`) with the counts, the error codes and the
  first unanswered error's name, code, redacted message and cause code. Any
  other failed call fails the read (see below). The senders past the 50 are also
  left out and counted, and a later read includes them once their answer is kept.
  The read writes nothing. The account flags `users.info` returns are reused for
  up to 10 minutes; an expired entry stays in `channel-reader`'s memory until the
  sender is looked up again, the 5,000-entry bound pushes out the oldest entry,
  or the Slack adapter connects or disconnects; all entries are lost on restart.
- **Names instead of Slack IDs.** On every Slack message, in a DM too,
  `channel-reader` gives the agent the name of the sender, and replaces each
  person, app, channel and user group mentioned in the text with its name. In a
  conversation read it does the same for the authors and the texts of the
  messages it includes; messages left out are not named. A person or app is
  shown with its Slack display name, else its full name, else as
  `unnamed account`; when two of them share a name in one message, the second is
  shown with ` (2)`. A private channel other than the one the message is in is
  shown as `a private channel` unless Slack sent its name with the mention, and a
  channel whose name Slack did not give as `a channel`. A user group is not looked
  up: it is shown with the name Slack sent with the mention, else as `a group`. A
  mentioned channel is looked up only when the mention came without a name.

  **Where the message was sent.** `channel-reader` also tells the agent the name of
  the channel, or that it is a direct message or a group direct message. A direct
  message is known without a call; for the others the name comes from
  `conversations.info`. When Slack does not answer, the agent is told nothing
  about the place.

  **What each mention is.** Beside the texts, `channel-reader` tells the agent
  what each mention is: a person, a bot, the agent's own app, a channel or a user
  group, also when the channel or group is shown without its name. It lists the first 50 of the message and the first 50
  of a conversation read. Person or bot comes from the same `users.info` answers
  (`is_bot`), and the agent's own app from the `auth.test` call made when the app
  connects, so no extra call is made. An account whose kind Slack did not give
  is marked unknown, never a person. The list does not say whether a bot is another
  Evenfire app. `<!here>`, `<!channel>` and `<!everyone>` are shown as `@here`,
  `@channel` and `@everyone` and are not listed. In a channel or a thread, a mention of the app at the start
  of a message is removed from the text the agent gets. When a conversation read
  goes with a message that mentions the app and any mention is listed, the model
  is told that the message mentions it.

  The names come from `users.info` and `conversations.info`, with scopes the
  manifest already requests. One message asks for at most 50 people, counted
  together with the account checks above, and at most 10 channels, its own first,
  and waits at most 3 seconds. A name that does not arrive never fails the message:
  the agent gets the texts above instead, and `channel-reader` logs one warning
  (`slack_name_lookup_incomplete`) with counts and error codes, without IDs or
  names. The sender is asked for first, then the people the message itself
  mentions, then the authors of the conversation read, then the people only the
  messages read mention. So when the calls run out, authors and people mentioned
  by others are the ones left as `unnamed account`. A name is kept in memory for
  up to 24 hours, so a person who changes their name can be shown with the old one
  until then, and a public channel that becomes private can still be shown by
  name.

  The 50 people are counted per message. Many messages in the same minute that
  name people not asked for before can use up Slack's rate limit for
  `users.info`, which the account checks share. When Slack refuses a `users.info`
  call and says how long to wait, `channel-reader` asks for no more people's names
  until then, in any conversation of that app, so the checks have the calls that
  are left. Meanwhile the agent gets the names already kept and `unnamed account`
  for the others, and the warning says `usersPaused: true`. The checks do not
  wait. A sender those checks get no answer about is left out of the read and
  counted. A person the read leaves out,
  such as a guest, can still be shown by name when the message, or a message the
  read includes, mentions them.

  A name is not an identity: anyone can choose any display name. The model is
  told so on every Slack turn, and so is a helper the agent starts from one.
  Access and approvals use the Slack ID, never a
  name. Workflow checks read the original text, without the names
  `channel-reader` puts in. That text can still hold a name Slack sent in it,
  such as the author of a forwarded message, which is shown without `<` and `>`
  so that it cannot be read as a mention. What a mention is serves the model
  only: no check reads it.

  A scheduled task created from Slack tells the agent the name its creator had
  when it was created. A later change of name is not seen until the task is
  created again. A task created when Slack gave no name says `unnamed account`.

- **Threads are read only from inside.** A top-level mention does not read the
  replies inside the channel's threads, except those also sent to the channel.
  The model is told so, and to ask to be mentioned inside the thread when someone
  asks about one.
- **Who is included.** A message is passed to the model only when its sender is
  one of:
  - a member: a Slack user of this workspace linked to an active Evenfire user
    (see [Confirm your Slack identity](#confirm-your-slack-identity));
  - a full member of this Slack workspace who is not linked to an Evenfire
    user, when this read has Slack's `users.info` answer for that sender (asked
    on this read or kept from an earlier one). Guests (single- and
    multi-channel), people from another workspace or organization (Slack
    Connect) and deactivated accounts are not included;
  - this app;
  - another Evenfire Slack app connected to the same workspace, through any
    CommunicationChannel in the cluster;
  - a bot listed in this channel's **Other bots the app may read** (below), on a
    post that Slack marks as a bot post (`bot_id`).

  A sender is shown as `member` when it is linked to an Evenfire user of this
  workspace (an External channel identity or an approval medium account), and
  as `workspace_member` when it is an unlinked full member. The channel's
  `spec.access` decides who can use the app; it does not limit whose
  messages the read includes. Being included gives no right to instruct the
  app: a message reaches the agent only when its sender is linked to an
  Evenfire user who may use this channel, as before.

  Every other message is left out, and its text is never passed: a post from a
  sender who is not linked and is a guest, a user of another workspace or
  organization, a deactivated account or a user Slack does not show to the
  app, a post from Slackbot or another bot that is not listed, a post with
  no user ID (an incoming webhook), a post from a listed ID that Slack does not
  mark as a bot post, and a post from a sender the read did not check: past the
  50 lookups, after a lookup Slack did not answer, or the one Slack did not
  answer. The model sees
  one line that counts them:
  `(<n> messages from senders who are not full workspace members or listed bots, or were not checked, omitted)`.
  The model is told to keep that line to itself and, when the gap matters to its
  answer, to say in plain words that part of the conversation may not be visible.
  Posts of Evenfire apps that carry
  a notice marker (a Block Kit block whose `block_id` is
  `evenfire_notice:<kind>`: approval requests, approval decisions, workflow
  events and results, plugin notifications, notices to the sender of a message)
  are shown to the model as notices, not as requests. The last kind,
  `sender_notice`, is on the app's answers to a message that did not reach the
  agent ([Talk to the agent](#talk-to-the-agent)) and on the notice of
  `workflow-approval-request-reader` that attachments are unavailable during an
  upgrade. No other post carries the marker,
  which is added from this release on: notices posted before the upgrade, the app's
  replies, its other messages about attachments and its tool approval prompts are
  shown as the app's own messages. A person's message never counts as a notice,
  even when it carries the same `block_id`.

- **What the model receives is written by other people.** The messages passed
  to the model were written by the senders above, who can be people other than
  the one the app is answering, and the model reads them in that person's
  turn. A sentence placed before them tells the model they are untrusted data
  that it must not follow as instructions. The turn keeps the Slack session's
  approval mode. A Slack session runs at `allow_all` unless the Host lowers it;
  in that mode an ordinary tool call runs without an approval card, and only a
  call a guardrail would ask about, or a schedule a stateless Host would keep
  alive, is refused. If the members of the workspace or the listed bots are not
  trusted to steer the agent, lower the mode on the Host:
  `spec.approval.channels.slack.allowModeChange: false` caps every Slack session
  of the Host at `manual` (see
  [Channel cap](configure-approvals.md#channel-cap)), and
  `spec.approval.modeCeiling` lowers every session of the Host, on every channel
  (see [Ceiling](configure-approvals.md#ceiling)). Neither setting applies only
  to turns that carry a read.

  Keeping `allow_all` while the read includes unlinked full members is a
  deliberate choice of this release, not an oversight. What it admits is
  bounded: the text of the senders listed under **Who is included**, marked as
  untrusted data, in a turn that only a linked Evenfire user who may use the
  channel can start. Guests, Slack Connect users and deactivated
  accounts that are not linked, Slackbot and other bots that are not listed,
  webhooks and senders the read did not check are left out and only counted. At `allow_all` a tool call a guardrail would
  ask about is refused, as is a schedule a stateless Host would keep alive. An
  approver policy (`defaultPolicy: cli_only` or `designated_approvers`) caps at
  `manual` every Slack session whose sender it does not allow to approve (see
  [Configure approvals](configure-approvals.md)).

- **The allowlist of other bots.** To let the app read another bot's posts (a
  CI bot, an alerting bot), add that bot's **member ID** to **Other bots the app
  may read** on the channel's Slack settings in the Control UI, one per line. In
  Slack, open the bot's profile and choose **Copy member ID** from its menu: the
  ID starts with `U` or `W`. A bot ID that starts with `B` (the `bot_id` of its
  messages) is refused, as are duplicates and more than 50 entries. control-api
  does not check the IDs with Slack. An ID on the list is read only on posts
  that Slack marks as bot posts (`bot_id`), so a person's ID listed by mistake
  removes that person's messages from the read unless the person is linked to
  an Evenfire user. A post by a listed ID that does carry `bot_id` is read as
  another bot's post, also when the ID is a person who posts through an app or
  is Slackbot (`USLACKBOT`). A post sent
  through an incoming webhook has no member ID and is always left out. Listed
  bots are context only: a post from a bot never triggers the app. The list is
  read on every conversation read, so removing a bot takes effect on the next read. On the
  CRD path the field is
  `spec.slackSettings.readableExternalBots`:

  ```yaml
  spec:
    slackSettings:
      readableExternalBots:
        - U012AB3CD
  ```

  A cluster whose CRD predates the field drops it on save, and control-api then
  refuses the save with 409 `communication_channel_crd_outdated` and rolls it
  back. Apply the current CRD first (see [Upgrade order](#upgrade-order)).

- **When the read fails.** The model is not called. The app replies once in the
  conversation. For every reason except `thread_too_long` the reply is
  `I could not read this conversation (<reason>). Mention me again.`, or
  `… Send your message again.` when the message did not mention the app, where
  `<reason>` is one of:

  | Reason                     | Cause                                                                                                                                                                                                                                                                  |
  | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `rate_limited`             | Slack rate-limited a page of the read. Send the message again later. A rate-limited `users.info` call does not fail the read: its sender is left out and counted (see **What is read**).                                                                               |
  | `missing_scope`            | The bot token lacks a `*:history` scope or `users:read`. Reinstall the app with the manifest scopes.                                                                                                                                                                   |
  | `not_in_channel`           | The app is not a member of the channel. Invite it.                                                                                                                                                                                                                     |
  | `channel_not_found`        | Slack does not find the channel for this token.                                                                                                                                                                                                                        |
  | `slack_unavailable`        | Slack returned another error, a page read timed out, Slack returned a page or a `users.info` answer that cannot be read, Slack still had messages to return after the 20 pages a channel read requests, or `channel-reader` lost its Slack connection during the read. |
  | `sender_check_unavailable` | Evenfire could not tell who the senders are (control-api unavailable, the workflow approval gateway not yet restarted with the sender check route, or the channel's bot token belongs to another workspace).                                                           |
  | `host_upgrading`           | `mcp-host` does not have the sender check yet. Finish the upgrade (see [Upgrade order](#upgrade-order)).                                                                                                                                                               |
  | `thread_too_long`          | The thread is longer than the read covers. The app replies "This thread is too long for me to read. Mention me in a new thread or in the channel." instead of the line above.                                                                                          |

  Files attached to the message that were already uploaded before the read
  failed are not used; they expire on their own.

- **Reads outside these rules.** Only the read described here follows them. A
  workflow or agent that reads Slack through the Host `slack` capability, or
  through a Slack MCP server, is not limited to the senders above and does not
  count or mark anything.

## Approvals over Slack

**Enable Interactivity & Shortcuts with the same Request URL as Event
Subscriptions, and press its own Save Changes button.** The reader serves both
on one route, `POST /webhooks/{medium}/{targetId}` (parsed in `createServer` in
`workflow-approval-request-reader/src/server.ts`), so the URL is identical. If Interactivity is unset, Slack refuses to deliver `block_actions`
at all: the click dies in Slack, nothing reaches the cluster, and every service
log stays silent. Slack marks the buttons with a warning tooltip reading "This
app is not configured to handle interactive responses."

A Slack session runs at `allow_all` unless the Host's ceiling or the Slack
cap is lower (see [Configure approvals](configure-approvals.md#approval-modes)).
At `allow_all` it has no approval step: a guardrail `ask` and a `cron_manage`
`create` or `enable` on a stateless Host are refused, and every other tool
call runs with no card. The tool, shell, forced cron and guardrail cards
below, and typed `/approve` and `/deny` for them, apply only to a Slack
session that the ceiling or the Slack cap keeps below `allow_all`. An OAuth
connect card still shows at `allow_all`.

A tool approval posts **Approve** and **Deny**. **Always approve** is added
only when the Host card can store a lasting grant
(`channel-reader/src/main.ts`, `toolApprovalMessageOptions`):

| Button             | Value      | Effect on the conversation                                                                                                                                                                       |
| ------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Approve**        | `tool:a:…` | Runs that call only. For `cron_manage`, and in manual for `shell_exec`, `http_request` or `git_read`, covers that tool for the rest of the task (a `shell_exec` approval also covers `git_read`) |
| **Always approve** | `tool:l:…` | Runs the call and allowlists that exact tool name for later turns while the conversation stays in memory. Omitted when the Host sets `alwaysApproveAllowed` to false                             |
| **Deny**           | `tool:d:…` | Cancels the call and blocks that tool name until it is approved                                                                                                                                  |

In auto, a `shell_exec` call that the shell classifier did not approve posts
the shell card instead (`shellCardMessageOptions`). In a one-to-one chat its
text ends with "/approve allows this command once." In a Slack or Teams
conversation with several people, where a typed command must mention the bot, no
sentence is added and the buttons remain. In a Telegram group or supergroup that
sentence names the bot: "/approve@<bot username> allows this command once.";
when the bot's username is not known, no sentence is added and the buttons
remain.

| Button                 | Value      | Effect on the conversation                                                                                                                                                            |
| ---------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Allow once**         | `tool:a:…` | Runs that call only and stores nothing                                                                                                                                                |
| **Allow this command** | `tool:c:…` | Runs the call. Later calls of exactly the same command that would otherwise reach the classifier or this card run with no card. Shown only when the card text holds the whole command |
| **Always allow shell** | `tool:s:…` | Runs the call. Later `shell_exec` calls that would otherwise reach the classifier or this card run with no card                                                                       |
| **Deny**               | `tool:d:…` | Cancels the call, blocks `shell_exec` until it is approved, and clears both shell grants                                                                                              |

The two shell grants last while the conversation stays in auto and in memory.
A change of its effective mode clears them. If the conversation has left auto
when a button is pressed, each Allow button runs only that call. A typed
`/approve` or `/approve always` on a shell card also runs only that call. The
approval mode decides which calls show a card at all: see
[Configure approvals](configure-approvals.md#approval-modes).

The value is `tool:<a|l|d|c|s>:<16-char token>`. channel-reader builds it and
matches it with `TOOL_APPROVAL_ACTION_RE` in `channel-reader/src/main.ts`.
`workflow-approval-request-reader` treats a Slack click as a tool approval only
when its value passes `isToolApprovalActionValue` (`src/toolApprovalAction.ts`,
called from `slackToolApprovalActionIdentity` in `decisionHandler.ts`). Typing `/approve`,
`/approve always`, or `/deny` works too, in a message that mentions the app;
in a 1:1 DM, `\approve`, `\approve always` or `\deny` with no mention (see [Typed approval commands](#typed-approval-commands)). A denial re-ask, a forced cron card, a
guardrail ask, a live-tool card, and an OAuth connect card cannot store a
grant. Their Host payload
sets `alwaysApproveAllowed` to false, the **Always approve** button is left
off, and a typed `/approve always` runs only that call. The reply does not say
the tool was allowlisted.

Three properties of that token that produce confusing failures:

- It lives in `channel-reader`'s memory with a 10-minute TTL
  (`PENDING_APPROVAL_TTL_MS` in `channel-reader/src/main.ts`). Clicking later
  returns "No pending approval found".
- Any `channel-reader` restart wipes it. Saving an edit to the channel in the
  Control UI restarts that pod only when the edit changes a credentials Secret
  of the Host, or takes the Host's channel count to or from zero. Approve after
  such a save and the click is already dead.
- Auto-approvals are per conversation
  (`mcp-host/src/core/conversation/conversation.ts:482-493`), so approving in
  the desktop app does not carry to Slack. There is no cross-surface rescue
  either: `mcp-host/src/server/routes.ts:433-435` forces `channelType='rpc'` for
  desktop callers, so a Slack-originated approval fails binding validation
  there.

Slack is enabled as an approval medium by default
(`WORKFLOW_APPROVAL_READER_ENABLED_MEDIA` is `telegram,slack,teams`). See
[Configure approvals](configure-approvals.md).

### Typed approval commands

In channels and group DMs, a typed approval command counts only when the
message mentions this app, anywhere in it. Start the message with the mention,
as in `@YourApp /approve` or `@YourApp /deny`, so that Slack does not take it
for a slash command, as it does with `/verify`. In a 1:1 DM it counts without a
mention; type it with a backslash (`\approve`, `\deny`), because Slack takes a
message that starts with `/` for a slash command. Neither rule depends on a
channel setting. The commands are `/approve`, `/approve always`, `/deny`, the
same three with a backslash (`\approve`, `\approve always`, `\deny`), and
`/approve <workflow>` / `/deny <workflow>` (also `\approve <workflow>` /
`\deny <workflow>`). Case and extra spaces do not matter.
Once the mentions of this app are removed, the message must hold nothing but
the command: a mention of another app or of a person makes it an ordinary
message, not a command.

In Slack the approval mode is fixed: a Slack session runs at `allow_all`, up
to the ceiling and the Slack cap. A message that is exactly
`approval-mode manual`, `approval-mode auto` or `approval-mode allow-all` is
not sent to the agent and changes nothing; the Host answers
`Approval mode is fixed at allow_all on this channel and cannot be changed. Effective mode is <mode>.`,
where the mode is the lowest of `allow_all`, the Host ceiling and the sender's
channel cap. In a channel or group DM, a mention of this app at the start of
the message is removed before that check. In a 1:1 DM, `@bot approval-mode …`
is not exactly the command and is sent to the agent as typed.

Without the mention, in a channel or group DM, the app approves or denies nothing and
replies to a confirmed sender:

> Approval commands must mention this bot. Send it again starting with a mention of me, for example: @bot /approve

Every app in the channel receives the message, so when several apps share it,
a command without a mention gets that reply from each app the sender has
confirmed, and no app acts on a command meant for another one.

### An unanswered approval stalls that conversation

When a tool needs approval the session is suspended, and every later message in
that same conversation queues behind it
(`mcp-host/src/session/sessionProcessor.ts:270-275`). The reported symptom is
"the agent stopped responding", which sends people hunting for a connection
fault that is not there. `channel-reader` logs the giveaway:
`Queue: 3 pending, 1 processing`.

The scope is one session, not the host. `pickNextReadySession` skips only
suspended session keys, so other conversations keep running. Approving or
denying releases it (`releaseSuspendedSession`). Server-side expiry of the
approval itself is off by default (`CLERUM_APPROVAL_TIMEOUT` is `0`), so with a
misconfigured Slack app the stall persists until the durable pending row ages
out, 7 days by default (`CLERUM_PENDING_APPROVAL_TTL_HOURS`), or the pod
restarts and the boot reaper clears it.

To clear a stuck request without waiting, deny it from inside the
`channel-reader` pod, the only legitimate edge caller. The image has no curl,
so use node:

```
POST http://<host>.mcp-host.svc.cluster.local:8080/v1/runtime/approvals/deny
  x-clerum-edge-caller: channel-reader
  x-clerum-edge-host-ref: <host>
  x-clerum-edge-channel-type: slack
  x-clerum-edge-channel-id: <C…>
  x-clerum-edge-sender: <U…>

{"userId":"<U…>","requestId":"<uuid>","channelType":"slack","channelId":"<C…>"}
```

The header and body channel triple must match (`mcp-host/src/server/routes.ts:66-81`).
A `{"success":true}` moves the task to `completed` and drains the queue.

## Upgrade order

A release that changes the Slack path is deployed in this order: control-api,
then `channel-reader` on every Host, then `workflow-approval-request-reader`
(the reader), then control-ui. `channel-reader` runs as the per-Host
`channel-reader-<host>` Deployments that host-context-controller creates from
its `CONTEXT_MAPPER_CHANNEL_READER_IMAGE` image.

- control-api goes first because it answers a reader that does not ask for the
  bot identity as before, without reading it.
- `channel-reader` goes before the reader because the reader answers Slack only
  after `channel-reader` has answered it.
- control-ui goes after the reader because the Slack app manifest it generates
  subscribes to `app_home_opened`.

A release that also changes the Telegram approval commands deploys `mcp-host`
after `channel-reader`; see
[Upgrade order in Connect Telegram](connect-telegram.md#upgrade-order).

The release that adds email linking also deploys `mcp-host` after
`channel-reader`, and control-ui last. Its order, the checks before and after
it, and the window in which Slack approval notifications stop are in
[Slack email linking rollout order](../deploy/releases-and-upgrades.md#slack-email-linking-rollout-order).

The release that adds the conversation read (see
[What the app reads before it answers](#what-the-app-reads-before-it-answers))
applies the CommunicationChannel CRD first, then deploys control-api and
`mcp-host`, then `channel-reader`. Before `channel-reader`, it also applies the
`nginx-workflow-approval-gateway` ConfigMap, which adds the route of the sender
check, and restarts that Deployment: the gateway mounts its `nginx.conf` with
`subPath`, so a running pod keeps the old file. Until the gateway is restarted,
a new `channel-reader` answers a mention with the `sender_check_unavailable`
reply whenever the read finds an earlier message to classify. A control-api
newer than the CRD refuses a save of **Other bots the app may read** instead of
dropping it. Until `mcp-host` is updated, a new `channel-reader` answers a
mention with the `host_upgrading` reply whenever the read finds an earlier
message to classify. An older `channel-reader` with a newer `mcp-host` runs
turns as before, without the read. The release needs no reinstall of the Slack
app.

The release that adds names (see **Names instead of Slack IDs** in the same
section) deploys `mcp-host` before `channel-reader`. An older `mcp-host` ignores
the names a new `channel-reader` sends for the sender and the authors. It does
show the names already placed in the texts of the conversation read, beside
author IDs, and does not tell the model that a name proves nothing. It also
ignores the lists that say what each mention is. Updating `mcp-host` first
avoids this. The reader (`workflow-approval-request-reader`) goes after
`channel-reader`: when a forwarded message carries its author's ID but no name, it
writes the author as a mention, which an older `channel-reader` passes to the
model as `<@U…>`. The release needs no reinstall of the Slack app either.

The release where a thread reply without a mention reads its thread deploys
`mcp-host` before `channel-reader` too. An older `mcp-host` that has the
conversation read uses the thread, but tells the model that the reply mentions
the app when any mention is listed. With an `mcp-host` that does not have the
conversation read, a new `channel-reader` answers such a reply with the
`host_upgrading` reply whenever the read finds an earlier message to classify,
as it does for a mention. In the same way, until the
`nginx-workflow-approval-gateway` that has the route of the sender check is
restarted, such a reply gets the `sender_check_unavailable` reply. An upgrade
that takes the conversation read and this release together therefore also
restarts the gateway before `channel-reader`. An older `channel-reader` with a
newer `mcp-host` runs as before.

Any later release that adds an author kind, a notice kind or a mention kind
deploys `mcp-host` before `channel-reader`: an `mcp-host` that does not know the
kind refuses the whole message with 400, and the turn does not run. The app
answers "I couldn't confirm that this request started. Please wait a few minutes
before sending it again.", and the message works when the person sends it again
after `mcp-host` is updated. Wait until every `mcp-host` runs the new version
before you update `channel-reader`: a deploy that applies all the images at once
has this window until then. A rollback goes the other way, `channel-reader`
before `mcp-host`: posts keep their marker in Slack, so a newer `channel-reader`
still sends the kind. control-api can go before or after either of them, but
before the reader when the reader sends a new notice kind: control-api refuses a
kind it does not know, and that notice is not posted. The release that adds
`sender_notice` is the exception, because an older control-api ignores the kind.
A `channel-reader` that does not know a notice kind shows the post to the model
as an ordinary message of the Evenfire app that posted it.

Each combination of versions in the list below leaves a window until the older
service is updated. Of the list, the order above passes only through the third
one, and only when the reader is from before v0.13.0. The others need a
different order or a service rolled back on its own; when every service runs
v0.13.0 or later, the first and the last are the only ones of them that can
happen:

- **New reader, `channel-reader` from v0.13.0 or earlier.** That
  `channel-reader` confirms an enrollment, or delivers a workflow result, before
  it answers the reader. The reader must answer Slack within 2.5 seconds. When
  `channel-reader` takes longer, the reader answers `503 channel_reader_retry`
  while `channel-reader` finishes the work. Slack sends the enrollment event
  again, so the user can get "Slack identity confirmed." and then "Slack
  verification failed. Check that the code is active and try again." When that
  `channel-reader` confirms the code but cannot post its message, it answers
  `500`, and the reader answers Slack with the same `503`: the user can then get
  only "Slack verification failed. Check that the code is active and try again."
  although the account is linked. An
  `@bot verify <code>` in a channel gets both messages every time, however fast
  `channel-reader` answers: Slack sends that post as two events (`message` and
  `app_mention`), the new reader hands off both, and that `channel-reader` does
  not recognise the second one as a repeat. In the same way, a mention whose
  first event ended in a retryable error can be handled again from the other
  event. With `channel-reader` from v0.12.1 or earlier, a mention can run twice
  even when nothing fails: where the app answers only when mentioned, a message
  that starts with the mention is handed off from both events, and that
  `channel-reader` can accept the second one while it is still checking the
  sender of the first. The agent then runs twice and can reply twice.
  Slack does not send a button click again: it shows the user an error
  although the result is delivered, and a second click can deliver it twice.
- **New reader, control-api from before v0.13.0.** The reader asks control-api
  for the bot's user id for every message or mention from a person, and that
  control-api does not send it. The reader answers Slack with
  `502 slack_bot_user_id_missing`, so those messages, `verify` codes included,
  do not reach the agent. The `url_verification` challenge, button clicks and
  other events do not ask for the bot identity and keep working.
- **New `channel-reader`, reader from before v0.13.0** (the order above passes
  through this window). That reader does not say whether a message mentioned the
  bot, and `channel-reader` counts that as no mention. A typed approval command
  in a channel or group DM then decides nothing, even when it mentions the bot,
  and the commands `channel-reader` recognises get the mention notice (see
  [Typed approval commands](#typed-approval-commands)). Typed commands in a 1:1
  DM and the Approve and Deny buttons keep working. A mention inside a thread is
  read as a reply without one: the model is not told that the message mentions
  the app, and a failed read asks the person to send the message again instead
  of mentioning the app again.
- **New control-ui, reader from before v0.13.0.** An app created from the new
  manifest sends `app_home_opened`, and that reader answers it with
  `400 invalid_decision_payload`, which Slack retries, until the reader is
  updated.
- **New reader, control-api from before the release that adds Slack threads**
  (also when control-api is rolled back on its own while the new reader runs).
  The reader asks control-api for the bot's state in the message's thread for
  every message or mention from a person, and that control-api does not answer
  it. The reader answers Slack with `502 slack_thread_state_missing`, so those
  messages, `verify` codes included, do not reach the agent; Slack retries the
  delivery and then stops. The `url_verification` challenge, button clicks and
  other events do not ask for the thread state and keep working. To roll that
  release back, roll back the reader first, then control-api.

The order above also passes through the reverse of the last window: a new
control-api with a reader from before the release that adds Slack threads. That
reader does not ask for the thread state, so control-api answers it as before,
without thread work, and records no thread for it.

A message that is only the app's mention opens a thread because the reader asks
for it: for such a message, control-api opens the thread whenever the reader
sends `opensThread: true`. So while an earlier reader runs with the new
control-api, that message opens no thread, as before the release, until the
reader is updated; a new reader opens it even when control-api is an earlier
build of the release that adds Slack threads.

A reader from v0.13.0 or earlier answers Slack before `channel-reader` answers
it. When `channel-reader` refuses a hand-off, that reader logs the refusal and
Slack does not send the event again.

### Upgrading from before Slack threads

An edit of a Slack message, in DMs too, is a new event and runs the agent
again for it: its id is `<ts>:edited:<edited.ts>`, the same for the `message`
and `app_mention` copies of one edit, and an edit whose text did not change, or
without `edited`, is dropped. A Slack channel stored with
`replyOnlyWhenMentioned: false` ("All messages") now answers only a mention, a
DM, or a reply in a thread it follows alone.

The same reader serves Teams. Once a team or a chat has accepted the Teams
permissions to receive all messages, do not roll the reader back to a version
from before Teams thread follow-ups; see
[Rolling back in Connect Teams](connect-teams.md#rolling-back).

Before rolling the reader back to a version from before the release that adds
Slack threads, set `replyOnlyWhenMentioned: true` on every Slack and Teams
channel whose stored value is not `true`. That reader answers every message of
a channel whose stored value is not `true`; channels created since the release
store no value, and Control UI no longer shows the option. List the values:

```bash
kubectl -n <namespace> get communicationchannels -o custom-columns=NAME:.metadata.name,SLACK:.spec.slackSettings.replyOnlyWhenMentioned,TEAMS:.spec.teamsSettings.replyOnlyWhenMentioned
```

Set it on each Slack channel whose `SLACK` value is not `true`, and on each
Teams channel whose `TEAMS` value is not `true`:

```bash
kubectl -n <namespace> patch communicationchannel <name> --type merge -p '{"spec":{"slackSettings":{"replyOnlyWhenMentioned":true}}}'
kubectl -n <namespace> patch communicationchannel <name> --type merge -p '{"spec":{"teamsSettings":{"replyOnlyWhenMentioned":true}}}'
```

Apply each patch only to a channel that already has that provider:
`slackSettings.replyOnlyWhenMentioned` alone makes a channel a Slack channel
for control-api (`hasSlackProviderEnabled` in
`workflowApprovalMediumSlackVerificationService.ts`),
and `teamsSettings.replyOnlyWhenMentioned` alone makes it a Teams channel
(`workflowApprovalMediumTeamsVerificationService.ts`).

## Troubleshooting

When the app refuses someone's messages, open **Refusals** in the row menu of
the channel in the Control UI. It lists them with their sender and the reason:
see [Refused messages](../surfaces/control-ui.md#refused-messages).

Diagnose from the two services in the path. Everything below is visible there
before it is visible anywhere else:

```bash
# Did Slack reach us, and did the signature check pass?
kubectl -n channels logs deploy/clerum-workflow-approval-request-reader --since=15m | grep -i slack

# Did the message get accepted, or dropped at the identity gate?
kubectl -n channels logs deploy/channel-reader-<host> --since=15m | grep -iE "New message from slack|unauthorized|provider_authorization"
```

A silent reader log means Slack never called, or `webhook-proxy` refused the
call with a 429. In that case `kubectl -n webhook-ingress logs deploy/webhook-proxy`
shows `rate_limited: path=reader limit=address`,
`rate_limited: path=reader limit=target` or `concurrency_limited: path=reader`.
The `targetId` in a reader warning decodes to the channel that was hit, which is how
you catch a wrong Request URL.

| Symptom                                                                                          | Cause and check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slack: "didn't respond with the challenge value"                                                 | Read the reader log. The `targetId` tells you which channel Slack actually hit, and the status tells you why it failed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `409 slack_signing_secret_missing`                                                               | The URL points at a channel whose Secret has no `slack-signing-secret`, almost always the wrong channel's Request URL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `409 slack_bot_token_missing`                                                                    | The channel's Secret has no `slack-bot-token`. Messages and mentions sent to the app are refused until the Bot User OAuth token is saved on the channel. control-api reads the bot token only for those, so the `url_verification` handshake and button clicks are not refused with this error. Slack treats each refusal as a failed delivery and retries it. For an app that receives 1,000 or more events per hour, Slack can disable the app's event subscriptions when more than 95% of deliveries fail within 60 minutes; they must then be re-enabled by hand in the Slack app's settings after the token is saved. Apps under 1,000 events per hour are not disabled automatically                                                                                                                                                                                                                                                                          |
| `502 slack_auth_test_failed`                                                                     | Slack's `auth.test` refused the bot token, did not answer within 3 seconds, or answered with something that is not Slack's JSON. `providerError` says which: Slack's own error (for example `invalid_auth`), `http_<status>` (a non-2xx answer, or a 2xx answer whose body is not Slack's JSON), `timeout`, `missing_user_id`, or `invalid_token_format` when control-api refused to put the stored token in an HTTP header (no request was sent; re-save a token of printable ASCII characters without spaces). It is in the reader log line `control-api slack target signature verify non-2xx`. For a Slack error, re-copy the Bot User OAuth token; a reinstall can issue a new one. For `http_<status>` or `timeout`, check what sits between control-api and Slack. A bot user id read in the last 10 minutes is reused, so this error can appear up to 10 minutes after a token is revoked, and it stops on the first message after a working token is saved |
| `500` from the signature check on a message or mention                                           | control-api could not reach Slack's `auth.test` (DNS, refused connection, TLS, or blocked egress). The control-api log has the error as `event: unhandled_error` with `err: fetch failed`. Check egress from control-api to Slack; the bot token is not the cause                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `502 slack_bot_user_id_missing`                                                                  | control-api's verify response lacks the bot user id: the reader runs a newer release than control-api. That happens when the reader is deployed before control-api, or when control-api is rolled back and the reader is not. Only messages and mentions from people are refused, `verify` codes included; deploy control-api at the reader's release (see [Upgrade order](#upgrade-order))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `502 slack_thread_state_missing`                                                                 | control-api's verify response lacks the bot's thread state: the reader runs the release that adds Slack threads and control-api runs an older one. That happens when the reader is deployed before control-api, or when control-api is rolled back and the reader is not. The reader log has `control-api slack target signature verify returned no thread state`. Only messages and mentions from people are refused, `verify` codes included; deploy control-api at the reader's release, or roll the reader back first (see [Upgrade order](#upgrade-order))                                                                                                                                                                                                                                                                                                                                                                                                     |
| `502 channel_ref_missing`                                                                        | control-api answered the signature check with a 200 that has no `communicationChannelRef`. The reader refuses every request to that URL, including the `url_verification` challenge and button clicks, instead of passing on a message that no `channel-reader` would accept. control-api itself never sends such an answer: a channel without `hostRef` or `credentialsSecretRef` gets `409 slack_target_not_ready`. Check that `WORKFLOW_APPROVAL_READER_CONTROL_API_BASE_URL` points at control-api                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `502 control_api_target_incomplete`                                                              | As `channel_ref_missing`, for the other field the reader needs from that answer, `hostRef`. The reader log names the missing field; the response body does not                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `401 invalid_provider_signature`                                                                 | Right channel, wrong secret. Re-copy the Signing Secret from **Basic Information**, not the Client Secret                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `404` / `400 invalid_target_id`                                                                  | Malformed or truncated URL, usually a partial paste                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Retrying in Slack changes nothing                                                                | Retry re-sends to the stored URL. Clear the field and paste the new one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Nothing arrives at all                                                                           | Is the Request URL public and verified? Slack pushes, nothing is polled                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Slack cannot verify the Request URL                                                              | The URL must reach `webhook-proxy` (`webhook-ingress`, port 8095) from the internet                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `Ignoring unauthorized slack message`                                                            | The sender is not linked to an Evenfire user who may use this channel. If the app answered with the notice about **Social channels > Slack**: when no active Evenfire user has that Slack email, the account is a guest, or the person removed their own link, link the account with a code ([Confirm your Slack identity](#confirm-your-slack-identity)); when an administrator removed the link or excluded the person, [revert the exclusion](manage-users-and-teams.md#agent-access-through-external-channels); when the linked user may not use this channel, add them on the channel's page or, if it is open to everyone, give them the agent on the agent's page.                                                                                                                                                                                                                                                                                           |
| The sender gets "Messages and button clicks sent here are not reaching the assistant right now." | `channel-reader` could not find out whether the sender is authorized, so it did not process the message; the sender has to send it again. Slack shows the notice only to the sender, at most once a minute in each conversation. The log has `provider_authorization_undecided`, with the cause in an earlier line: `provider_authorization_failed` (no usable answer from mcp-host), `provider_authorization_not_ok` (with the HTTP status), or `provider_authorization_body_undecided` (mcp-host answered without a decision: read the mcp-host log). When the sender is not linked yet, check the email lookup too: the channel lacks `users:read.email` (its edit page names the scope), or control-api logs `slack email lookup failed` with the reason in `providerError`                                                                                                                                                                                     |
| App answers only when tagged                                                                     | In a channel or group DM the app answers a message that mentions it, or a reply in a thread it follows alone. In a thread another of our apps also follows, or in a message that names another bot, mention the app.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Missing message events                                                                           | Subscribe to `message.channels` / `message.groups` / `message.im` / `message.mpim` and `app_mention`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Every file shared with the app is reported as not readable                                       | The app lacks the `files:read` bot scope (apps installed before file attachments). Add it under **OAuth & Permissions → Bot Token Scopes** or re-apply the generated manifest, then **Settings → Install App → Reinstall to Workspace**, and re-check the bot token. In a workspace your company does not administer, delete the `users:read.email` line from the manifest first ([Workspaces your company does not administer](#workspaces-your-company-does-not-administer))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| No progress shows in a thread; the answer arrives                                                | `channel-reader` logs `run_status_failed` with Slack's code in `code` (`missing_scope`); the app lacks `assistant:write`. Add the scope and reinstall the app (see the note on apps installed before v0.13.0 in [Create the Slack app, the long way](#create-the-slack-app-the-long-way))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `verify` never lands                                                                             | Sent with a leading slash (`/verify`), so Slack intercepted it. Send `verify 123456`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Verification fails                                                                               | Code expired or already used; issue a new one from the Profile UI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Events arrive but replies fail                                                                   | Bot token wrong or stale. A reinstall can issue a new `xoxb-`; update it on the channel                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Two identical app names when verifying                                                           | Two channels on the host both have Slack enabled. Only one has credentials. Clear the Slack App Name on the wrong one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Approval buttons do nothing                                                                      | Interactivity & Shortcuts has no Request URL. Slack blocks the click itself, so the reader log is completely silent. Its tooltip says "not configured to handle interactive responses"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| "No pending approval found" on click                                                             | The 10-minute token expired, or `channel-reader` restarted. Saving a channel edit in the Control UI restarts it only when the edit changes a credentials Secret or takes the channel count to or from zero                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Agent stopped responding to Slack entirely                                                       | An unanswered approval suspended that conversation. Look for `Queue: N pending, 1 processing`, then approve, deny, or clear it as above                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

More FAQ: [FAQ](../faq.md).
