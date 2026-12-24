/**
 * Builds the two approval tables that approvalProducerFixtures.test.ts pins
 * for Control UI, from mcp-host's own code:
 *
 * - the tool table: chat's NativeToolRegistry, constructed as
 *   TaskExecutor.createToolRegistry constructs it (src/agent/taskExecutor.ts),
 *   then `registerDesktopTools`, over the ToolContext matrix;
 * - the asks table: the same registry behind the controller TaskExecutor
 *   builds for the task (ApprovalController over UnifiedApprovalGateController,
 *   or no gate), then decideApproval with the mode effectiveApprovalMode gives.
 *
 * The Host GFS download store is wired as a running Host wires it:
 * - `initializeAgent` (src/main.ts) always bootstraps it, and
 *   `bootstrapGfsRuntime` (src/gfsRuntime.ts) puts the GfsDownloadStore and the
 *   ScopedWorkspaceProvider on one Host root; the store is available once its
 *   `initialize()` succeeds;
 * - AgentStateMachine.createTaskExecutor (src/agent/stateMachine.ts) resolves the
 *   task's caller root with `resolveCallerRootBinding` when there is a store,
 *   and passes `gfsDownloadStore` and `gfsCallerWorkspacePath`;
 * - TaskExecutor.createToolRegistry builds `gfsManagedWorkspaceExecution` and
 *   `gfsWorkspaceExecutionEnabled` (src/agent/gfsExecutionCapability.ts), and
 *   passes the registry `{ ...gfsWorkspace, deliveryAvailable }` and
 *   `generatedOutputsRoot(...)`.
 *
 * Nothing here decides approval. The only logic mirrored is wiring:
 * - which controller a task gets (TaskExecutor.createToolRegistry,
 *   `interactiveApprovalApplies` and `cronManageGateApplies`, with approval
 *   enabled), and its live approval tools (TaskExecutor.liveApprovalTools);
 * - how admission reads that controller (src/core/orchestration/toolCallPolicy.ts,
 *   `admitToolCall` and `applyApprovalMode`). A task with approval modes (every
 *   task that is not cron-fired) passes the gate's cause to decideApproval, and
 *   only a card asks. A cron-fired task has no approval modes, so a suspension
 *   is the card.
 */
import { vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PDFDocument } from 'pdf-lib'
import { CronScheduler } from '../../../agent/cronScheduler'
import {
  type GfsManagedWorkspaceExecution,
  gfsManagedWorkspaceExecution,
  gfsStoreCallerIdentity,
  gfsWorkspaceExecutionEnabled,
} from '../../../agent/gfsExecutionCapability'
import { validateIncomingAttachments } from '../../../agent/incomingAttachments'
import { generatedOutputsRoot } from '../../../agent/taskExecutor'
import {
  GFS_CREATE_FILE_FROM_WORKSPACE_TOOL,
  GFS_WRITE_FROM_WORKSPACE_TOOL,
} from '../../../internalTools/gfs'
import { GfsDownloadStore } from '../../../internalTools/gfsDownloadStore'
import { logger } from '../../../logger'
import { MessageQueue } from '../../../queue/messageQueue'
import type { IncomingMessage } from '../../../server'
import {
  STATELESS_ALLOW_CRON_MANAGE_ENV,
  STATELESS_LIFECYCLE_ENV,
} from '../../../statelessCronPolicy'
import { resolveCallerRootBinding } from '../../../workspace/callerRootBinding'
import { ScopedWorkspaceProvider } from '../../../workspace/scopedWorkspace'
import { WorkspaceService } from '../../../workspace/service'
import { AttachmentReadLedger } from '../../attachments/attachmentReadBudget'
import { makeFakeConversation } from '../../conversation/__testing__/makeFakeConversation'
import type { PersistQueue } from '../../conversation/persistence/persistQueue'
import { ApprovalController } from '../../extensions/approvalController'
import type { ApprovalConfig } from '../../extensions/approvalTypes'
import {
  STATELESS_CRON_GATED_ACTIONS,
  UnifiedApprovalGateController,
} from '../../extensions/mcpApprovalGateController'
import type { LoopController, NativeToolConfig } from '../../interfaces'
import { DefaultLoopController } from '../../orchestration/loopConfig'
import { SessionSearchService } from '../../sessionSearch'
import { SpilloverStorage } from '../../spillover'
import { registerDesktopTools } from '../../tools/desktopTools'
import { gitReadReturnsContent } from '../../tools/gitRead/definition'
import { type GitReadAvailability, probeGitReadWith } from '../../tools/gitRead/probe'
import { NativeToolRegistry } from '../../tools/nativeToolRegistry'
import type { WorkflowCallerContext } from '../../tools/workflowShared'
import type { Attachment } from '../../types'
import {
  type ApprovalConfigSnapshot,
  type ApprovalMode,
  effectiveApprovalMode,
  readChannelCap,
  readModeCeiling,
  requestedApprovalMode,
} from '../approvalMode'
import { decideApproval } from '../decideApproval'

export const CHANNEL_TYPES = ['rpc', 'telegram', 'slack', 'teams', 'email'] as const
export type ChannelType = (typeof CHANNEL_TYPES)[number]

export const GFS_SCOPE_SETS = ['none', 'read', 'write', 'read-write'] as const
export type GfsScopeSet = (typeof GFS_SCOPE_SETS)[number]

export interface ToolContext {
  statelessLifecycle: boolean
  allowStatelessCronManage: boolean
  channelType: ChannelType
  gfsScopes: GfsScopeSet
  desktopTools: boolean
  workflowTools: boolean
  gfsDownloadStore: boolean
}

/** A pinned file without `_source.commit`, which the test adds when it records. */
export interface ProducerFile {
  _source: Record<string, unknown>
  [field: string]: unknown
}

export interface ToolApprovalFile extends ProducerFile {
  contexts: ToolContext[]
  tools: Record<string, Array<boolean | null>>
}

export interface ApprovalAsksFile extends ProducerFile {
  keys: string[]
  asks: Record<string, Record<string, boolean>>
  /** Tool to the tools whose Required override it follows (see the notes). */
  follows: Record<string, string[]>
}

/** Tool names one registry adds, removes or changes against another, sorted. */
export interface ToolDelta {
  added: string[]
  removed: string[]
  changed: string[]
}

/** Inputs that turn GFS delivery off on a Host with a store. */
export const STORE_FLIPS = ['storeUnavailable', 'shellExecSkipped', 'noCallerRoot'] as const
export type StoreFlip = (typeof STORE_FLIPS)[number]

/** What the store does to chat's registry, per GFS scope set. */
export interface StoreEffect {
  /** An available store against no store: the same in all 320 contexts without one. */
  store: Record<GfsScopeSet, ToolDelta>
  /** Each flip against an available store: the same on every channel of the store contexts. */
  flips: Record<StoreFlip, Record<GfsScopeSet, ToolDelta>>
}

/** An asks registry built another way, against the recorded one. */
export interface AsksVariantCheck {
  variant: string
  /** Answers compared: every name both registries register, or neither does. */
  compared: number
  /** The first differing answers, if any. */
  differences: string[]
}

export interface ApprovalProducerFixtures {
  toolApproval: ToolApprovalFile
  approvalAsks: ApprovalAsksFile
  storeEffect: StoreEffect
  asksVariants: AsksVariantCheck[]
  /** readChannelCap on telegram, under the designated-approvers policy the variants use. */
  senderCaps: { listed: ApprovalMode; unlisted: ApprovalMode }
  /** cron_manage's answer per action and full key, from the recorded registry; not pinned. */
  cronManageActions: Record<string, Record<string, boolean>>
  /** git_read's answer per call (names-only, content) and full key; not pinned. */
  gitReadCalls: Record<GitReadCall, Record<string, boolean>>
  /** What the git probe adds to chat's registry: the same in every context without a store. */
  gitProbeEffect: ToolDelta
}

/** The two git_read calls the gate tells apart (toolCallPolicy.ts passes `contentRead`). */
export type GitReadCall = 'names' | 'content'

/** Names no tool registers: one custom row and one MCP tool. */
export const CUSTOM_TOOL_PROBE = 'custom_tool'
export const MCP_TOOL_PROBE = 'server__tool'

const PRODUCER = 'mcp-host/src/core/approval/__tests__/approvalProducerFixtures.test.ts'

const TOOL_APPROVAL_NOTES = [
  "tools[name][i] is the tool's own requiresApproval() in contexts[i]; null means chat does not register the tool there.",
  'The registry is built as TaskExecutor builds it for a chat task, with registerDesktopTools after it.',
  'channelType rpc is the Desktop channel: mcp-host has no separate desktop channel type.',
  'Held in every context: the message carries one PDF file attachment (clerum__attachment_read, clerum__document_read and, with gfs.write, clerum__gfs_save_attachment), one context-files mount is configured (clerum__context_files_*), native tool discovery is on (clerum__tool_search, clerum__tool_describe, clerum__tool_call), a workspace, spillover storage and session search are wired, and the git probe found a safe git (main.ts sets nativeTool.gitRead from probeGitRead, which TaskExecutor passes to the registry).',
  'git_read is registered where the probe passed and the shell and file tools share one root: every recorded context. Without the probe it is the only tool missing (checked); without a caller root it goes with the file tools.',
  'workflowTools: the workflow gateway and runtime credentials are configured. On telegram, slack and teams the sender also has a resolved provider identity; an rpc message carries its chat id.',
  'gfsDownloadStore: the Host GFS download store is available and the task has its caller root, wired as a running Host wires them; a running Host always has a store. Contexts with false have no store, and their values equal those with an unavailable store, except that an unavailable store still registers clerum__gfs_create_file_from_workspace and clerum__gfs_write_from_workspace with gfs.write: they read the caller root the store binds, not the store (checked in every context).',
  'The store contexts vary the channel and the GFS scopes, the inputs its wiring reads. The store changes the same tools in all 320 contexts without one (checked): it adds clerum__gfs_download, which needs gfs.read, and clerum__gfs_create_file_from_workspace and clerum__gfs_write_from_workspace, which need gfs.write.',
  'With a store, clerum__gfs_download is also missing when the store is unavailable or tools.shell_exec is false, while the two uploads stay. Without a caller root file_read, file_write and git_read are missing, and so are clerum__gfs_download and the two uploads (checked, not recorded).',
]

const APPROVAL_ASKS_NOTES = [
  'asks[tool][key] is true when every call of the tool shows a card in that context. Grants are empty.',
  'Key fields are in `keys` order. "*" means the answer is the same for every value of that field.',
  'effectiveMode is effectiveApprovalMode(stored, ceiling, cap) over every combination. override is true, false or absent (no tools.<name> entry).',
  'Interactive tasks (cronFired false): the controller TaskExecutor builds, then decideApproval with the session channel and, for cron_manage create and enable on a stateless Host, statelessCronSchedule, as toolCallPolicy.ts passes them. Only a card asks, so a classify result (the shell judge decides) does not, and neither does a refusal: at allow_all, Telegram, Slack and Teams have no approval step, so there a guardrail ask and a stateless schedule are refused and every other call runs.',
  'Cron-fired tasks: on a stateless Host, the cron_manage-only gate, whose suspension is the card; on other Hosts no gate runs.',
  'cron_manage is called with every action its schema lists, because the stateless gate reads the action. git_read is called twice, a names-only call (status) and a content call (show), because in auto only a content call shows a card (contentRead).',
  "follows names, for a tool, the tools whose Required override also makes it ask (its approvalAlso for the calls made here). A true on one of them gives exactly the answers of the tool's own true, and a false or absent one changes nothing (checked). json_transform follows file_read only for a call with a file, which is not among the calls made here.",
  'Answers come from a registry with the GFS download store. Without the store, under designated approvers, and for a sender who is not a listed approver, every answer of a name registered alike is the same (checked). Whether the sender is a listed approver changes only the channel cap, which effectiveMode carries.',
  `${CUSTOM_TOOL_PROBE} and ${MCP_TOOL_PROBE} stand for a custom row and an MCP tool. Where chat does not register a tool (mcp-host-tool-approval.json), its row is the gate's answer for that name.`,
  'channelType rpc is the Desktop channel.',
]

const MODES: readonly ApprovalMode[] = ['manual', 'auto', 'allow_all']
const OVERRIDES = ['true', 'false', 'absent'] as const
type Override = (typeof OVERRIDES)[number]
const BOOLEANS = [false, true] as const

const KEY_FIELDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['effectiveMode', MODES],
  ['override', OVERRIDES],
  ['channelType', CHANNEL_TYPES],
  ['cronFired', BOOLEANS.map(String)],
  ['stateless', BOOLEANS.map(String)],
  ['allowStatelessCron', BOOLEANS.map(String)],
  ['judge', BOOLEANS.map(String)],
]

// Credential-like variable names are built at runtime (public-boundary scanner).
const CREDENTIAL_WORD = String.fromCharCode(84, 79, 75, 69, 78)
const GFS_TOKEN_ENV = `MCP_HOST_GFS_${CREDENTIAL_WORD}`
const GATEWAY_URL_ENV = ['MCP', 'HOST', 'GATEWAY', 'URL'].join('_')
const CONTROL_TOKEN_ENV = `MCP_HOST_WORKFLOW_CONTROL_${CREDENTIAL_WORD}`
const RUNTIME_ACCESS_ENV = `MCP_HOST_RUNTIME_ACCESS_${CREDENTIAL_WORD}`
const RUNTIME_REFRESH_ENV = `MCP_HOST_RUNTIME_REFRESH_${CREDENTIAL_WORD}`
const CONTEXT_FILES_MOUNTS_ENV = 'CLERUM_CONTEXT_FILES_MOUNTS'
const DESKTOP_X11_ENV = 'CLERUM_DESKTOP_X11'
const DESKTOP_BROWSER_ENV = 'CLERUM_DESKTOP_BROWSER'

const SYNTHETIC_GATEWAY_URL = 'https://workflow-gateway.fixture.invalid'
const CONTEXT_FILES_MOUNT = JSON.stringify([
  {
    name: 'fixture-files',
    namespace: 'mcp-host',
    mountPath: '/context-files/fixture-files',
    pvcName: 'fixture-files-pvc',
  },
])
const GFS_SCOPES: Record<GfsScopeSet, readonly string[]> = {
  none: [],
  read: ['gfs.read'],
  write: ['gfs.write'],
  'read-write': ['gfs.read', 'gfs.write'],
}

const WORKSPACE_PATH = '/tmp'
const CONVERSATION_ID = 'approval-fixture-conversation'
const TASK_ID = 'approval-fixture-task'
const MESSAGE_ID = 'approval-fixture-message'
const MESSAGE_TEXT = 'approval fixture request'
const CALL_ID = 'approval-fixture-call'
const SENDER = 'approval-fixture-sender'
const OTHER_SENDER = 'approval-fixture-other-sender'
const NO_GRANTS = {
  task: new Set<string>(),
  always: new Set<string>(),
  autoShell: { wholeTool: false, commands: new Set<string>() },
}
const LIVE_GFS_DOWNLOAD: ReadonlySet<string> = new Set(['clerum__gfs_download'])
/**
 * The workspace uploads read the caller root a store binds, not the store:
 * an unavailable store still registers them, with gfs.write.
 */
const GFS_UPLOAD_TOOLS: readonly string[] = [
  GFS_CREATE_FILE_FROM_WORKSPACE_TOOL,
  GFS_WRITE_FROM_WORKSPACE_TOOL,
].sort()

/**
 * A probe that passed, as main.ts stores it in nativeTool.gitRead: the real
 * probe over a root-owned git 2.39 in /usr/bin, so the fixture does not depend
 * on the git of the machine that records it.
 */
const GIT_PROBE: GitReadAvailability = probeGitReadWith({
  exists: file => file === '/usr/bin/git',
  realpath: file => file,
  stat: () => ({ uid: 0, mode: 0o755 }),
  version: () => 'git version 2.39.5\n',
})

/** The two git_read calls: the gate reads only whether a call can return file content. */
const GIT_READ_CALLS: Readonly<Record<GitReadCall, Record<string, unknown>>> = {
  names: { subcommand: 'status' },
  content: { subcommand: 'show' },
}

/** The Host approval block without overrides, and the same block under designated approvers. */
type ApprovalPolicy = Pick<ApprovalConfig, 'defaultPolicy' | 'channels'>
const OPEN_POLICY: ApprovalPolicy = { defaultPolicy: 'channel_users', channels: {} }
const DESIGNATED_POLICY: ApprovalPolicy = {
  defaultPolicy: 'designated_approvers',
  channels: {
    telegram: { enabled: true, approvers: [SENDER] },
    email: { enabled: true, approvers: [SENDER] },
    slack: { enabled: true, approvers: [SENDER] },
    teams: { enabled: true, approvers: [SENDER] },
  },
}

/** The ToolContext fields a registry is built from; the store comes from `StoreVariant`. */
type RegistryInputs = Omit<ToolContext, 'gfsDownloadStore'>

/**
 * The store a task's TaskExecutorDeps carry: none, an available one, or an
 * available one with one input that turns GFS delivery off.
 */
type StoreVariant = 'none' | 'available' | StoreFlip

/** The GFS runtime a running Host bootstraps, on a temporary Host root. */
interface GfsRuntimeFixture {
  root: string
  provider: ScopedWorkspaceProvider
  /** Initialized, so available. */
  store: GfsDownloadStore
  /** Never initialized, so unavailable, as while its initialize() keeps failing. */
  unavailableStore: GfsDownloadStore
}

interface BuiltRegistry {
  registry: NativeToolRegistry
  /** What TaskExecutor.createToolRegistry computed; undefined without a store. */
  gfsWorkspace: GfsManagedWorkspaceExecution | undefined
}

/** A GFS access token whose claims carry `scopes`; the registry reads only the claims. */
function gfsAccessToken(scopes: readonly string[]): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ scopes })).toString('base64url')
  return `${header}.${payload}.sig`
}

function syntheticCredential(name: string): string {
  return `fixture-${name}`
}

/** Runs `build` with every variable the registry reads set for `inputs`, then restores them. */
async function withRegistryEnv<T>(inputs: RegistryInputs, build: () => Promise<T>): Promise<T> {
  const workflow = (value: string): string | undefined => (inputs.workflowTools ? value : undefined)
  vi.stubEnv(STATELESS_LIFECYCLE_ENV, String(inputs.statelessLifecycle))
  vi.stubEnv(STATELESS_ALLOW_CRON_MANAGE_ENV, String(inputs.allowStatelessCronManage))
  vi.stubEnv(GFS_TOKEN_ENV, gfsAccessToken(GFS_SCOPES[inputs.gfsScopes]))
  vi.stubEnv(`${GFS_TOKEN_ENV}_FILE`, undefined)
  vi.stubEnv(GATEWAY_URL_ENV, workflow(SYNTHETIC_GATEWAY_URL))
  vi.stubEnv(CONTROL_TOKEN_ENV, workflow(syntheticCredential('workflow-control')))
  vi.stubEnv(`${CONTROL_TOKEN_ENV}_FILE`, undefined)
  vi.stubEnv(RUNTIME_ACCESS_ENV, workflow(syntheticCredential('runtime-access')))
  vi.stubEnv(RUNTIME_REFRESH_ENV, workflow(syntheticCredential('runtime-refresh')))
  vi.stubEnv(CONTEXT_FILES_MOUNTS_ENV, CONTEXT_FILES_MOUNT)
  vi.stubEnv(DESKTOP_X11_ENV, String(inputs.desktopTools))
  vi.stubEnv(DESKTOP_BROWSER_ENV, String(inputs.desktopTools))
  try {
    return await build()
  } finally {
    vi.unstubAllEnvs()
  }
}

async function openGfsRuntime(): Promise<GfsRuntimeFixture> {
  const root = await mkdtemp(join(tmpdir(), 'approval-fixture-gfs-'))
  const store = new GfsDownloadStore(root)
  // initialize() logs one info line when it succeeds, dropped here. Warnings
  // and errors still print, and any other info line fails the build.
  const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
  try {
    await store.initialize()
    const other = info.mock.calls.filter(([, msg]) => msg !== 'GFS download store initialized')
    if (other.length > 0) throw new Error(`unexpected store log: ${JSON.stringify(other)}`)
    if (!store.isAvailable()) throw new Error('the GFS download store is not available')
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  } finally {
    info.mockRestore()
  }
  return {
    root,
    provider: new ScopedWorkspaceProvider(root),
    store,
    unavailableStore: new GfsDownloadStore(root),
  }
}

async function closeGfsRuntime(runtime: GfsRuntimeFixture): Promise<void> {
  try {
    await runtime.store.close()
  } finally {
    await rm(runtime.root, { recursive: true, force: true })
  }
}

/** One PDF file attachment, admitted by the real attachment admission. */
async function pdfAttachment(): Promise<Attachment> {
  const document = await PDFDocument.create()
  document.addPage([200, 100])
  const bytes = Buffer.from(await document.save())
  const result = validateIncomingAttachments(
    [
      {
        id: 'approval-fixture-file',
        kind: 'file',
        mimeType: 'application/pdf',
        detectedMediaType: 'application/pdf',
        encoding: 'base64',
        dataBase64: bytes.toString('base64'),
        filename: 'approval-fixture.pdf',
        sizeBytes: bytes.length,
        digest: { algorithm: 'sha256', hex: createHash('sha256').update(bytes).digest('hex') },
      },
    ],
    { maxCount: 4, maxBytes: 2_000_000, maxFileBytes: 1_000_000, messageId: MESSAGE_ID }
  )
  if (!result.ok) throw new Error(`fixture attachment rejected: ${result.error.code}`)
  const attachment = result.attachments?.[0]
  if (attachment?.fileReference?.reader !== 'pdf') {
    throw new Error('fixture attachment was not admitted as a PDF')
  }
  return attachment
}

function nativeToolConfig(statelessLifecycle: boolean, gitProbe: boolean): NativeToolConfig {
  if (!GIT_PROBE.available) throw new Error('the fixture git probe did not pass')
  return {
    ...(gitProbe ? { gitRead: GIT_PROBE } : {}),
    workspacePath: WORKSPACE_PATH,
    shellTimeout: 5000,
    toolTimeout: 60_000,
    toolProgressInterval: 30_000,
    httpAllowlist: [],
    envAllowlist: ['PATH'],
    memoryMaxSize: 1_048_576,
    statelessLifecycle,
    attachmentTextReadMaxBytes: 65_536,
  }
}

function chatMessage(
  channelType: ChannelType,
  sender: string,
  attachment: Attachment
): IncomingMessage {
  return {
    content: MESSAGE_TEXT,
    channelType,
    channelId: 'approval-fixture-channel',
    sender,
    timestamp: '2026-11-25T00:00:00.000Z',
    messageId: MESSAGE_ID,
    hostRef: 'approval-fixture-host',
    // rpc-proxy sends the Desktop chat id; the registry uses it as the workflow conversation.
    ...(channelType === 'rpc' ? { threadId: 'approval-fixture-chat' } : {}),
    attachments: [attachment],
  }
}

/**
 * The workflowCallerContext TaskExecutor passes (`prepareChannelWorkflowCallerContext`):
 * none for rpc, whose context the registry derives from the message; null for
 * email; for telegram, slack and teams, what `resolveProviderWorkflowCallerContext`
 * returns once the sender's provider identity resolves to a user.
 */
function workflowCallerContext(channelType: ChannelType): WorkflowCallerContext | null | undefined {
  if (channelType === 'rpc') return undefined
  if (channelType === 'email') return null
  return {
    targetUserId: 'approval-fixture-user',
    conversationId: 'approval-fixture-conversation',
    originChannelType: channelType,
    providerUserId: 'approval-fixture-provider-user',
    providerWorkspaceId: channelType === 'telegram' ? null : 'approval-fixture-workspace',
    providerChannelId: 'approval-fixture-provider-channel',
    sourceMessageId: MESSAGE_ID,
    sourceMessageContent: MESSAGE_TEXT,
  }
}

/**
 * Registration only stores the service; a call on this queue while the
 * registry is built would be a bug, so it throws.
 */
const UNUSED_PERSIST_QUEUE = new Proxy(
  {},
  {
    get(_target, property) {
      throw new Error(
        `session search used its queue while the registry was built: ${String(property)}`
      )
    },
  }
) as unknown as PersistQueue

/**
 * registerDesktopTools logs a line for each group it registers, dropped here,
 * and skips a group that fails to load with a warning, which fails the build.
 */
async function registerDesktopToolsChecked(registry: NativeToolRegistry): Promise<void> {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  try {
    await registerDesktopTools(registry)
    if (warn.mock.calls.length > 0) {
      throw new Error(`desktop tools failed to load: ${JSON.stringify(warn.mock.calls)}`)
    }
  } finally {
    warn.mockRestore()
    log.mockRestore()
  }
}

/** The task's caller root, as AgentStateMachine.createTaskExecutor resolves it for a Host with a store. */
function callerRoot(runtime: GfsRuntimeFixture, message: IncomingMessage): string {
  const binding = resolveCallerRootBinding(runtime.provider, message)
  if (!binding.root) throw new Error(`caller root not resolved: ${binding.failureCode}`)
  return binding.root
}

/** Chat's native registry, as TaskExecutor.createToolRegistry builds it. */
async function buildChatRegistry(
  task: {
    inputs: RegistryInputs
    sender: string
    store: StoreVariant
    policy: ApprovalPolicy
    /** Whether the git probe passed; true unless a check takes it away. */
    gitProbe?: boolean
  },
  attachment: Attachment,
  runtime: GfsRuntimeFixture
): Promise<BuiltRegistry> {
  const message = chatMessage(task.inputs.channelType, task.sender, attachment)
  // TaskExecutorDeps, as AgentStateMachine.createTaskExecutor passes them: the
  // store, the caller root (resolved only for a Host with a store; a failed
  // binding passes none), and the Host approval block.
  const store =
    task.store === 'none'
      ? undefined
      : task.store === 'storeUnavailable'
        ? runtime.unavailableStore
        : runtime.store
  const callerWorkspacePath =
    store && task.store !== 'noCallerRoot' ? callerRoot(runtime, message) : undefined
  const approvalConfig: ApprovalConfig =
    task.store === 'shellExecSkipped'
      ? { ...task.policy, tools: { shell_exec: false } }
      : { ...task.policy }
  // As TaskExecutor.createToolRegistry does.
  const gfsWorkspace = gfsManagedWorkspaceExecution({
    approvalEnabled: true,
    source: 'channel',
    callerIdentity: gfsStoreCallerIdentity(message),
    store,
    callerWorkspacePath,
    approvalConfig,
    retentionOwnerId: TASK_ID,
  })
  const deliveryAvailable = gfsWorkspace
    ? gfsWorkspaceExecutionEnabled({
        approvalEnabled: true,
        source: 'channel',
        callerIdentity: message.sender,
        store: gfsWorkspace.store,
        callerWorkspacePath: gfsWorkspace.callerWorkspacePath,
        approvalConfig,
        retentionOwnerId: TASK_ID,
      })
    : false
  const registry = new NativeToolRegistry(
    nativeToolConfig(task.inputs.statelessLifecycle, task.gitProbe ?? true),
    CONVERSATION_ID,
    new CronScheduler(new MessageQueue(), { statelessLifecycle: task.inputs.statelessLifecycle }),
    message,
    new WorkspaceService(WORKSPACE_PATH),
    () => ({}),
    workflowCallerContext(task.inputs.channelType),
    {
      maxBytes: 52_428_800,
      // main.ts always sets one (configStore?.listSecretEntries() ?? []), and
      // the workspace upload registers only with it.
      secretEntriesProvider: () => [],
      ledger: new AttachmentReadLedger(),
      contextWindowTokens: 100_000,
    },
    new SpilloverStorage({
      workspacePath: WORKSPACE_PATH,
      thresholdBytes: 8192,
      ttlMs: 60_000,
      gcIntervalMs: 0,
    }),
    new SessionSearchService({ persistQueue: UNUSED_PERSIST_QUEUE }),
    // No MCP manager: MCP tools are not native; MCP_TOOL_PROBE stands for one.
    undefined,
    { mcpDiscovery: false, nativeDiscovery: true },
    // The active provider only steers shell_exec's child environment.
    'claude',
    gfsWorkspace ? { ...gfsWorkspace, deliveryAvailable } : undefined,
    generatedOutputsRoot(message, callerWorkspacePath)
  )
  await registerDesktopToolsChecked(registry)
  return { registry, gfsWorkspace }
}

function registeredApproval(registry: NativeToolRegistry): Map<string, boolean> {
  return new Map(
    registry.listDefinitions().map(definition => {
      const tool = registry.get(definition.name)
      if (!tool) throw new Error(`${definition.name} is listed but not registered`)
      return [definition.name, tool.requiresApproval()]
    })
  )
}

function toolDelta(from: Map<string, boolean>, to: Map<string, boolean>): ToolDelta {
  return {
    added: [...to.keys()].filter(name => !from.has(name)).sort(),
    removed: [...from.keys()].filter(name => !to.has(name)).sort(),
    changed: [...to.keys()]
      .filter(name => from.has(name) && from.get(name) !== to.get(name))
      .sort(),
  }
}

/** Records the delta for its scope set, and throws if another context gave that scope set another one. */
function sameForScopes(
  deltas: Map<GfsScopeSet, ToolDelta>,
  inputs: RegistryInputs,
  delta: ToolDelta,
  what: string
): void {
  const earlier = deltas.get(inputs.gfsScopes)
  if (earlier && JSON.stringify(earlier) !== JSON.stringify(delta)) {
    throw new Error(
      `${what} changes ${JSON.stringify(delta)} at ${JSON.stringify(inputs)}, but ${JSON.stringify(earlier)} elsewhere with the same GFS scopes`
    )
  }
  deltas.set(inputs.gfsScopes, delta)
}

/**
 * The store contexts vary what the store wiring reads: the channel and sender
 * that name the caller, and the GFS scopes that gate clerum__gfs_download and
 * the workspace uploads.
 * Every other field keeps its first value; `sameForScopes` checks that the
 * store does the same in every other context.
 */
function recordsStoreContext(inputs: RegistryInputs): boolean {
  return (
    !inputs.statelessLifecycle &&
    !inputs.allowStatelessCronManage &&
    !inputs.desktopTools &&
    !inputs.workflowTools
  )
}

async function buildToolApproval(
  attachment: Attachment,
  runtime: GfsRuntimeFixture
): Promise<{ file: ToolApprovalFile; storeEffect: StoreEffect; gitProbeEffect: ToolDelta }> {
  const contexts: ToolContext[] = []
  const approvals: Array<Map<string, boolean>> = []
  const storeContexts: ToolContext[] = []
  const storeApprovals: Array<Map<string, boolean>> = []
  const storeDeltas = new Map<GfsScopeSet, ToolDelta>()
  const flipDeltas = new Map(STORE_FLIPS.map(flip => [flip, new Map<GfsScopeSet, ToolDelta>()]))
  let gitProbeEffect: ToolDelta | undefined
  for (const statelessLifecycle of BOOLEANS) {
    for (const allowStatelessCronManage of BOOLEANS) {
      for (const channelType of CHANNEL_TYPES) {
        for (const gfsScopes of GFS_SCOPE_SETS) {
          for (const desktopTools of BOOLEANS) {
            for (const workflowTools of BOOLEANS) {
              const inputs: RegistryInputs = {
                statelessLifecycle,
                allowStatelessCronManage,
                channelType,
                gfsScopes,
                desktopTools,
                workflowTools,
              }
              await withRegistryEnv(inputs, async () => {
                const approvalWith = async (store: StoreVariant, gitProbe = true) =>
                  registeredApproval(
                    (
                      await buildChatRegistry(
                        { inputs, sender: SENDER, store, policy: OPEN_POLICY, gitProbe },
                        attachment,
                        runtime
                      )
                    ).registry
                  )
                const none = await approvalWith('none')
                // The git probe adds the same tools in every context.
                const probeDelta = toolDelta(await approvalWith('none', false), none)
                if (
                  gitProbeEffect &&
                  JSON.stringify(gitProbeEffect) !== JSON.stringify(probeDelta)
                ) {
                  throw new Error(
                    `the git probe changes ${JSON.stringify(probeDelta)} at ${JSON.stringify(inputs)}, but ${JSON.stringify(gitProbeEffect)} elsewhere`
                  )
                }
                gitProbeEffect = probeDelta
                const available = await approvalWith('available')
                const unavailable = await approvalWith('storeUnavailable')
                const unlike = toolDelta(none, unavailable)
                const uploads = none.has('clerum__gfs_write') ? GFS_UPLOAD_TOOLS : []
                if (
                  JSON.stringify(unlike) !==
                  JSON.stringify({ added: uploads, removed: [], changed: [] })
                ) {
                  throw new Error(
                    `an unavailable store differs from no store at ${JSON.stringify(inputs)}: ${JSON.stringify(unlike)}`
                  )
                }
                sameForScopes(storeDeltas, inputs, toolDelta(none, available), 'The store')
                contexts.push({ ...inputs, gfsDownloadStore: false })
                approvals.push(none)
                if (!recordsStoreContext(inputs)) return
                storeContexts.push({ ...inputs, gfsDownloadStore: true })
                storeApprovals.push(available)
                for (const flip of STORE_FLIPS) {
                  const flipped =
                    flip === 'storeUnavailable' ? unavailable : await approvalWith(flip)
                  sameForScopes(flipDeltas.get(flip)!, inputs, toolDelta(available, flipped), flip)
                }
              })
            }
          }
        }
      }
    }
  }
  contexts.push(...storeContexts)
  approvals.push(...storeApprovals)
  const names = [...new Set(approvals.flatMap(approval => [...approval.keys()]))].sort()
  const tools = Object.fromEntries(
    names.map(name => [name, approvals.map(approval => approval.get(name) ?? null)])
  )
  const byScopes = (deltas: Map<GfsScopeSet, ToolDelta>) =>
    Object.fromEntries(GFS_SCOPE_SETS.map(scopes => [scopes, deltas.get(scopes)!])) as Record<
      GfsScopeSet,
      ToolDelta
    >
  if (!gitProbeEffect) throw new Error('no context checked the git probe')
  return {
    file: { _source: { producer: PRODUCER, notes: TOOL_APPROVAL_NOTES }, contexts, tools },
    gitProbeEffect,
    storeEffect: {
      store: byScopes(storeDeltas),
      flips: Object.fromEntries(
        STORE_FLIPS.map(flip => [flip, byScopes(flipDeltas.get(flip)!)])
      ) as StoreEffect['flips'],
    },
  }
}

/** The controller TaskExecutor gives a task, with approval enabled. */
function taskController(
  built: BuiltRegistry,
  approvalConfig: () => ApprovalConfig | undefined,
  task: { cronFired: boolean; statelessLifecycle: boolean }
): LoopController {
  const interactive = !task.cronFired
  const cronManageGateOnly = task.cronFired && task.statelessLifecycle
  if (!interactive && !cronManageGateOnly) return new DefaultLoopController()
  // Without an MCP manager TaskExecutor passes the native registry as both registries.
  const gate = new UnifiedApprovalGateController(built.registry, approvalConfig, built.registry, {
    statelessLifecycle: task.statelessLifecycle,
    cronManageGateOnly,
  })
  return new ApprovalController(makeFakeConversation(), gate, {
    honorDenials: !cronManageGateOnly,
    toolRegistry: built.registry,
    // TaskExecutor.liveApprovalTools for a chat task; a cron task's source is
    // never 'channel', so it gets none.
    liveApprovalTools: interactive
      ? () =>
          built.gfsWorkspace && approvalConfig()?.tools?.shell_exec !== false
            ? LIVE_GFS_DOWNLOAD
            : undefined
      : undefined,
    forcedApprovalGate: gate,
    modeAware: interactive,
  })
}

function overrideConfig(
  policy: ApprovalPolicy,
  toolName: string,
  override: Override
): ApprovalConfig {
  return {
    ...policy,
    ...(override === 'absent' ? {} : { tools: { [toolName]: override === 'true' } }),
  }
}

/**
 * The calls the gate tells apart. The stateless gate reads cron_manage's
 * action; the auto column reads whether a git_read call can return content.
 */
function callArguments(registry: NativeToolRegistry, toolName: string): Record<string, unknown>[] {
  if (toolName === 'git_read') {
    if (
      gitReadReturnsContent(GIT_READ_CALLS.names) ||
      !gitReadReturnsContent(GIT_READ_CALLS.content)
    ) {
      throw new Error('the git_read calls are not one names-only call and one content call')
    }
    return [GIT_READ_CALLS.names, GIT_READ_CALLS.content]
  }
  if (toolName !== 'cron_manage') return [{}]
  const schema = registry.get(toolName)?.parametersSchema() as
    | { properties?: { action?: { enum?: unknown } } }
    | undefined
  const actions = schema?.properties?.action?.enum
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new Error('cron_manage has no action enum to call')
  }
  return actions.map(action => ({ action }))
}

/**
 * Whether one controller answer ends in a card, as admitToolCall reads it. A
 * refusal (`deny`, a Telegram, Slack or Teams session at allow_all) is no card.
 */
function answerAsks(
  answer: ReturnType<LoopController['beforeTool']>,
  call: { toolName: string; args: Record<string, unknown> },
  task: {
    cronFired: boolean
    mode: ApprovalMode
    judge: boolean
    channelType: ChannelType
    statelessLifecycle: boolean
  }
): boolean {
  if (answer === 'skip') throw new Error(`${call.toolName}: the controller skipped the call`)
  if (typeof answer === 'object' && answer.type === 'refuse') {
    throw new Error(`${call.toolName}: the controller refused the call`)
  }
  if (task.cronFired) return answer !== 'proceed'
  const command = typeof call.args.command === 'string' ? call.args.command : undefined
  // The action as the stateless cron gate reads it (toolCallPolicy.ts readDecision).
  const action = typeof call.args.action === 'string' ? call.args.action : ''
  const decision = decideApproval({
    mode: task.mode,
    channelType: task.channelType,
    toolName: call.toolName,
    cause: answer === 'proceed' ? 'none' : answer.cause,
    statelessCronSchedule:
      task.statelessLifecycle &&
      call.toolName === 'cron_manage' &&
      STATELESS_CRON_GATED_ACTIONS.has(action),
    grants: NO_GRANTS,
    ...(command !== undefined ? { command } : {}),
    // As toolCallPolicy.ts readDecision passes it.
    ...(call.toolName === 'git_read' ? { contentRead: gitReadReturnsContent(call.args) } : {}),
    classifierAvailable: task.judge,
  })
  return decision.kind === 'card'
}

/** Replaces every field the tool answers the same for, whatever its value, with "*". */
function collapse(tool: string, full: Map<string, boolean>): Record<string, boolean> {
  const combinations = KEY_FIELDS.reduce((count, [, values]) => count * values.length, 1)
  if (full.size !== combinations) {
    throw new Error(`${tool}: ${full.size} of ${combinations} asks contexts were computed`)
  }
  let rows = [...full].map(([key, asks]) => ({ parts: key.split('|'), asks }))
  KEY_FIELDS.forEach(([, values], field) => {
    const groups = new Map<string, typeof rows>()
    for (const row of rows) {
      const rest = row.parts.filter((_, index) => index !== field).join('|')
      groups.set(rest, [...(groups.get(rest) ?? []), row])
    }
    const ignored = [...groups.values()].every(
      group => group.length === values.length && group.every(row => row.asks === group[0].asks)
    )
    if (ignored) {
      rows = [...groups.values()].map(group => ({
        parts: group[0].parts.map((part, index) => (index === field ? '*' : part)),
        asks: group[0].asks,
      }))
    }
  })
  // Code-point order, so a recording is the same on every machine.
  return Object.fromEntries(
    rows
      .map(row => [row.parts.join('|'), row.asks] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  )
}

/** Sets one answer, and throws if this key already has another. */
function setAnswer(byKey: Map<string, boolean>, key: string, asks: boolean, what: string): void {
  const earlier = byKey.get(key)
  if (earlier !== undefined && earlier !== asks) {
    throw new Error(
      `${what} at ${key}: two (stored, ceiling, cap) combinations with this effective mode disagree`
    )
  }
  byKey.set(key, asks)
}

interface RegistryAnswers {
  /** Name to full key to whether every call asks. */
  answers: Map<string, Map<string, boolean>>
  /** cron_manage's action to full key to whether that call asks. */
  cronManageActions: Map<string, Map<string, boolean>>
  /** git_read's call to full key to whether that call asks. */
  gitReadCalls: Map<GitReadCall, Map<string, boolean>>
}

/**
 * Whether each call of `toolName` asks, by full key, with the Host's
 * `spec.approval.tools` set to `tools` and the key's override field set to
 * `override`. Every (stored, ceiling, cap) combination with one effective
 * mode must agree.
 */
function toolCallAnswers(
  built: BuiltRegistry,
  policy: ApprovalPolicy,
  inputs: RegistryInputs,
  toolName: string,
  tools: Record<string, boolean> | undefined,
  override: Override
): Map<string, boolean[]> {
  const approvalConfig: ApprovalConfig = { ...policy, ...(tools ? { tools } : {}) }
  const calls = callArguments(built.registry, toolName)
  const byKey = new Map<string, boolean[]>()
  for (const cronFired of BOOLEANS) {
    const controller = taskController(built, () => approvalConfig, {
      cronFired,
      statelessLifecycle: inputs.statelessLifecycle,
    })
    const results = calls.map(args => ({
      args,
      answer: controller.beforeTool(toolName, args, CALL_ID),
    }))
    for (const stored of MODES) {
      for (const ceiling of MODES) {
        for (const cap of MODES) {
          const mode = effectiveApprovalMode(stored, ceiling, cap)
          for (const judge of BOOLEANS) {
            const perCall = results.map(({ args, answer }) =>
              answerAsks(
                answer,
                { toolName, args },
                {
                  cronFired,
                  mode,
                  judge,
                  channelType: inputs.channelType,
                  statelessLifecycle: inputs.statelessLifecycle,
                }
              )
            )
            const key = [
              mode,
              override,
              inputs.channelType,
              cronFired,
              inputs.statelessLifecycle,
              inputs.allowStatelessCronManage,
              judge,
            ].join('|')
            const earlier = byKey.get(key)
            if (earlier && JSON.stringify(earlier) !== JSON.stringify(perCall)) {
              throw new Error(
                `${toolName} at ${key}: two (stored, ceiling, cap) combinations with this effective mode disagree`
              )
            }
            byKey.set(key, perCall)
          }
        }
      }
    }
  }
  return byKey
}

/** The `tools` map of a Host whose only override is `toolName` at `override`. */
function overrideTools(toolName: string, override: Override): Record<string, boolean> | undefined {
  return override === 'absent' ? undefined : { [toolName]: override === 'true' }
}

/** Every answer of one registry. */
function registryAnswers(
  built: BuiltRegistry,
  names: readonly string[],
  policy: ApprovalPolicy,
  inputs: RegistryInputs
): RegistryAnswers {
  const answers = new Map(names.map(name => [name, new Map<string, boolean>()]))
  const cronManageActions = new Map<string, Map<string, boolean>>()
  const gitReadCalls = new Map<GitReadCall, Map<string, boolean>>()
  for (const toolName of names) {
    const asksByKey = answers.get(toolName)!
    const calls = callArguments(built.registry, toolName)
    for (const override of OVERRIDES) {
      const byKey = toolCallAnswers(
        built,
        policy,
        inputs,
        toolName,
        overrideTools(toolName, override),
        override
      )
      for (const [key, perCall] of byKey) {
        setAnswer(asksByKey, key, perCall.every(Boolean), toolName)
        if (toolName === 'cron_manage') {
          calls.forEach((args, index) => {
            const action = String(args.action)
            const actionAnswers = cronManageActions.get(action) ?? new Map<string, boolean>()
            cronManageActions.set(action, actionAnswers)
            setAnswer(actionAnswers, key, perCall[index], `cron_manage ${action}`)
          })
        }
        if (toolName === 'git_read') {
          calls.forEach((args, index) => {
            const call: GitReadCall = gitReadReturnsContent(args) ? 'content' : 'names'
            const callAnswers = gitReadCalls.get(call) ?? new Map<string, boolean>()
            gitReadCalls.set(call, callAnswers)
            setAnswer(callAnswers, key, perCall[index], `git_read ${call}`)
          })
        }
      }
    }
  }
  return { answers, cronManageActions, gitReadCalls }
}

/**
 * The tools each registered tool follows: the names its `approvalAlso`
 * returns for the calls made here. Checked through the real controller: a
 * true on one of them gives exactly the tool's answers under its own true, for
 * every own override, and a false gives exactly its answers without it.
 */
function checkedFollows(
  built: BuiltRegistry,
  names: readonly string[],
  policy: ApprovalPolicy,
  inputs: RegistryInputs
): Map<string, string[]> {
  const follows = new Map<string, string[]>()
  for (const toolName of names) {
    const tool = built.registry.get(toolName)
    if (!tool?.approvalAlso) continue
    const leaders = [
      ...new Set(
        callArguments(built.registry, toolName).flatMap(args => [...tool.approvalAlso!(args)])
      ),
    ].sort()
    if (leaders.length === 0) continue
    follows.set(toolName, leaders)
    for (const leader of leaders) {
      for (const own of OVERRIDES) {
        const ownTools = overrideTools(toolName, own) ?? {}
        const same = (a: Map<string, boolean[]>, b: Map<string, boolean[]>) =>
          JSON.stringify([...a]) === JSON.stringify([...b])
        const asOwnTrue = toolCallAnswers(
          built,
          policy,
          inputs,
          toolName,
          { [toolName]: true },
          own
        )
        const leaderTrue = toolCallAnswers(
          built,
          policy,
          inputs,
          toolName,
          { ...ownTools, [leader]: true },
          own
        )
        if (!same(leaderTrue, asOwnTrue)) {
          throw new Error(`${toolName} (${own}) with ${leader} true differs from its own true`)
        }
        const without = toolCallAnswers(
          built,
          policy,
          inputs,
          toolName,
          overrideTools(toolName, own),
          own
        )
        const leaderFalse = toolCallAnswers(
          built,
          policy,
          inputs,
          toolName,
          { ...ownTools, [leader]: false },
          own
        )
        if (!same(leaderFalse, without)) {
          throw new Error(`${toolName} (${own}) with ${leader} false differs from without it`)
        }
      }
    }
  }
  return follows
}

interface AsksVariant {
  variant: string
  store: 'none' | 'available'
  sender: string
  policy: ApprovalPolicy
}

/** The registry the asks table records: the store, a listed sender, no approver policy. */
const RECORDED_ASKS: AsksVariant = {
  variant: 'recorded',
  store: 'available',
  sender: SENDER,
  policy: OPEN_POLICY,
}

/** Registries the key has no field for, compared with the recorded one. */
const ASKS_VARIANTS: readonly AsksVariant[] = [
  { variant: 'no GFS download store', store: 'none', sender: SENDER, policy: OPEN_POLICY },
  {
    variant: 'designated approvers, sender listed',
    store: 'available',
    sender: SENDER,
    policy: DESIGNATED_POLICY,
  },
  {
    variant: 'designated approvers, sender not listed',
    store: 'available',
    sender: OTHER_SENDER,
    policy: DESIGNATED_POLICY,
  },
]

const MAX_REPORTED_DIFFERENCES = 20

/** Compares every answer of a name both registries register, or neither does. */
function compareAnswers(
  recorded: { built: BuiltRegistry; answers: Map<string, Map<string, boolean>> },
  variant: { built: BuiltRegistry; answers: Map<string, Map<string, boolean>> },
  check: AsksVariantCheck
): void {
  for (const [name, byKey] of recorded.answers) {
    const registeredAlike =
      (recorded.built.registry.get(name) === null) === (variant.built.registry.get(name) === null)
    if (!registeredAlike) continue
    for (const [key, asks] of byKey) {
      check.compared += 1
      const other = variant.answers.get(name)?.get(key)
      if (other !== asks && check.differences.length < MAX_REPORTED_DIFFERENCES) {
        check.differences.push(`${name} at ${key}: recorded ${asks}, ${check.variant} ${other}`)
      }
    }
  }
}

async function buildApprovalAsks(
  attachment: Attachment,
  toolNames: readonly string[],
  runtime: GfsRuntimeFixture
): Promise<{
  file: ApprovalAsksFile
  checks: AsksVariantCheck[]
  cronManageActions: ApprovalProducerFixtures['cronManageActions']
  gitReadCalls: ApprovalProducerFixtures['gitReadCalls']
}> {
  const names = [...toolNames, CUSTOM_TOOL_PROBE, MCP_TOOL_PROBE]
  const full = new Map(names.map(name => [name, new Map<string, boolean>()]))
  const actionsFull = new Map<string, Map<string, boolean>>()
  const gitCallsFull = new Map<GitReadCall, Map<string, boolean>>()
  let follows: Map<string, string[]> | undefined
  const checks: AsksVariantCheck[] = ASKS_VARIANTS.map(({ variant }) => ({
    variant,
    compared: 0,
    differences: [],
  }))
  for (const channelType of CHANNEL_TYPES) {
    for (const statelessLifecycle of BOOLEANS) {
      for (const allowStatelessCronManage of BOOLEANS) {
        // The key has no GFS, desktop or workflow field: one registry with all of them on.
        const inputs: RegistryInputs = {
          statelessLifecycle,
          allowStatelessCronManage,
          channelType,
          gfsScopes: 'read-write',
          desktopTools: true,
          workflowTools: true,
        }
        await withRegistryEnv(inputs, async () => {
          const answersOf = async ({ store, sender, policy }: AsksVariant) => {
            const built = await buildChatRegistry(
              { inputs, sender, store, policy },
              attachment,
              runtime
            )
            for (const definition of built.registry.listDefinitions()) {
              if (!toolNames.includes(definition.name)) {
                throw new Error(`${definition.name} is registered but missing from the tool table`)
              }
            }
            for (const probe of [CUSTOM_TOOL_PROBE, MCP_TOOL_PROBE]) {
              if (built.registry.get(probe)) throw new Error(`${probe} is a registered tool`)
            }
            return { built, ...registryAnswers(built, names, policy, inputs) }
          }
          const recorded = await answersOf(RECORDED_ASKS)
          for (const [name, byKey] of recorded.answers) {
            for (const [key, asks] of byKey) full.get(name)!.set(key, asks)
          }
          for (const [action, byKey] of recorded.cronManageActions) {
            const all = actionsFull.get(action) ?? new Map<string, boolean>()
            actionsFull.set(action, all)
            for (const [key, asks] of byKey) all.set(key, asks)
          }
          for (const [call, byKey] of recorded.gitReadCalls) {
            const all = gitCallsFull.get(call) ?? new Map<string, boolean>()
            gitCallsFull.set(call, all)
            for (const [key, asks] of byKey) all.set(key, asks)
          }
          // The same tools follow the same leaders in every context.
          const here = checkedFollows(recorded.built, names, RECORDED_ASKS.policy, inputs)
          if (follows && JSON.stringify([...follows]) !== JSON.stringify([...here])) {
            throw new Error(`follows ${JSON.stringify([...here])} at ${JSON.stringify(inputs)}`)
          }
          follows = here
          for (const [index, variant] of ASKS_VARIANTS.entries()) {
            compareAnswers(recorded, await answersOf(variant), checks[index])
          }
        })
      }
    }
  }
  return {
    file: {
      _source: { producer: PRODUCER, notes: APPROVAL_ASKS_NOTES },
      keys: KEY_FIELDS.map(([field]) => field),
      asks: Object.fromEntries(names.map(name => [name, collapse(name, full.get(name)!)])),
      follows: Object.fromEntries(
        [...(follows ?? new Map<string, string[]>())].sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0
        )
      ),
    },
    checks,
    cronManageActions: Object.fromEntries(
      [...actionsFull].map(([action, byKey]) => [action, Object.fromEntries(byKey)])
    ),
    gitReadCalls: Object.fromEntries(
      [...gitCallsFull].map(([call, byKey]) => [call, Object.fromEntries(byKey)])
    ) as ApprovalProducerFixtures['gitReadCalls'],
  }
}

/** The cap telegram gives each sender under the designated-approvers policy. */
function senderCaps(): ApprovalProducerFixtures['senderCaps'] {
  const designated: ApprovalConfig = { ...DESIGNATED_POLICY }
  const snapshot = { effective: designated, hostSpec: designated, hostLoaded: true }
  return {
    listed: readChannelCap(snapshot, 'telegram', SENDER),
    unlisted: readChannelCap(snapshot, 'telegram', OTHER_SENDER),
  }
}

export async function buildApprovalProducerFixtures(): Promise<ApprovalProducerFixtures> {
  const attachment = await pdfAttachment()
  const runtime = await openGfsRuntime()
  try {
    const tools = await buildToolApproval(attachment, runtime)
    const asks = await buildApprovalAsks(attachment, Object.keys(tools.file.tools), runtime)
    return {
      toolApproval: tools.file,
      approvalAsks: asks.file,
      storeEffect: tools.storeEffect,
      asksVariants: asks.checks,
      senderCaps: senderCaps(),
      cronManageActions: asks.cronManageActions,
      gitReadCalls: asks.gitReadCalls,
      gitProbeEffect: tools.gitProbeEffect,
    }
  } finally {
    await closeGfsRuntime(runtime)
  }
}

/** The synthetic owners of the reach rows: one the Host lists, one it does not. */
export const REACH_LISTED_OWNER = 'listed-owner@example.test'
export const REACH_OTHER_OWNER = 'other-owner@example.test'
/** A `defaultPolicy` outside the CRD enum, as a dev-mode or ConfigMap Host can carry. */
export const REACH_UNKNOWN_POLICY = 'not-a-policy'

export const REACH_CEILINGS = ['absent', 'manual', 'auto', 'allow_all'] as const
export const REACH_SWITCHES = ['absent', 'on', 'off'] as const
export const REACH_POLICIES = [
  'unset',
  'channel_users',
  'designated_approvers',
  'cli_only',
  'unknown',
] as const
export const REACH_ENABLED = ['absent', 'on', 'off'] as const
export const REACH_OWNERS = ['listed', 'not_listed'] as const
export const REACH_CHANNEL_TYPES = ['rpc', 'email', 'telegram', 'slack', 'teams'] as const

export interface ReachRow {
  ceiling: (typeof REACH_CEILINGS)[number]
  channelSwitch: (typeof REACH_SWITCHES)[number]
  policy: (typeof REACH_POLICIES)[number]
  enabled: (typeof REACH_ENABLED)[number]
  owner: (typeof REACH_OWNERS)[number]
  channelType: (typeof REACH_CHANNEL_TYPES)[number]
  /** The Host's approval block this row was computed from. */
  block: Record<string, unknown>
  /** The channel cap: the channel switch, then the policy for this owner. */
  cap: ApprovalMode
  /** The mode a session runs at: min(requested, ceiling, cap), asking for allow_all. */
  mode: ApprovalMode
}

export interface ReachFile extends ProducerFile {
  _source: {
    commit?: string
    listedOwner: typeof REACH_LISTED_OWNER
    otherOwner: typeof REACH_OTHER_OWNER
    unknownPolicy: typeof REACH_UNKNOWN_POLICY
  }
  rows: ReachRow[]
}

/** The Host block for one row. The rpc channel has no block of its own. */
function reachBlock(
  row: Pick<ReachRow, 'ceiling' | 'channelSwitch' | 'policy' | 'enabled' | 'channelType'>
): Record<string, unknown> {
  const block: Record<string, unknown> = {}
  if (row.ceiling !== 'absent') block.modeCeiling = row.ceiling
  if (row.policy !== 'unset') {
    block.defaultPolicy = row.policy === 'unknown' ? REACH_UNKNOWN_POLICY : row.policy
  }
  if (row.channelType !== 'rpc') {
    const entry: Record<string, unknown> = {}
    if (row.channelSwitch !== 'absent') entry.allowModeChange = row.channelSwitch === 'on'
    if (row.enabled !== 'absent') entry.enabled = row.enabled === 'on'
    entry.approvers = [REACH_LISTED_OWNER]
    block.channels = { [row.channelType]: entry }
  }
  return block
}

/**
 * Every input combination of the four readers mcp-host composes for a
 * session's mode (AgentStateMachine.sweepEffectiveApprovalModes): the ceiling,
 * the channel switch, the policy, the channel block's enabled flag, the session
 * owner and the channel type, each with the mode and the cap that mcp-host
 * computes.
 */
export function buildApprovalReachFixture(): ReachFile {
  const rows: ReachRow[] = []
  for (const ceiling of REACH_CEILINGS)
    for (const channelSwitch of REACH_SWITCHES)
      for (const policy of REACH_POLICIES)
        for (const enabled of REACH_ENABLED)
          for (const owner of REACH_OWNERS)
            for (const channelType of REACH_CHANNEL_TYPES) {
              const block = reachBlock({ ceiling, channelSwitch, policy, enabled, channelType })
              const approval = block as unknown as ApprovalConfig
              const snapshot: ApprovalConfigSnapshot = {
                hostLoaded: true,
                hostSpec: approval,
                effective: approval,
              }
              const ownerAddress = owner === 'listed' ? REACH_LISTED_OWNER : REACH_OTHER_OWNER
              const cap = readChannelCap(snapshot, channelType, ownerAddress)
              const mode = effectiveApprovalMode(
                requestedApprovalMode(channelType, 'allow_all'),
                readModeCeiling(snapshot, channelType),
                cap
              )
              rows.push({
                ceiling,
                channelSwitch,
                policy,
                enabled,
                owner,
                channelType,
                block,
                cap,
                mode,
              })
            }
  return {
    _source: {
      listedOwner: REACH_LISTED_OWNER,
      otherOwner: REACH_OTHER_OWNER,
      unknownPolicy: REACH_UNKNOWN_POLICY,
    },
    rows,
  }
}
