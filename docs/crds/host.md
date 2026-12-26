# Host CRD Reference

**API Group:** `clerum.io`
**Version:** `v1alpha1`
**Scope:** Namespaced
**Watched by:** mcp-host

## Purpose

Host is the central entity that binds an LLM model provider to a context (MCP server allowlist),
a Kubernetes Secret containing API keys, and one or more communication channels. Each Host
represents a single LLM agent instance (an "agent" in Control UI and the Desktop App).

## Spec Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `spec.host` | string | yes | Display name for the agent (free text, spaces and capitals allowed). The immutable identifier is `metadata.name`. |
| `spec.contextRef` | string | yes | Reference to the Context CRD name that defines which MCP servers this host can access. Control UI creates a private Context per agent automatically; you only manage Contexts directly when working with CRDs. |
| `spec.secretRef` | string | conditional | Name of the Kubernetes Secret holding static LLM API keys, one data key per provider slot (e.g. `openai-api-key`, `claude-api-key`, `groq-api-key`; see [LLM providers](../llm-providers/README.md)). Required whenever the primary or a fallback uses a static-credential provider; optional only when every target is the same subscription provider. |
| `spec.channels` | string[] | no | List of CommunicationChannel CRD names this host interacts with. |
| `spec.model` | object | no | LLM model configuration. |
| `spec.model.provider` | string | no | One of the 24 provider ids in [`packages/llm-providers`](../../packages/llm-providers/index.cjs): `openai`, `claude`, `zai`, `bailian`, `vertex`, `bedrock`, `openrouter`, `gemini`, `deepseek`, `groq`, `together`, `fireworks`, `mistral`, `xai`, `cerebras`, `deepinfra`, `perplexity`, `moonshot`, `nebius`, `novita`, `minimax`, `azure`, `codex-subscription`, `grok-subscription`. |
| `spec.model.name` | string | no | Model name (e.g. `gpt-5.4-mini`, `claude-opus-4-7`, `glm-5.1`). Must be enabled in the operator model allowlist. |
| `spec.model.connectionRef` | string | no | Named subscription connection this Host is assigned to (subscription providers only). |
| `spec.allowedModels[]` | object[] | no | Up to 32 `{provider, model}` pairs users may switch between per session. Each pair must exist in the global allowlist. |
| `spec.llmPolicy` | object | no | Opt-in provider fallback. `fallbacks[]` (1–8 ordered `{provider, model, credentialSlot?}`), `triggerOn[]` (subset of `insufficient_quota`, `auth`, `provider_unavailable`, `rate_limited`; default all), `cooldownSeconds` (default 300) before the primary is retried. A Host may use at most one subscription provider across primary and fallbacks. |
| `spec.workflowControl.scopes` | string[] | no | Workflow broker scopes this Host may receive in its mcp-host-control JWT. Valid values: `workflow:list`, `workflow:read`, `workflow:trigger`, `workflow:approval:resolve`, `workflow:approval:decide`. `workflow_status` and `workflow_health` are covered by `workflow:read`; there is no native `workflow_read` tool. `workflow:approval:resolve` is required for provider identity resolution through this first-party Host; `workflow:approval:decide` is required when a bound channel-reader relays provider-originated workflow approval decisions. |
| `spec.approval` | object | no | Tool approval configuration -- controls who can approve tool executions, the approval-mode ceiling, and each channel's mode cap. Telegram, Slack and Teams sessions run at `allow_all`, lowered only by the ceiling and their cap; only email sessions change their mode by message. control-api refuses an unknown key under `spec.approval` with 422. It also refuses, with `422 approval_field_unsupported`, an approval change that carries a field the cluster's Host CRD does not declare, such as `modeCeiling` on an older CRD, and nothing is stored. See [Configure approvals](../how-to/configure-approvals.md#kill-switch). |
| `spec.approval.defaultPolicy` | string | no | Who can approve tool calls. One of: `cli_only` (HTTP endpoints only), `channel_users` (any authorized channel user), `designated_approvers` (only users in approvers list). An explicit `cli_only` or `designated_approvers` also caps approval modes on Telegram, email, Slack and Teams: `cli_only` runs every such session as `manual` and refuses every email raise, and under `designated_approvers` only a listed approver's sessions run above `manual`. Every other such session runs as `manual`. A change applies at each session's next tool call. While a Telegram, Slack or Teams channel of this Host is active, control-api accepts a change to a more restricting value (from unset or `channel_users` to `designated_approvers` or `cli_only`, or from `designated_approvers` to `cli_only`) and answers with a warning that those sessions get approval cards again. See [Configure approvals](../how-to/configure-approvals.md#approver-policy). |
| `spec.approval.modeCeiling` | string | no | Highest interactive approval mode sessions on this Host may run: `manual`, `auto`, or `allow_all`. Absent: once mcp-host has read the Host, Desktop, Telegram, Slack and Teams sessions read `allow_all`, and email and every other session read `manual`. Read from this CR only. While a Telegram, Slack or Teams channel of this Host is active, control-api accepts a lower value and answers with a warning that those sessions get approval cards again. See [Approval mode ceiling](#approval-mode-ceiling). |
| `spec.approval.shellClassifierModel` | string | no | Model the shell classifier calls when this Host's model provider is `openai`. Absent means `gpt-5.5`. A model the classifier does not allow shows the shell card. On any other provider, auto keeps the model serving the turn. |
| `spec.approval.channels` | object | no | Per-channel-type approval settings for `telegram`, `email`, `slack`, and `teams`. |
| `spec.approval.channels.telegram` | object | no | Telegram approval config. |
| `spec.approval.channels.telegram.enabled` | boolean | no | Whether Telegram users can approve. |
| `spec.approval.channels.telegram.approvers` | string[] | no | List of Telegram user IDs allowed to approve. Under `designated_approvers`, only these users' Telegram sessions run above `manual`. |
| `spec.approval.channels.telegram.allowModeChange` | boolean | no | Default `true`. When `true` or absent, Telegram sessions run at `allow_all`, up to `modeCeiling`. Only `false` caps that channel at `manual`. While a Telegram, Slack or Teams channel of this Host is active, control-api accepts a change to `false` and answers with a warning that the Telegram sessions get approval cards again. |
| `spec.approval.channels.email` | object | no | Email approval config. |
| `spec.approval.channels.email.enabled` | boolean | no | Whether email users can approve. |
| `spec.approval.channels.email.approvers` | string[] | no | List of email addresses allowed to approve. Under `designated_approvers`, only these users' email sessions may raise or keep a mode above `manual`. |
| `spec.approval.channels.email.allowModeChange` | boolean | no | Default `false`. Only when `true` may an email session store `auto` or `allow_all`, up to `modeCeiling`. Absent or `false` caps email at `manual`. Email identity is the From address, which a sender can forge. |
| `spec.approval.channels.slack` | object | no | Slack approval config. |
| `spec.approval.channels.slack.enabled` | boolean | no | Whether Slack users can approve. |
| `spec.approval.channels.slack.approvers` | string[] | no | List of Slack user IDs allowed to approve. Under `designated_approvers`, only these users' Slack sessions run above `manual`. |
| `spec.approval.channels.slack.allowModeChange` | boolean | no | Default `true`. When `true` or absent, Slack sessions run at `allow_all`, up to `modeCeiling`. Only `false` caps that channel at `manual`. While a Telegram, Slack or Teams channel of this Host is active, control-api accepts a change to `false` and answers with a warning that the Slack sessions get approval cards again. |
| `spec.approval.channels.teams` | object | no | Microsoft Teams approval config. |
| `spec.approval.channels.teams.enabled` | boolean | no | Whether Teams users can approve. |
| `spec.approval.channels.teams.approvers` | string[] | no | List of Teams user IDs allowed to approve. Under `designated_approvers`, only these users' Teams sessions run above `manual`. |
| `spec.approval.channels.teams.allowModeChange` | boolean | no | Default `true`. When `true` or absent, Teams sessions run at `allow_all`, up to `modeCeiling`. Only `false` caps that channel at `manual`. While a Telegram, Slack or Teams channel of this Host is active, control-api accepts a change to `false` and answers with a warning that the Teams sessions get approval cards again. |
| `spec.approval.tools` | object | no | Per-tool approval override map for native mcp-host tools. Map of tool name (e.g. `http_request`, `shell_exec`) to boolean: `true` requires approval in `manual` and `auto` sessions; it does not add an approval step to a Telegram, Slack or Teams session running at `allow_all`. `false` skips approval. A `false` does not loosen a tool that follows another tool's `true`: `json_transform` with `file` follows `file_read`, `git_read` follows `shell_exec` and `file_read`, `clerum__gfs_create_file_from_workspace` follows `clerum__gfs_create_file` and `file_read`, and `clerum__gfs_write_from_workspace` follows `clerum__gfs_write` and `file_read`; a followed `true` has the same limit for Telegram, Slack and Teams sessions at `allow_all`. Absent entries fall through to each tool's built-in default. An explicit `shell_exec: true` keeps a card on every shell call in auto. MCP tools (named `serverName__toolName`) are NOT covered. See `mcp-host/README.md#per-tool-approval-overrides` for the v1 tool list and warning behavior. Control UI edits this map on the agent's Approvals tab. |
| `spec.desktop` | object | no | Desktop environment configuration. |
| `spec.desktop.browser` | boolean | no | Enable Playwright browser tools (`browser_open`, `browser_screenshot`, etc.). |
| `spec.desktop.x11` | boolean | no | Enable X11 desktop tools (`desktop_screenshot`, `desktop_click`, `desktop_type`, etc.). |
| `spec.lifecycle.stateless` | boolean | no | Default `false`. Enables the stateless lifecycle: session state is persisted to the workspace volume and the controller may scale the agent to zero while idle (`status.lifecycle.state: suspended`). Rejected at reconcile (condition `StatelessEnableRejected`) for Hosts with channels or a desktop. |
| `spec.subAgents.enabled` | boolean | no | Default `false`. Turns helper sub-agents on: a channel task can spawn short-lived helpers that work on sub-tasks in parallel and hand their results back. Read live from the Host watch; no restart. Apply the CRD before any component that writes this block, because the apiserver prunes unknown fields. On an older CRD, a control-api write that also changes approval is refused with 422 naming `spec.subAgents`, and nothing is stored. |
| `spec.subAgents.helperTimeoutSeconds` | integer | no | Default `300`, range `30` to `900`. Maximum running time of one helper. Out of range is rejected by control-api; an invalid block read by mcp-host turns the feature off and logs `sub_agents_config_invalid`. |
| `spec.subAgents.helperApprovalCards` | boolean | no | Default `false`. When `true`, a helper call that needs the person's approval on a Desktop turn shows an approval card in the parent chat, one at a time, with a 10-minute expiry. On every other surface, and when `false`, the call is handed back to the parent. Read once when the spawn starts. |
| `spec.personalization` | object | no | Identity files (admin-managed, read-only to the agent). |
| `spec.personalization.enabled` | boolean | no | Whether mcp-host should reconcile identity files from this block. |
| `spec.personalization.identity` | string | no | Content of `IDENTITY.md` (system-prompt section "## Identity"). |
| `spec.personalization.soul` | string | no | Content of `SOUL.md` (system-prompt section "## Core Values"). |
| `spec.personalization.agents` | string | no | Content of `AGENTS.md` (system-prompt section "## Agent Instructions"). |
| `spec.personalization.user` | string | no | Content of `USER.md` (system-prompt section "## User Context"). |
| `spec.guardrails` | object | no | Opt-in guardrail policy. A Host without it runs no rules or hooks. See [Guardrails](#guardrails). |

### Guardrails

| Field | Description |
|-------|-------------|
| `guardrails.rules[]` | Tool-lane rules `{id, action: allow\|ask\|deny, reasonCode, match: {tool, arguments[]}}`. Every matching rule contributes and the strictest decision wins; array order is not precedence. Once any rule exists, a call that matches none resolves to `ask`. |
| `guardrails.hooks.<phase>[]` | Installed [LlmHook](llmhook.md) references `{id, digest}` per phase: `preToolUse`, `postToolUse`, `preCall`, `moderate`, `postCallSuccess`, `onError`. A referenced hook runs only at the phases it is referenced under that its own `lifecyclePoints` also declare. |
| `guardrails.builtins[]` | First-party hooks compiled into mcp-host (e.g. `prompt-shaping`, `token-trim`). |
| `guardrails.minInstalledHookTrustLevel` | `low` \| `mid` \| `high`: minimum trust level for hooks installed onto this Host. Checked by control-api when a hook is installed or upgraded, not at runtime. |
| `guardrails.capabilityCeiling[]` | Upper bound on the capabilities an install may grant: `may_deny`, `may_rewrite`, `may_substitute_result`, `may_add_context`. Checked at install/upgrade, not at runtime, so a hand-edited LlmHook is not re-validated against it. |
| `guardrails.approvalPolicies[]` | Accepted by the schema (`cli_only`, `channel_users`, `designated_approvers`) but not read by mcp-host today; `ask` decisions use `spec.approval`, or mcp-host's `CLERUM_APPROVAL_CONFIG` when `spec.approval` is unset. |
| `guardrails.limits` | `maxRules` (100) and `maxHookTimeoutMs` (5000, the transport timeout for each hook call on both lanes) are enforced; every hook call also has a fixed 15000 ms hard deadline, so a larger value has no effect. `maxHookOutputBytes` (65536 when a `limits` object is present; otherwise 1 MiB) caps `moderate`, `postCallSuccess` and `onError` hook responses. It does not apply to `preCall` (always 5 MiB) or to tool-lane hooks (1 MiB). `maxHooksPerPhase` is accepted but not enforced. |

Apply the CRD before any component writes `spec.guardrails`: the API server
silently prunes fields an older CRD does not know.

## Status Fields

| Field | Description |
|-------|-------------|
| `status.lifecycle` | Stateless lifecycle state: `state` (`active` \| `draining` \| `suspended`), `wakeHandledGeneration`, `reason`. |
| `status.conditions[]` | Standard conditions (e.g. `StatelessEnableRejected`). |

## Additional Printer Columns

`kubectl get hosts` displays: Host, Context, Secret, Provider.

## Example

```yaml
apiVersion: clerum.io/v1alpha1
kind: Host
metadata:
  name: chatllm
spec:
  host: chatLLM
  contextRef: context1
  secretRef: chatllm-api-keys
  model:
    provider: claude
    name: claude-opus-4-7
  workflowControl:
    scopes:
      - workflow:list
      - workflow:read
      - workflow:trigger
      - workflow:approval:resolve
      - workflow:approval:decide
  channels:
    - all-channels
  approval:
    defaultPolicy: designated_approvers
    # Highest mode sessions may run. Absent: allow_all for Desktop, Telegram, Slack and Teams sessions, manual for every other session. Read from this CR only.
    modeCeiling: manual
    channels:
      telegram:
        enabled: true
        approvers:
          - "123456789"
        allowModeChange: false
    tools:
      http_request: false   # skip approval — relies on CLERUM_HTTP_ALLOWLIST as the gate
      shell_exec: true      # explicit: in auto this keeps a card on every shell call. Remove it if auto should judge shell.
```

The referenced Secret must exist in the same namespace:

```bash
kubectl create secret generic chatllm-api-keys \
  --from-literal=openai-api-key=sk-xxx \
  --from-literal=claude-api-key=sk-ant-xxx \
  --from-literal=zai-api-key=zai-xxx \
  --from-literal=bailian-api-key=sk-xxx
```

## Approval mode ceiling

`spec.approval.modeCeiling` and each channel's `allowModeChange` are read from this Host CR only. The same fields in mcp-host's `CLERUM_APPROVAL_CONFIG` are ignored: that variable is parsed once at startup, so it cannot act as a live kill switch. The exception is dev mode (`CLERUM_DEV_MODE`), which has no Host watch and reads both fields from `CLERUM_APPROVAL_CONFIG`.

On a Host that mcp-host has read, an absent ceiling or a Host with no `spec.approval` means `allow_all` for Desktop, Telegram, Slack and Microsoft Teams sessions and `manual` for email and every other session. For Desktop it is only the maximum: a new chat starts at `manual` until its person picks another mode. A present value that is not a mode means `manual`, and so does a Host that mcp-host has not read yet. Telegram, Slack and Microsoft Teams sessions run at `allow_all`, whatever mode they stored, unless the ceiling or that channel's cap is lower; `allowModeChange: false` caps that channel at `manual`, and the switch defaults to on. An email session may rise above manual only when `email.allowModeChange` is `true`; the switch defaults to off, because the From address can be forged. Under an explicit `defaultPolicy` of `cli_only` or `designated_approvers`, a messaging session whose owner that policy does not allow runs as `manual` too, whatever mode it stored. A non-object `channels` caps every messaging channel at manual. A non-object channel block, or a non-boolean `allowModeChange`, caps that channel at manual. Either way mcp-host logs `approval_config_invalid` naming the field. Desktop is not capped by a channel switch. See [Configure approvals](../how-to/configure-approvals.md).

A Host whose approval policy comes only from the ConfigMap has no ceiling and default channel switches, because both are read from the CR only: Telegram, Slack and Teams sessions run at `allow_all`, Desktop chats can go up to it, email sessions read the absent ceiling as `manual`, and a ceiling or `allowModeChange` in the ConfigMap is ignored. The ConfigMap's `defaultPolicy` still caps messaging sessions whose owner it does not allow. mcp-host uses `spec.approval` or the ConfigMap policy as one whole object, so adding `spec.approval` replaces that policy. Copy `defaultPolicy`, `channels`, and `tools` into the CR in the same edit that sets the ceiling. While a Telegram, Slack or Teams channel of the Host is active, control-api accepts that edit, and its answer carries a warning for each change that caps those sessions: bringing `cli_only` or `designated_approvers`, setting an `allowModeChange: false` for one of those channels, or setting the ceiling to `manual` or `auto`. The last counts because the stored CR has no ceiling, which control-api ranks `allow_all`, so the edit lowers it. Each warning says that the sessions it caps get approval cards again.

An explicit `shell_exec: true`, including the example above, keeps a card on every `shell_exec` in auto, with no classifier and no shell memory. Remove that line if auto should judge shell. Allow-all runs it with no card. It also makes `git_read` card. A guardrail `ask` (an explicit `ask` rule, or the `unmatched_ask` default of a Host with guardrail rules) keeps its card in every interactive mode outside Telegram, Slack and Teams, allow-all included. A Telegram, Slack or Teams session at `allow_all` has no approval step, so there the call is refused: the tool does not run and the model gets an error.

`spec.approval.shellClassifierModel` is the model that judges shell when the Host's model provider (`spec.model.provider`) is `openai`. mcp-host builds the classifier only from the credentials of the Host's own provider, so on any other provider neither an `openai-api-key` in the Secret nor an OpenAI fallback's key enables it, and auto keeps the model serving the turn. Absent means `gpt-5.5`. An older CRD prunes the field, which is the same as absent. control-api does not rely on that: it refuses an approval change that the cluster's CRD cannot store. See [Configure approvals](../how-to/configure-approvals.md#classifier-coverage).

The **Modes and channels** card on the agent's **Approvals** tab in Control UI writes `modeCeiling`, `defaultPolicy`, and each channel's `allowModeChange` and `approvers`. It removes a channel's `enabled` only when the admin presses **Unblock**, and never sets `enabled: false`. Each save goes through control-api's Host PUT with the version it just read, and a change that lets some session run at a higher mode is confirmed in a dialog first. See [Modes and channels](../how-to/configure-approvals.md#modes-and-channels).

Control UI's **Set to Manual now** button writes `modeCeiling: manual` through control-api's Host PUT, with the version it just read. On a Host with an active Telegram, Slack or Teams channel, control-api accepts the lower ceiling and answers with a warning that those sessions get approval cards again; the page shows its own sentence for it. If control-api cannot list the CommunicationChannels, it still accepts the lower ceiling and answers with a warning that it could not check whether such a channel is active. On a Host with no `spec.approval` the button creates the block `{ modeCeiling: manual }`, which replaces the cluster default for that Host, and the page says so. Where that write is not strictly validated and the CRD lacks `modeCeiling`, it stores an empty `spec.approval`, which also replaces the cluster default; the page says so and does not remove it, and the how-to gives the command that does (see [Set to Manual now](../how-to/configure-approvals.md#set-to-manual-now)). A Host PUT or create through control-api that changes `spec.approval` logs a `host_approval_changed` line, and a PUT without `metadata.resourceVersion` whose `spec.approval` differs from the stored block, compared literally with no CRD defaults applied, is refused with `409 approval_requires_version`. See [Control UI](../how-to/configure-approvals.md#option-c--the-control-ui).

Apply this CRD before any component writes `modeCeiling` or `allowModeChange`. Until it is applied, control-api refuses an approval change that carries the new fields (`422 approval_field_unsupported`) and stores nothing, and the API server prunes them from another writer's write that does not use strict field validation; a pruned ceiling is the same as absent. A `modeCeiling` or an `allowModeChange: false` pruned before the CRD is applied is lost; write it again after. The upgrade raises Telegram, Slack and Teams sessions on a Host with no ceiling to `allow_all`, up to their channel cap, whatever mode they stored, and lets Desktop chats go up to `allow_all`. Email sessions keep reading an absent ceiling as `manual`. To keep cards in Desktop and those three channels, set `modeCeiling` before upgrading mcp-host, through control-api or by writing the Host CR directly (`kubectl`). While a Telegram, Slack or Teams channel of the Host is active, the new control-api answers that write with a warning that those sessions get approval cards again.

## Related

- [Context CRD](context.md) -- referenced via `spec.contextRef`
- [CommunicationChannel CRD](communicationchannel.md) -- referenced via `spec.channels[]`
- [CRD Index](README.md)
- [Example](../../charts/clerum-crds/examples/host-chatllm.yaml)
