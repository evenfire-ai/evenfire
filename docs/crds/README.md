# CRD Reference

evenfire defines **9** Custom Resource Definitions under the `clerum.io/v1alpha1`
API group (historical code name — see [code names](../concepts/code-names.md)).

Install via the Helm chart:

```bash
helm install clerum-crds ./charts/clerum-crds
```

Helm 3 does not upgrade `crds/`. For an upgrade, follow the
[general order](../deploy/releases-and-upgrades.md#general-order): the release-floor
check comes first, then the CRD YAML is applied again:

```bash
kubectl apply -f ./charts/clerum-crds/crds/
```

## CRDs

| CRD                  | Kind                   | Scope      | Purpose                                                                                   | Reference                                          |
| -------------------- | ---------------------- | ---------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Host                 | `Host`                 | Namespaced | Agent instance: model provider, context, secret, channels, approval                       | [host.md](host.md)                                 |
| Context              | `Context`              | Namespaced | MCP server allowlist (and related scope) for Hosts; Control UI auto-creates one per agent | [context.md](context.md)                           |
| McpServer            | `McpServer`            | Namespaced | Connector deployment (image, transport, auth incl. OAuth, env, egress)                    | [mcpserver.md](mcpserver.md)                       |
| LlmHook              | `LlmHook`              | Namespaced | Installed guardrail hook called by mcp-host around LLM/tool calls                         | [llmhook.md](llmhook.md)                           |
| CommunicationChannel | `CommunicationChannel` | Namespaced | Telegram / Email / Slack / Microsoft Teams config + who can talk to the agent             | [communicationchannel.md](communicationchannel.md) |
| WorkflowRecipe       | `WorkflowRecipe`       | Namespaced | Multi-workload composition with MCP registration                                          | [workflowrecipe.md](workflowrecipe.md)             |
| WorkflowRecipePolicy | `WorkflowRecipePolicy` | Namespaced | Governance policy for WorkflowRecipes                                                     | [workflowrecipepolicy.md](workflowrecipepolicy.md) |
| SharedFileSystem     | `SharedFileSystem`     | Namespaced | Per-team shared workspace (read-only to agents)                                           | [sharedfilesystem.md](sharedfilesystem.md)         |
| GlobalFileSystem     | `GlobalFileSystem`     | Namespaced | Brokered global drive with audited access                                                 | [globalfilesystem.md](globalfilesystem.md)         |

## Relationships

```
Host
 |-- contextRef  -->  Context
 |       |-- mcpServers[]     -->  McpServer (0..N)
 |       |-- shared FS refs   -->  SharedFileSystem (0..N, when configured)
 |-- secretRef   -->  K8s Secret (API keys)
 |-- channels[]  -->  CommunicationChannel (by name)
 |-- approval    -->  policy for tool gates
 |-- guardrails.hooks  -->  LlmHook (0..N, llm-hooks namespace)

WorkflowRecipe  --governed by-->  WorkflowRecipePolicy
GlobalFileSystem  (singleton-style governed drive; API via gfs-controller)
```

## Working examples

Ready-to-apply manifests:  
[`charts/clerum-crds/examples/`](../../charts/clerum-crds/examples/).

## Service ownership

| CRD                  | Primary consumers                                      |
| -------------------- | ------------------------------------------------------ |
| Host                 | mcp-host                                               |
| Context              | host-context-controller                                |
| McpServer            | host-context-controller                                |
| LlmHook              | host-context-controller (reconciles), mcp-host (reads) |
| CommunicationChannel | channel-reader                                         |
| WorkflowRecipe       | workflow-recipes (WRC)                                 |
| WorkflowRecipePolicy | workflow-recipes (WRC)                                 |
| SharedFileSystem     | host-context-controller, workspace-files-controller    |
| GlobalFileSystem     | host-context-controller, gfs-controller                |
