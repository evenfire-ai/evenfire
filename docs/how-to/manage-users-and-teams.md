# How to: manage users, teams, roles, and agent access

Until whoever runs the installation
[switches to unified accounts](../deploy/unified-accounts.md), evenfire has two separate
kinds of accounts:

- **Members** are Desktop App users. They belong to **teams**, and each team
  membership has a **team role**. Members and teams decide who can use which
  agents from the [Desktop App](use-the-desktop-app.md).
- **Control admins** are operators who sign in to the
  [Control UI](../surfaces/control-ui.md). They live in a separate account pool
  and are not team members unless you also give them Desktop App access.

With unified accounts there is one kind: an administrator is a member who can also use
the Control UI. An installation can also
[begin with them](../deploy/production.md#first-setup-with-unified-accounts). This page
says where the two differ. Everybody is managed in **Control UI → Users & Teams**.

## Where it lives

| Screen        | Path                                | What you do there                                                                      |
| ------------- | ----------------------------------- | -------------------------------------------------------------------------------------- |
| Members tab   | `/users-and-teams/users`            | List members and pending member invitations; create, open, or delete a member          |
| Teams tab     | `/users-and-teams/teams`            | List teams; create, open, or delete a team                                             |
| Admins tab    | `/users-and-teams/admins`           | List administrators and pending admin invitations; invite an admin, and delete one or, with unified accounts, [demote or remove](#promote-demote-or-remove-with-unified-accounts) them |
| Invite admin  | `/users-and-teams/admins/new`       | The admin invitation wizard                                                            |
| Member detail | `/users-and-teams/users/<id>/<tab>` | Tabs: **Contact**, **Linked accounts**, **Communication Channels**, **Teams**, **Agents** |
| Team detail   | `/users-and-teams/teams/<id>/<tab>` | Tabs: **Members**, **Agents**                                                          |

`/users-and-teams` opens the Members tab. Older `/profile-admin/*` links
redirect here, and the old `contexts` and `access` tab URLs on member and team
pages redirect to the **Agents** tab. The old `approval-dms` tab URL on member
pages redirects to the **Linked accounts** tab.

## Team roles

Every team membership has one of three roles. The API and database store the
value; the Control UI shows a label.

| Stored value | Control UI label | Invite members | Change roles, remove members |
| ------------ | ---------------- | -------------- | ---------------------------- |
| `admin`      | Leader           | Yes            | Yes                          |
| `inviter`    | Inviter          | Yes            | No                           |
| `member`     | Participant      | No             | No                           |

The team detail Members table shows the same thing as two read-only columns,
**Can Invite Members** and **Can Delete Members**. The role editor sets the
role through those two checkboxes: delete implies invite.

These roles govern what a member can do **for their own teams** from the
[profile UI](../surfaces/profile-ui.md). There:

- An `admin` or `inviter` can send, resend, and revoke member invitations for
  teams where they hold that role.
- Only an `admin` can change another member's role or remove them from the
  team. The `/external/members/*` routes reject changes to your own
  membership.
- An `admin` can delete another member's account only if they are `admin` on
  **every** team that member belongs to.

A new role counts from the next request, without signing in again: control-api
checks the current team role each time, not the role in the session token.

An `admin` or `inviter` can invite any email address, and no operator approves
the invitation. When the person accepts, the new account also gets the agents of
the channels that are open to everyone: see
[Agent access through external channels](#agent-access-through-external-channels).

An operator is not the only one who gives these roles. While Control Admin
accounts administer the deployment, any signed-in member can create a team
through the API (`POST /api/v1/team` of external-rest-api) and is the `admin` of
that team. With
[unified accounts](../deploy/releases-and-upgrades.md#unified-account-schema)
only administrators create teams, in the Control UI. The API then refuses with
403 and `team_creation_requires_administrator`, also when the member is an
administrator.

Control admins are not limited by team roles. Every change you make in the
Control UI goes through the control-admin API, whatever team role the target
holds. With unified accounts, the team and member pages therefore offer no team role
for an administrator. They stay in their teams, and the role they have there is kept.

### The global `users.role` column

The `users` table also has a global `role` column (`admin`, `operator`,
`reviewer`, `finance`, or `user`; default `user`). No Control UI screen or API
route sets it. It is **not** the team role and **not** control-admin status.
The only code that reads it is a database migration that gives users with
`role = 'admin'` the `mcp-host/standalone` workflow trigger grant.

## Members and teams

**Create a member** (Members tab → **Create member**) creates a pending
invitation and sends the invitation email. You can add the person to teams
with a role per team. The member's Desktop App access starts when they accept
the invitation and set a password. Until then they have no account, so they
cannot talk to an agent in Slack, Teams or Telegram either.

**Create a team** (Teams tab → **Create team**), then add people on the team's
**Members** tab:

- **Existing member** adds a current member straight away with the role you
  pick.
- **Invite by email** sends a member invitation for this team.

Pending member invitations appear on the Members tab, where you can resend or
cancel them. Member invitations expire after **7 days**.

When you change the email address of a member, the open member and password
reset invitations to the old address are revoked, so invite the person again at
the new address if they still need an invitation. With
[unified accounts](../deploy/releases-and-upgrades.md#unified-account-schema) the
address is what the member signs in with, and changing it is an action of its own:
**Change email…** on the **Contact** tab. The new address of somebody else counts at
once. Your own changes when you open the link that is sent to it. See
[Addresses](../../control-api/README.md#addresses).

A member who accepted the invitation but has not set a password yet is marked
with a warning on the Members tab. **Resend invite** in the row menu sends them a
new invitation, which names no team: accepting it changes none of their teams or
roles.

With [unified accounts](../deploy/releases-and-upgrades.md#unified-account-schema) an
administrator can be invited to a team like everybody else. Accepting gives them the
team, but no invitation signs an administrator in or sets their first password. An
administrator who has no password yet uses **Forgot password** on the sign-in page.
**Send password reset** in the row menu sends them that same mail. While the page cannot
tell who is an administrator, the action is called **Send password email**.

### Invitations need a registration service

Invitation emails are not sent by control-api itself. control-api hands them
to a member registration service, and that service is **not in this
repository**. By default (`CONTROL_API_MEMBER_REGISTRATION_MODE` unset, which
means `remote`), the base ConfigMap points at
`member-registration-service.registration.svc.cluster.local`, which a
self-hosted install does not have. Until you set up one of these, sending an
invitation fails with an error:

- Set `CONTROL_API_MEMBER_REGISTRATION_MODE=hosted` to send through evenfire's
  shared registration hub.
- Run your own member registration service in `remote` mode.

See [Member invitations on a self-hosted deployment](member-invitations-self-hosted.md)
for both paths.

## Control admins

Control admins are stored in their own table (`control_admin_users`), separate
from members. Each one has the single role `admin` and a status of `active` or
`disabled`.

With [unified accounts](../deploy/releases-and-upgrades.md#unified-account-schema)
an administrator is a member with a designation instead. Whoever runs an installation
[switches it to them](../deploy/unified-accounts.md) once. Then, and only then, administrators sign in to the Control UI
with the address and the password of their member account, or through the identity
provider of the members. The sign-in page has a button for the provider when it is
[set up for the Control UI](../../control-api/README.md#administrators-of-control-ui).
A member who is not an administrator is refused there. A refusal after the provider
still creates or links their account, as a sign-in to Profile UI does.

### Invite a control admin

Admins tab → **Invite admin** opens `/users-and-teams/admins/new`:

1. Enter the email. The email link opens the Control UI, where the invitee
   chooses a username and password.
2. Optionally tick **Create access to Desktop App** (`createDesktopAccess`).
   Pick teams and a role for each. evenfire then also creates a member
   invitation for those teams, and one email covers both.
3. Send. Admin invitations expire after **7 days**.

You can also start from a member: a member's row menu has **Create
administrator access**, which opens the same wizard for that email. It skips
the Desktop App step because the person is already a member.

Admin invitations go through the same registration service as member
invitations.

#### With unified accounts

The same page works differently once a deployment has unified accounts. You enter the
email, and the page says what will happen before you confirm it.

- An administrator is a member, so inviting the address of a member makes that member an
  administrator at once. The promotion itself sends no mail, and there is nothing to accept.
  The page then says who was promoted, and asks whether to
  [tell them by mail](#tell-an-administrator-by-mail-with-unified-accounts).
- Everybody else gets a mail. They choose a name and a password, and get one account
  that is a member and an administrator. They are in no team, and sign in afterwards.
- The invitation ends when whoever sent it stops being an administrator, and when the
  member with its address becomes an administrator, gets another address or is removed.
- If somebody joins with its address in another way, the link cannot be used while they
  have that address. The invitation stays in the list until it expires, so promote the
  member or revoke the invitation.
- There is no **Create access to Desktop App**, no `replaceInviter`, and no **Delete
  admin**: administrators are [demoted or removed](#promote-demote-or-remove-with-unified-accounts)
  as members are.

### Promote, demote or remove with unified accounts

The row menu of the Members tab and the **Contact** tab of a member have the actions that
fit the person: **Make administrator** for a member, **Demote** for an administrator, and
**Remove** for both. The row menu of the Admins tab has **Demote** and **Remove**, and
**Send password reset** for somebody who has no password yet. For yourself there is none of
them. **Make administrator**, **Demote** and **Remove** open a confirmation that names the
person. After a promotion the dialog asks whether to
[tell them by mail](#tell-an-administrator-by-mail-with-unified-accounts).

| Action                 | What it does                                                                                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Make administrator** | Gives a member full access to the Control UI, with the account they have                                                                                                            |
| **Demote**             | Ends the access to the Control UI at once, the EvenDrive operator link and the open admin invitations they sent. They stay a member, with their password, teams and agents          |
| **Remove**             | Ends the whole account, as **Delete member** does: see [Removing people and teams](#removing-people-and-teams)                                                                       |

The API keys for the plugin registry belong to the organization, not to a person, so they
stay valid after **Demote** and **Remove**. Look through them then, and revoke those that
are no longer needed.

You cannot demote or remove yourself, and the last administrator who can sign in cannot
be demoted or removed. If somebody else changed the person in the meantime, nothing is
done: the confirmation shows what changed and asks again. If somebody else has removed
them, there is nothing left to confirm, and the page of that member says so.

If the administrator of the first setup only prepared the installation, the Users & Teams
pages remind the other administrators to demote or remove that person until it is done.

### Tell an administrator by mail with unified accounts

**Send email about admin access** in the row menu of the Admins tab sends an administrator a
mail that says that they are one. After every promotion Control UI asks whether to send it: in
the Members tab, on the page of the member, and after an invitation that promoted a member.
Nothing sends this mail by itself. It is no invitation and sets no password: for somebody who
has none yet, use **Send password reset** first. Somebody who signs in with an identity
provider needs none, and has no such action. If the mail cannot be sent, the person is an
administrator all the same. The mail goes through the
[member registration service](#invitations-need-a-registration-service), and one from before
this mail has to be updated first.

### Hand over an admin seat with `replaceInviter` (API only)

This is for control admins in their own table, not for unified accounts.

`POST /api/v1/admin/control-admin-invitations` accepts an optional boolean
`replaceInviter`. No Control UI screen sets it.

When `replaceInviter` is `true` and the invitee accepts, the inviting admin's
seat is handed over in the same transaction:

- If the inviter also has a member account, their team roles are copied to
  the invitee's member account or pending Desktop App invitation. The higher
  role wins, so the invitee is never downgraded. The inviter's member account
  is then retired.
- The inviter's control-admin account is retired, the same way **Delete admin**
  does it.
- The inviter's other pending admin invitations, and their paired Desktop App
  invitations, are revoked.

Acceptance is refused with `replace_inviter_receiver_missing` if the inviter's
member account holds team roles and nobody can receive them. For example, the invitee has no
member account and no pending Desktop App invitation. If the inviter is no
longer active when the invitee accepts, the hand-over is skipped and the
invitee simply becomes a new admin.

## Agent access

An agent (Host) is usable from the Desktop App only by people who have been
given access. Grant it from either side:

- **Agent detail → Access tab** (`/agents/<name>/access`). It has two
  sub-tabs: **Members** and **Teams**. Use **Add member** or **Add team** to
  grant access, and the row menu's **Revoke access** to remove it.
- **Member or team detail → Agents tab.** This is the same grant, seen from
  the person or the team.

People also get agents through Slack, Teams and Telegram channels, and giving
an agent on these pages also adds the person or team to the agent's channels
that use a list. See
[Agent access through external channels](#agent-access-through-external-channels).

A member can use an agent if it is granted to them directly, or to the team
they are currently working in. control-api checks the grant when it resolves
the agent for that member. For a team grant it also checks that the member is
still in that team.

Two grant APIs, `PUT /api/v1/admin/users/<id>/agents` and
`PUT /api/v1/admin/teams/<id>/agents`, replace the full list and need
`expectedCurrentAgentNames` (the list you read). Without it the call fails with
`428`. If the list changed since you read it, the call is rejected instead of
overwriting another admin's change.

`POST /api/v1/admin/agents/<name>/grants` gives one agent to several people and
teams in one request, with the body `{ "userIds": [], "teamIds": [] }`. It only
adds, and it gives the agent to all of them or to none.

These APIs add the people and teams to the agent's channels that use a list
before they give the agent. If that fails, the call answers
`503 channel_access_propagation_failed` and gives the agent to nobody. When one
channel could not be updated, `channel` in the answer is its name. When the list
of channels could not be read, `channel` is `null`. Send the request again.

### Agent access through external channels

The page of every Slack, Teams and Telegram channel, under **External
Channels**, has the setting "Who can talk to this agent":

- "Everyone in Evenfire" is the default for a new channel. When you create the
  channel, or change an existing one to this option and save, every active
  member gets the agent. Members who join later get it too, with
  [one exception](#new-accounts-that-do-not-get-the-agent). The channel uses no
  list: whoever has the agent can talk to it there.
- "Only selected members and teams" gives the channel a list. A person can talk
  to the agent there when they have the agent and the list names them or one of
  their teams. A new list starts with everyone who has the agent: remove the
  people and teams that should not use the channel. Adding a person or team on
  the channel's page also gives them the agent. A person who was removed from
  Evenfire can stay in a list, marked "No longer active", but cannot talk to the
  agent.

A channel that also has email does not show this setting and always uses a list,
because email admits senders by its own list.

The access is the same as the one you give on the agent's page: the agent in
the Desktop App, its MCP tools and its files. People who have it can also
disconnect a shared connector of the agent for everyone.

**Giving the agent changes the lists.** When you give an agent to a person or
team, control-api also adds them to every channel of that agent that uses a list.
This widens a list that you shortened by hand, so check the agent's channels
afterwards.

- These actions add to the lists: giving the agent on the agent's **Access** tab
  or on the **Agents** tab of a member or team, selecting people and teams while
  you create the agent, and the grant APIs. A person or team that already had the
  agent directly is not added.
- These actions do not: adding people or teams on a channel's page, which changes
  the list of that channel only, opening a channel to everyone, and creating an
  account.

Having the agent is not enough to talk to it in a channel. The person's account
there must also be linked to their Evenfire account. See how that works in
[Slack](connect-slack.md#confirm-your-slack-identity),
[Teams](connect-teams.md#confirm-your-teams-identity) and
[Telegram](connect-telegram.md#confirm-your-telegram-identity).

**Keep one person out of an open channel.** Exclude the person. An exclusion
covers one Slack workspace, one Teams tenant, Telegram, or all of them, and it
lasts until an administrator reverts it. While it lasts, the agents answer none
of the person's messages there, a new link by email or with a code is refused,
approval buttons do nothing and no notification is sent. Giving the person an
agent, adding them to a list or opening a channel again does not let them in.
They keep their agents in the Desktop App.

- **From the Control UI:** open the person's page, tab **Linked accounts**, and
  choose **Revoke** on an account, or **Remove** on an identity without a
  conversation. This ends every link the person has in that Slack workspace or
  Teams tenant, or in Telegram, and excludes them from it.
- **Through the API,** also for a person who has no link yet:
  `POST /api/v1/admin/users/<user id>/external-channel-exclusions`, with one of
  these scopes in the body `{ "scope": ... }`:
  - `{ "kind": "all_channels" }`
  - `{ "kind": "slack_workspace", "providerScopeId": "<workspace id>" }`
  - `{ "kind": "teams_tenant", "providerScopeId": "<tenant id>" }`
  - `{ "kind": "telegram" }`

  The API needs the session cookie of an administrator. The
  [login command](../deploy/workflow-recipes-guide.md#install-a-workflowrecipe-from-the-api-direct)
  stores it in a file that the next calls send.

While the exclusion lasts, two kinds of account are refused for other members
too: the Slack and Teams accounts that were last linked to the person, and every
Telegram account they have linked. If another member uses one of those Telegram
accounts now, the exclusion ends that member's link too. A person who has never
linked an account is
recognized by the email that Slack or Teams reports. Telegram reports none, so a
Telegram account the person never linked is answered as an account that is not
linked.

An exclusion follows the person's Evenfire account and the accounts linked to it.
It does not cover these cases:

- **A Slack or Teams account that is linked to another member now.** The link
  stays, and the agents answer that account as the other member. To end it,
  revoke it on the other member's page, which also excludes that member.
- **An excluded person who has never linked an account** and sends a code that
  another member gave them. The account is linked to that member, and the agents
  answer it as that member.
- **A Telegram account whose link was deleted** before the exclusion. Nothing
  records that it was the person's.

**Give the account to another member.** While the person who last had a Slack or
Teams account is excluded, a code from any other member fails there with "Check
that the code is active and try again". Revert that person's exclusion first. The
same applies after you choose **Revoke** to free the account. If you do not know
who it was, the control-api log says it: look for `link code refused`, where
`lastHolderUserId` is that person's user id.

An exclusion does not stop work that is already running, but the person does not
get its answer. Scheduled tasks that they created from Slack, Teams or Telegram
keep running and keep posting their results to that conversation.

**Let the person in again.** The Control UI does not show the exclusions. List
them with `GET /api/v1/admin/users/<user id>/external-channel-exclusions`, and
revert each one that applies with `DELETE` on the same path followed by
`/<exclusion id>`. The list has at most 100 exclusions, the active ones first;
`"truncated": true` means that there are more. Reverting restores no link. The
person links again with a code, or with their next Slack or Teams message when
email linking can link them.

**Take one agent from a person.** Revoke the agent on the agent's **Access**
tab. If the person also has the agent through a team, they keep it until they
leave that team or you revoke the team's access.

**Give the agent to few people again.** Restricting or deleting a channel takes
the agent from nobody, and neither does removing a person from a channel's
list. It takes two separate steps:

1. On the channel's page, choose "Only selected members and teams". Everyone who
   has the agent is selected: remove the people and teams that should not use
   the channel, then save. Do this for every open channel of the agent. While
   one stays open, new members keep getting the agent, with the
   [same exception](#new-accounts-that-do-not-get-the-agent).
2. On the agent's **Access** tab, revoke the agent from the people and teams
   that should not have it.

**Open a channel again.** Changing a restricted channel back to "Everyone in
Evenfire" gives the agent to every active member again, including people you
removed earlier. Creating another open channel for the agent does the same, and
so does moving an open channel to that agent. Saving a channel that is already
open, without changing its agent, gives the agent to nobody. Opening a Slack
channel, or moving an open one to another agent, is refused when its Slack app
does not have the
[`users:read.email` permission](connect-slack.md#the-email-permission-of-a-channel-open-to-everyone).

**Who can bring in a new member.** An open channel gives its agent to new
accounts, so check who can create one:

- An operator, in the Control UI.
- A member who is Leader or Inviter of a team. They can invite any email address
  and no operator approves it. Without
  [unified accounts](../deploy/releases-and-upgrades.md#unified-account-schema),
  any signed-in member can create a team through the API and is its Leader.
- Your OIDC provider, on a first sign-in, when its settings let it create
  accounts. See `CONTROL_API_OIDC_ACCOUNT_CREATION` in the
  [control-api README](../../control-api/README.md). Entra ID creates them
  without that setting.

The new account gets the agents of all the channels that are open at that moment,
unless it is the exception below. Later it gets the agent of every channel that
you open, and here there is no exception. This also applies to a person
whose agent you revoked and who joins again with another address.

If you do not want this for an agent, set all its channels to "Only selected
members and teams". New accounts then get neither the agent nor a place in the
list from those channels. A person who is invited to a team that has the agent
still gets it through the team. People who already have the agent keep it until
you revoke it on the agent's **Access** tab. Giving fewer people the Leader or
Inviter role does not prevent it without unified accounts, because a member can
then create a team. You can cancel a pending invitation on the Members tab.

#### New accounts that do not get the agent

An account that your OIDC provider creates for a guest who comes without an
invitation does not get the agents of the channels that are already open. Guests
can sign in only when `CONTROL_API_OIDC_ALLOW_GUESTS` is `true`. A guest whose
first sign-in accepts a pending invitation gets the agents.

Accepting an invitation later does not change this, because the account already
exists. The guest can still get an agent from an operator, through a team that has
it, or when you open a channel after they joined.

#### People who join later

- A person who has not accepted their invitation has no account and cannot talk
  to the agent. When they accept, they get the agents of the channels that are
  open at that moment.
- A person who joins after a channel was restricted gets neither the agent nor a
  place in the list from that channel. Add them on the channel's page, or give
  them the agent on the agent's **Access** tab.
- No member account can be created while Kubernetes does not answer, because
  control-api reads the open channels to know which agents to give, even when no
  channel is open. Accepting an invitation or a first sign-in then fails, and no
  member account is created. Try again when the cluster answers. The first setup
  with unified accounts needs the channels too. Without unified accounts,
  control-api does not read the channels for the account of the first-run setup.
  It never does for a [guest without an invitation](#new-accounts-that-do-not-get-the-agent).

#### Members without the agent of an open channel

The channel's page shows how many there are. When a team has the agent, the number includes people who have it
only through the team. To give the agent to all of them, restrict the channel and
save, then change it back to "Everyone in Evenfire" and save. This also gives it
back to people you removed. For a Slack channel, check first that its page shows
no notice about `users:read.email`: without that permission the second save is
[refused](connect-slack.md#the-email-permission-of-a-channel-open-to-everyone)
and the channel stays restricted. Do it when:

- You deleted the agent, left its channel open, and created the agent again.
  Members who joined in between do not have it. If you select people while you
  create it in the Control UI, everyone else loses the agent they had directly.
- You opened the channel with `kubectl`, by setting `spec.access.mode` to
  `workspace`. That gives the agent to nobody. People who already have the agent
  can talk to it in the channel, and members who join later get it, with the
  [same exception](#new-accounts-that-do-not-get-the-agent).
- The save that opened the channel ended in an error or its answer was lost. The
  channel can then be open although nobody received the agent. Saving it again
  does not give the agent, because the channel is already open.
- The member's account was created while the channel was being opened, or while an
  earlier control-api was running after a rollback.
- The member joined as a
  [guest without an invitation](#new-accounts-that-do-not-get-the-agent), and you
  want them to have the agent. To give it to one person only, use the agent's
  **Access** tab.

Keep channels in the `channels` namespace, where the Control UI creates them. An
open channel that you create with `kubectl` in another namespace admits the
people who have the agent, but members who join later do not get the agent from
it.

### See who uses an external channel

Choose **People** in the actions menu of a channel, under **External Channels** or
on the agent's channels tab. The page has two lists. Each shows at most 200 rows
and says when there are more.

**Linked people** are the people whose account is linked, with how and since when.
Open a person to see or revoke their linked accounts.

- For Slack and Teams, the list has the people who linked their account in this
  channel or who, with an account linked in another channel, used the agent here.
  "Linked since" is the date of the link, not of their first message here.
- For Telegram, it has the people who confirmed a conversation of this channel.
  Other linked people can write in a confirmed group without being listed.
- Being in the list does not mean that the person can still talk to the agent.
  That depends on the [access](#agent-access-through-external-channels).

**Senders without a link** are the Slack and Teams accounts of the last 30 days
that an email lookup did not link, with its result.

| Last email lookup | What you can do |
|---|---|
| "Not eligible for email linking: …" | The provider's answer cannot be used, for one of the reasons in the text. A person with an Evenfire account can link with a code. |
| "No single active Evenfire user with this email" | Create the member, or correct the email of the member. When two members have the same email, change one of them. A member can also link with a code. |
| "Matched an Evenfire user who could not use this channel" | Give that person the agent and, when the channel uses a list, add them to it. If an administrator excluded them, revert the exclusion. |

This is not a list of everyone who was refused. It leaves out, for example, the
senders of Telegram, the ones whose lookup failed or was paused, all of them when
the Slack app does not have `users:read.email`, and the people whose link was
removed.

## Removing people and teams

There is no "deactivate" for members. The options are:

- **Remove from a team** (team detail → member row → **Remove member**). This
  ends that one membership. The account stays.
- **Delete member** (Members tab or member detail). This ends the member's team
  memberships, direct agent access, Context membership, workflow grants, file
  grants and shares, personal connector sign-ins, open approval requests and
  sessions, and the open member and password reset invitations to their address.
  If one of these cannot be ended, nothing changes and you can try again. Then
  do the steps in [After you delete a member](#after-you-delete-a-member). If
  the member was the only person on some teams, you can tick **Delete empty
  teams too**. The account is hard-deleted, or kept as a retired record if it was
  ever linked to a control admin, if the person ever signed in through OIDC, or
  if OIDC member sign-in is on. With
  [unified accounts](../deploy/releases-and-upgrades.md#unified-account-schema)
  the record is always kept, the email address stays reserved, and a team admin
  cannot delete an administrator. The person's linked accounts are disabled
  either way. A hard delete also deletes the person's
  [exclusions](#agent-access-through-external-channels): if you invite them
  again, exclude them again.
- **Delete a team** (Teams tab → **Delete**). The API only deletes a team with
  no active members, and returns `team_not_empty` otherwise. Remove or delete
  its members first. A team referenced by workflow audit history is kept, and
  the API returns `team_has_audit_history`. Deleting the team also removes its
  pending invitations and its agent and Context grants.
- **Delete admin** (Admins tab). This removes the admin's Control UI access
  immediately: their sessions end and their EvenDrive operator link is
  revoked. It also revokes their pending or opened Control Admin invitations
  and any pending paired Desktop invitations. The record is kept as `disabled`
  for audit and is hidden from the list. You cannot delete your own admin
  account. Deleting an admin does not delete a member account they also hold. With
  unified accounts there is
  [**Demote** and **Remove**](#promote-demote-or-remove-with-unified-accounts) instead.

### After you delete a member

**Delete member** does not do these steps. Do them by hand:

1. **Email channels.** Take the person's address off every email channel. The
   Control UI has no field for it. Edit `spec.email[].emails` of the channel:

   ```bash
   kubectl -n channels edit communicationchannel <channel>
   ```

2. **Agents.** Restart each agent on which the person had scheduled tasks. An
   agent shows everybody only their own tasks, so if you are not sure, restart
   the agents that the person used:

   ```bash
   kubectl -n mcp-host rollout restart deployment/<agent>
   ```

   A restart ends all scheduled tasks of the agent. The other people who had
   some create them again.

   If the person could use the remote desktop of an agent, restart that agent
   again 90 minutes after you deleted the member.

3. **Pending invitations.** Check **Pending invitations** on the Members tab and
   cancel those that you do not want to keep.
4. **Administrator account.** If the person also has an administrator account,
   delete it on the Admins tab. With
   [unified accounts](../deploy/releases-and-upgrades.md#unified-account-schema)
   there is no second account, and this step does not apply.
5. **Connector providers.** Evenfire deletes the person's connector sign-ins on
   its side only. If the access has to end at the provider too, end it there.

## Related

- [Member invitations on a self-hosted deployment](member-invitations-self-hosted.md)
- [Use the Desktop App](use-the-desktop-app.md)
- [Control UI](../surfaces/control-ui.md)
- [Profile UI](../surfaces/profile-ui.md)
- [Configure approvals](configure-approvals.md)
