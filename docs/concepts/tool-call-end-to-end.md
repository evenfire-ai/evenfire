# See it work: a tool call, end to end

A user asks an agent to do something with a side effect. The agent picks a tool,
the platform pauses on the risky call for a human decision, then the artifact
comes back to the channel:

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant H as mcp-host agent
    participant L as LLM
    participant A as Human approver
    U->>H: Message on Telegram / Slack / desktop
    activate H
    H->>L: Prompt plus tool definitions
    L-->>H: Wants to call shell_exec
    Note over H,A: shell_exec is approval-gated in this session (a desktop or email session below allow_all, or a Telegram, Slack or Teams session whose ceiling or cap is below allow_all)
    H->>A: Approval request in the channel
    Note over H: Task suspended, survives pod restarts
    deactivate H
    A-->>H: Approve (or Deny)
    activate H
    H->>H: Run tool, build artifact
    H-->>U: Final reply plus attachment
    deactivate H
```

Telegram, Slack and Teams sessions run at `allow_all` unless the Host ceiling
or that sender's channel cap is lower. At `allow_all` they have no approval
step: a guardrail `ask` and a `cron_manage` `create` or `enable` on a
stateless Host are refused, and every other tool call runs with no approval
message.

A tool call that needs approval suspends the task and tells the caller exactly
what is waiting:

```jsonc
// POST /v1/runtime/messages            → agent decides it needs a tool
{ "success": true, "status": "waiting_approval",
  "approval": { "taskId": "…", "requestId": "…", "userId": "…",
                "notification": "The agent wants to run shell_exec: …" } }

// POST /v1/runtime/approvals/approve   { "userId", "requestId", "channelType", "channelId" }
{ "success": true }

// GET /v1/runtime/tasks/{taskId}/result   → poll until done
{ "success": true, "status": "completed",
  "response": "…final answer…", "attachments": [ /* generated files */ ] }
```

The prompt surfaces wherever the user already is — the desktop app's in-chat
gate or, when a Telegram or Slack session runs below `allow_all`, inline
Approve/Deny buttons on Telegram (or `/approve <target>`; in a group it must
address the bot, e.g. `/approve@<bot> <target>`) or a Slack Approve button;
pending approvals survive pod restarts.

## Related

- [Security model](../../README.md#security-model) — the four enforcement layers
  behind the approval gate
- [Architecture overview](../architecture/overview.md) — ports, token flows, and
  the network model
- [Quickstart (API path)](../get-started/quickstart.md) — drive the real
  session → scoped-RPC → rpc-proxy JWT chain by hand
