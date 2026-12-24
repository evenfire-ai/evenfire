# Clerum Channel Reader

A Node.js/TypeScript application that receives messages from Telegram, Email (IMAP), Slack, and Microsoft Teams. `CommunicationChannel` config controls transport reachability and optional sender pre-filters. Workflow approval identity verification is a separate Profile UI flow and is enforced only by workflow approval/trigger handling.

## Modes

### Production Mode (default)

Watches CommunicationChannel CRDs in Kubernetes, filtered by `hostRef`. Reloads when CRDs change: it keeps the connected adapters when the change needs the same provider connections, and rebuilds them otherwise.

### Dev Mode

Reads channel config from `CLERUM_CHANNEL` environment variable. No Kubernetes access required.

## How It Works

1. **Loads config**: From Kubernetes CRDs (production) or env var (dev mode)
2. **Extracts transport filters**: Telegram `userIds` are an optional legacy pre-filter; Email requires `emails` on every group; Slack requires either `userIds` + `workspaceId` (stable identity — the only form usable for workflow approval decisions) or legacy `userNames`. The CRD enforces this (`required`/`anyOf`) and `channelConfigValidation.ts` re-checks it at load
3. **Polls channels**: Connects to messaging platforms and fetches new messages
4. **Filters transport input**: Applies configured sender pre-filters before forwarding messages to the runtime
5. **Delegates workflow identity**: Workflow approval commands are authorized later through verified approval-medium accounts and workflow permissions

## Configuration

### Environment Variables

| Variable                              | Required  | Default                                | Description                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------- | --------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLERUM_DEV_MODE`                     | No        | `false`                                | Enable dev mode (read config from env var)                                                                                                                                                                                                                                                                                                      |
| `CLERUM_CHANNEL`                      | Dev mode  | -                                      | Channel config JSON (dev mode only)                                                                                                                                                                                                                                                                                                             |
| `CLERUM_HOST_REF`                     | Prod mode | -                                      | Filter CommunicationChannels by this `hostRef`                                                                                                                                                                                                                                                                                                  |
| `CLERUM_NAMESPACE`                    | No        | "" (all)                               | Namespace to watch (production mode)                                                                                                                                                                                                                                                                                                            |
| `CLERUM_TELEGRAM_BOT_TOKEN`           | Dev mode  | -                                      | Telegram Bot API token. **Dev mode only** — production reads it from `spec.credentialsSecretRef` (key `telegram-bot-token`).                                                                                                                                                                                                                    |
| `CLERUM_SLACK_BOT_TOKEN`              | Dev mode  | -                                      | Slack Bot OAuth token (xoxb-...). **Dev mode only** — production reads it from `spec.credentialsSecretRef` (key `slack-bot-token`).                                                                                                                                                                                                             |
| `CLERUM_EMAIL_IMAP_HOST`              | No        | -                                      | IMAP server host                                                                                                                                                                                                                                                                                                                                |
| `CLERUM_EMAIL_IMAP_PORT`              | No        | `993`                                  | IMAP server port                                                                                                                                                                                                                                                                                                                                |
| `CLERUM_EMAIL_SMTP_HOST`              | No        | falls back to `CLERUM_EMAIL_IMAP_HOST` | SMTP host for the **send** path. Set this when your outbound host differs from IMAP.                                                                                                                                                                                                                                                            |
| `CLERUM_EMAIL_SMTP_PORT`              | No        | `587`                                  | SMTP server port (send path)                                                                                                                                                                                                                                                                                                                    |
| `CLERUM_EMAIL_USERNAME`               | Dev mode  | -                                      | IMAP username. **Dev mode only** — production reads it from `spec.credentialsSecretRef` (key `email-username`).                                                                                                                                                                                                                                 |
| `CLERUM_EMAIL_PASSWORD`               | Dev mode  | -                                      | IMAP password. **Dev mode only** — production reads it from `spec.credentialsSecretRef` (key `email-password`).                                                                                                                                                                                                                                 |
| `CLERUM_POLL_INTERVAL_SECONDS`        | No        | `2`                                    | Seconds between polling cycles. Telegram messages land in an in-memory queue via grammY long-polling and `pollCycle` only drains it. Email is fetched _during_ the cycle (IMAP), so this interval bounds its delivery latency. Slack messages are not polled: they arrive as hand-offs from workflow-approval-request-reader (`slack.message`). |
| `CLERUM_ENABLE_RESPONSE_ATTACHMENTS`  | No        | `true`                                 | Enable response attachment delivery. Set to `false` to disable non-workflow response attachments.                                                                                                                                                                                                                                               |
| `CLERUM_ATTACHMENT_MAX_COUNT`         | No        | `3`                                    | Max attachments delivered per response                                                                                                                                                                                                                                                                                                          |
| `CLERUM_ATTACHMENT_MAX_BYTES`         | No        | `52428800`                             | Max decoded bytes per attachment                                                                                                                                                                                                                                                                                                                |
| `CLERUM_CONVERSATION_QUEUE_MAX_DEPTH` | Yes       | - (`64` in the ConfigMap)              | Most messages waiting or running in one conversation's FIFO queue. A positive integer; the process refuses to start without it.                                                                                                                                                                                                                 |
| `CLERUM_CONVERSATION_QUEUE_MAX_TOTAL` | Yes       | - (`256` in the ConfigMap)             | Most messages waiting or running across all conversation queues of the process. A positive integer, at least `CLERUM_CONVERSATION_QUEUE_MAX_DEPTH`; the process refuses to start without it.                                                                                                                                                    |
| `CLERUM_SLACK_CONTEXT_MAX_MESSAGES`   | No        | `1000`                                 | Most messages of a Slack thread or channel read as context before a message is answered, that message and the root message of a thread not counted. A whole number from 1 to 1000; the process refuses to start with any other value.                                                                                                           |
| `CLERUM_TEAMS_CONTEXT_MAX_MESSAGES`   | No        | `200`                                  | Most messages of a Teams thread, channel or group chat read as context before a message is answered, that message and the first post of a thread not counted. A whole number from 1 to 500; the process refuses to start with any other value.                                                                                                  |
| `CLERUM_PROFILE_UI_URL`               | No        | -                                      | Base URL of the Profile UI. When set, the notice to a Slack or Teams sender with no linked account ends with this link; when unset the notice still sends, just without a link. The text a whole conversation can read (Telegram, or Teams when it refuses the private notice) never has it.                                                    |

Attachment delivery behavior:

- Telegram: JPEG attachments are sent as photos. Workflow result documents and supported internal generated artifacts are sent as documents.
- Slack: workflow result documents and supported internal generated artifacts are uploaded as real files (`files.uploadV2`). Any attachment outside those two categories is not delivered; the text reply then carries a note counting the undeliverable attachments.
- Email: the text reply is sent with an attachment-availability note; no attachment is delivered.

## Dev Mode

For local development without Kubernetes, use dev mode:

```bash
export CLERUM_DEV_MODE=true
export CLERUM_CHANNEL='{
  "hostRef": "chatllm",
  "telegram": [
    {
      "channelId": "telegram1",
      "chatType": "private",
      "userIds": ["123456789"]
    }
  ]
}'
export CLERUM_TELEGRAM_BOT_TOKEN="your-token"
export CLERUM_CONVERSATION_QUEUE_MAX_DEPTH=64
export CLERUM_CONVERSATION_QUEUE_MAX_TOTAL=256

npm start
```

The `CLERUM_CHANNEL` JSON matches the CommunicationChannel CRD spec:

```json
{
  "hostRef": "chatllm",
  "telegram": [
    {
      "channelId": "telegram1",
      "chatType": "private",
      "userIds": ["123456789", "987654321"]
    }
  ],
  "email": [
    {
      "channelId": "INBOX",
      "emails": ["user@example.com"]
    }
  ],
  "slack": [
    {
      "channelId": "C01234567",
      "workspaceId": "T01234567",
      "userIds": ["U01234567", "U07654321"]
    }
  ]
}
```

Slack groups must supply either `userIds` + `workspaceId` or the legacy `userNames`. Only the `userIds` + `workspaceId` form is a valid workflow-approval identity; `userNames` is a legacy chat-only allowlist. When `userIds` are set, `channelId` must be a stable Slack channel ID (`C…`, `D…`, or `G…`) and `workspaceId` a team ID (`T…`).

## Production Mode (Kubernetes)

### Kubernetes API Access

Each per-Host reader runs under its own ServiceAccount `channel-reader-<host>` in the `channels` namespace. host-context-controller creates it together with a Role and a RoleBinding of the same name, and sets `CLERUM_NAMESPACE` to the pod's namespace. The Role grants `list` and `watch` on `communicationchannels.clerum.io` in the `channels` namespace, and `get` on the own credentials Secret, `cc-<channel-name>-credentials`, of each CommunicationChannel of the Host whose `spec.credentialsSecretRef` names it — the reader reads them through the Kubernetes API to resolve the bot tokens:

```yaml
# Role channel-reader-<host> in the `channels` namespace
rules:
  - apiGroups: ['clerum.io']
    resources: ['communicationchannels']
    verbs: ['list', 'watch']
  - apiGroups: ['']
    resources: ['secrets']
    verbs: ['get']
    resourceNames: ['cc-<channel-name>-credentials'] # one per channel that names its own Secret
```

host-context-controller rewrites `resourceNames` when a CommunicationChannel of the Host is added or removed, or starts or stops naming its own Secret, and leaves the Secret rule out while no CommunicationChannel of the Host names its own Secret. A CommunicationChannel that names another Secret gets no grant for it. No ClusterRole and no shared reader ServiceAccount are involved.

When a CommunicationChannel names a Secret that is not its own, the reader refuses it without reading the Secret, even if the Role grants that name because another CommunicationChannel of the Host owns it. When the API refuses the read of the own Secret with 403 (for example before the Role lists a newly referenced one), the read is refused too. In both cases the reader leaves that CommunicationChannel out of its channel set, logs `channel_credentials_denied` with the channel and the Secret name, and keeps serving the other channels. It retries a 403 refusal: first after one poll interval, then after a delay that doubles up to 60 seconds. A CommunicationChannel that names another Secret is not retried: it stays out, logged on each pass, until the CommunicationChannel changes. A CommunicationChannel change is applied on the next poll cycle and starts the delay over. A missing Secret (404) is not a refusal: the channel stays in the set without credentials. If every CommunicationChannel that names a Secret is refused at start, or a Secret read fails for any other reason, start fails and the process exits. The reader reads no Secret while none of its channels has an entry for Telegram, email, Slack or Teams, or settings that start the Telegram, Slack or Teams adapter without one, so it then starts whatever the channels name.

### Example CommunicationChannel CRD

```yaml
apiVersion: clerum.io/v1alpha1
kind: CommunicationChannel
metadata:
  name: my-channels
spec:
  hostRef: chatllm # Must match CLERUM_HOST_REF
  # In production mode, credentials are read ONLY from this Secret (in the
  # `channels` namespace). The CLERUM_*_TOKEN env vars are dev-mode only.
  credentialsSecretRef:
    name: cc-my-channels-credentials # must be cc-<metadata.name>-credentials
  telegram:
    - channelId: telegram1
      chatType: private
      userIds:
        - '123456789'
  email:
    - channelId: INBOX
      emails:
        - user@example.com
  slack:
    - channelId: C01234567 # stable channel ID required when userIds are set
      workspaceId: T01234567
      userIds:
        - U01234567
```

When you create, update, or delete this CRD, the channel-reader automatically detects the change and reloads its channels. The adapters are rebuilt only when the set of provider connections changes.

## Local Development

### Dev Mode (recommended for local)

```bash
npm install
npm run build

export CLERUM_DEV_MODE=true
# Must match the mcp-host Host name (mcp-host dev mode defaults to dev-host).
# channel-reader's own dev default is "dev", which mcp-host rejects with 403.
export CLERUM_HOST_REF=dev-host
# Dev mode defaults to http://localhost:8080; set this if mcp-host runs elsewhere.
export CLERUM_MCP_HOST_URL="http://localhost:8080"
export CLERUM_CHANNEL='{"hostRef":"dev-host","telegram":[{"channelId":"test","chatType":"private","userIds":["123"]}]}'
export CLERUM_TELEGRAM_BOT_TOKEN="your-token"
export CLERUM_CONVERSATION_QUEUE_MAX_DEPTH=64
export CLERUM_CONVERSATION_QUEUE_MAX_TOTAL=256
npm start
```

### Production Mode

The CRD watcher tries `loadFromCluster()` first and falls back to `loadFromDefault()` (`src/k8sClient.ts`), so production mode can also run off-cluster against whatever `~/.kube` context is current — the ServiceAccount token is used only when the process runs as a pod. Credentials are resolved exclusively from the Secret named by `CommunicationChannel.spec.credentialsSecretRef.name` in the `channels` namespace, which must be the channel's own (`cc-<channel-name>-credentials`); the `CLERUM_TELEGRAM_BOT_TOKEN` / `CLERUM_SLACK_BOT_TOKEN` / `CLERUM_EMAIL_USERNAME` / `CLERUM_EMAIL_PASSWORD` env vars are read by the dev-mode resolver only and are ignored in production. Running it locally therefore requires a kubeconfig whose user can read the CommunicationChannels and the credentials Secret.

```bash
# Uses the in-cluster ServiceAccount when run as a pod, otherwise the current kubeconfig context.
export CLERUM_HOST_REF="chatllm"
export CLERUM_CONVERSATION_QUEUE_MAX_DEPTH=64
export CLERUM_CONVERSATION_QUEUE_MAX_TOTAL=256
npm start
```

For local iteration, use dev mode above.

## Docker

```bash
# Build image
docker build -t clerum/channel-reader:latest .

# Run in dev mode against an mcp-host on the Docker host's port 8080
docker run --rm \
  --add-host=host.docker.internal:host-gateway \
  -e CLERUM_DEV_MODE=true \
  -e CLERUM_HOST_REF=dev-host \
  -e CLERUM_CONVERSATION_QUEUE_MAX_DEPTH=64 \
  -e CLERUM_CONVERSATION_QUEUE_MAX_TOTAL=256 \
  -e CLERUM_MCP_HOST_URL=http://host.docker.internal:8080 \
  -e CLERUM_CHANNEL='{"hostRef":"dev-host","telegram":[{"channelId":"test","chatType":"private","userIds":["123"]}]}' \
  -e CLERUM_TELEGRAM_BOT_TOKEN="your-token" \
  clerum/channel-reader:latest
```

Production mode inside a container needs Kubernetes credentials: as a pod it picks up the mounted ServiceAccount token, and any other runtime must have a kubeconfig mounted for the `loadFromDefault()` fallback to find. In the cluster, host-context-controller creates the per-Host `channel-reader-<host>` Deployment for you — see below.

## Deploy to Kubernetes

There is no standalone channel-reader Deployment to apply. The legacy static Deployment was retired in favor of **per-Host `channel-reader-<host>` Deployments created by host-context-controller** (HCC) from the `Host` CR. HCC also creates each reader's ServiceAccount, Role and RoleBinding (see Kubernetes API Access above). The only static piece is the `clerum-channel-reader-config` ConfigMap, which the per-Host pods reference — it lives in `deploy/base/channels/` in the `channels` namespace and ships with the platform deploy.

**Deploy order with workflow-approval-request-reader:** roll out channel-reader (the HCC image, `CONTEXT_MAPPER_CHANNEL_READER_IMAGE`) to every Host first, then the reader. [Upgrade order in Connect Slack](../docs/how-to/connect-slack.md#upgrade-order) gives the full order and what each mix of versions does.

1. **Install CRDs** (if not already), from the repo root:

```bash
helm install clerum-crds charts/clerum-crds
```

2. **Deploy the platform** (namespaces, RBAC, ConfigMap, HCC), from the repo root:

```bash
kubectl apply -k deploy/overlays/minikube   # or your own overlay
```

3. **Create the credentials Secret** in the `channels` namespace, named `cc-<channel-name>-credentials`, holding the keys channel-reader reads (`telegram-bot-token`, `slack-bot-token`, `teams-app-password`, `email-username`, `email-password`), then reference it from the CommunicationChannel via `spec.credentialsSecretRef.name`.

4. **Create a CommunicationChannel** with a `hostRef` matching an existing `Host` (see the example above). HCC reconciles the per-Host channel-reader Deployment; the reader picks up the CRD and reloads on change.

5. **Check logs**:

```bash
# `app=channel-reader` matches every per-Host reader; app.kubernetes.io/name
# is the per-Host value `channel-reader-<host>`.
kubectl logs -n channels -l app=channel-reader -f
```

## Project Structure

```
channel-reader/
├── src/
│   ├── main.ts                    # Entry point, polling loop, dev/prod mode
│   ├── config.ts                  # Environment configuration
│   ├── types.ts                   # Shared TypeScript types
│   ├── k8sClient.ts               # Kubernetes CRD watcher (production mode)
│   ├── credentials.ts             # Secret-backed + dev-mode credential resolvers
│   ├── channelConfigValidation.ts # CommunicationChannel spec validation
│   ├── handoffServer.ts           # Inbound handoff HTTP listener
│   ├── rpcClient.ts               # mcp-host runtime client
│   ├── progressClient.ts          # Task progress streaming
│   ├── progressFormatter.ts       # Progress rendering
│   ├── notificationDeliveryClient.ts
│   ├── telegramCallbackData.ts    # Telegram callback payload codec
│   ├── workflowApproval*.ts       # Workflow approval coordination/decisions
│   └── channels/
│       ├── index.ts               # Channel adapter exports
│       ├── base.ts                # Shared utilities
│       ├── telegram.ts            # Telegram adapter (grammY)
│       ├── email.ts               # Email adapter (ImapFlow)
│       ├── slack.ts               # Slack adapter (@slack/web-api)
│       ├── telegramDelivery.ts
│       ├── telegramOperationalMessage.ts
│       ├── telegramProviderTarget.ts
│       └── telegramVerification.ts
├── Dockerfile
├── package.json
└── tsconfig.json
```

Kubernetes manifests are not vendored here — the static ConfigMap lives in `deploy/base/channels/`, and the per-Host Deployment, ServiceAccount, Role and RoleBinding are generated by host-context-controller.
