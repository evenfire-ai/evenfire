/**
 * Helper sub-agents stage 1, end to end on the real state machine. Each test
 * maps to a numbered test in spec §12 (docs/superpowers/specs/
 * 2026-12-15-helper-sub-agents-design.md); RF5 is the plan's review focus 5.
 * The harness (helpers/subAgentHarness.ts) runs a real message handler, state
 * machine, executor, loop, approval gate, spawn tool and helper loops. Only the
 * model, the MCP manager, the hook HTTP call, the HTTP request transport and
 * GFSC's transport are doubled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import { register } from 'prom-client'
import { config as appConfig } from '../../config'
import type { ApprovalMode } from '../../core/approval/approvalMode'
import { PressureContextManager } from '../../core/extensions/contextManager'
import type { GuardrailsConfig } from '../../core/guardrails'
import type { FetchLike } from '../../core/guardrails/hooks/hookFetcher'
import { requestPinned } from '../../core/net/ssrf'
import { CronManageTool } from '../../core/tools/cronManage'
import { DesktopScreenshotTool } from '../../core/tools/desktop/x11Tools'
import { PersistentMemoryWriteTool } from '../../core/tools/memory'
import { SystemInfoTool } from '../../core/tools/systemInfo'
import { WorkflowTriggerTool } from '../../core/tools/workflowTriggerTool'
import type { ChatMessage, ToolCall } from '../../core/types'
import { GfsDownloadStore } from '../../internalTools/gfsDownloadStore'
import {
  type GeminiGenerateClient,
  GoogleGenerativeDriver,
} from '../../llm/drivers/googleGenerative'
import { logger } from '../../logger'
import { getDisplayName } from '../../progress/intentExtraction'
import { MessageQueue } from '../../queue'
import { SUB_AGENTS_DISABLED } from '../../subAgents/config'
import { HELPER_PROMPT_STATEMENTS } from '../../subAgents/helperPrompt'
import type { HelperModelGate } from '../../subAgents/modelGate'
import { VISUAL_INPUT_LIMITS, VisualInputBudget } from '../../visualInput/policy'
import { CALLER_OUTPUTS_DIR } from '../../workspace/callerOutputs'
import { ScopedWorkspace } from '../../workspace/scopedWorkspace'
import { CronScheduler } from '../cronScheduler'
import {
  HARNESS_SENDER,
  HARNESS_TEAM,
  HARNESS_USAGE,
  type ModelCall,
  type ScriptStep,
  type SubAgentHarness,
  createSubAgentHarness,
  spawnCall,
} from './helpers/subAgentHarness'

// statfs reports the volume sized to its free space, so the disk's occupancy
// never meets the free-space floor of the caller's output folder.
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>()
  return {
    ...actual,
    statfsSync: (target: string, options: { bigint: true }) => {
      const reading = actual.statfsSync(target, options)
      return { ...reading, blocks: reading.bavail, bfree: reading.bavail }
    },
  }
})

vi.mock('../../core/net/ssrf', async importOriginal => {
  const actual = await importOriginal<typeof import('../../core/net/ssrf')>()
  return {
    ...actual,
    resolvePinnedPublicIp: vi.fn(async () => '203.0.113.10'),
    requestPinned: vi.fn(async () => ({ statusCode: 200, body: 'http-ok' })),
  }
})

const hookFetch = vi.hoisted(() => vi.fn())

// GFS reads are the image-read path that spends the parent's image-read
// budget. Only GFSC's transport is doubled, and only in the tests that turn it
// on; the store, the download, image validation and the budget stay real.
const gfs = vi.hoisted(() => ({ enabled: false, clientFactory: vi.fn() }))
vi.mock('../../internalTools/gfsClient', async importOriginal => {
  const actual = await importOriginal<typeof import('../../internalTools/gfsClient')>()
  return {
    ...actual,
    getGfsToolScopes: (env: Parameters<typeof actual.getGfsToolScopes>[0]) =>
      gfs.enabled ? new Set(['gfs.read']) : actual.getGfsToolScopes(env),
    createGfscClient: (...args: Parameters<typeof actual.createGfscClient>) =>
      gfs.enabled ? gfs.clientFactory(...args) : actual.createGfscClient(...args),
  }
})

// statfs reports the volume sized to its free space, so the GFS store's
// free-space floor is never met.
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>()
  const { freeSpaceSizedStatfs } = await import('../../__tests__/fixtures/gfsStoreTestKit')
  return { ...actual, statfs: freeSpaceSizedStatfs(actual.statfs) }
})

// The real post_tool_use hook path runs; only the hook's HTTP call is answered
// in-process, as the guardrail adapter's own tests inject `fetchImpl`.
vi.mock('../../core/guardrails', async importOriginal => {
  const actual = await importOriginal<typeof import('../../core/guardrails')>()
  return {
    ...actual,
    buildToolLaneGuardrail: (config: GuardrailsConfig | undefined) =>
      actual.buildToolLaneGuardrail(config, {
        getAuthToken: () => '',
        fetchImpl: hookFetch as unknown as FetchLike,
      }),
  }
})

const saved = {
  tokenizerDryrun: appConfig.tokenizerDryrun,
  enableApproval: appConfig.enableApproval,
  promptCacheEnabled: appConfig.promptCacheEnabled,
  nativeToolPresentation: appConfig.nativeToolPresentation,
  toolProgressInterval: appConfig.nativeTool.toolProgressInterval,
}
let harness: SubAgentHarness | undefined

beforeEach(() => {
  vi.mocked(requestPinned).mockReset()
  vi.mocked(requestPinned).mockResolvedValue({ statusCode: 200, body: 'http-ok' })
  hookFetch.mockReset()
  appConfig.enableApproval = true
  appConfig.nativeTool.toolProgressInterval = 50
})
afterEach(async () => {
  await harness?.dispose()
  await harness?.gfsStore?.close()
  harness = undefined
  gfs.enabled = false
  gfs.clientFactory.mockReset()
  Object.assign(appConfig, {
    tokenizerDryrun: saved.tokenizerDryrun,
    enableApproval: saved.enableApproval,
    promptCacheEnabled: saved.promptCacheEnabled,
    nativeToolPresentation: saved.nativeToolPresentation,
  })
  appConfig.nativeTool.toolProgressInterval = saved.toolProgressInterval
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const ALLOW_ALL_RULES: NonNullable<GuardrailsConfig['rules']> = [
  { id: 'allow-native', action: 'allow', match: { tool: { provenance: 'native', name: '*' } } },
  { id: 'allow-mcp', action: 'allow', match: { tool: { provenance: 'mcp', name: '*' } } },
]

const { realPngOfSize } = createRequire(__filename)(
  '../../../../packages/llm-provider-attempt-contract/testImageFixtures.cjs'
) as { realPngOfSize: (size: number, width: number, height: number, seed: number) => Buffer }
const images: Record<string, Buffer> = {
  '1234567890abcdef1234567890abcd01': realPngOfSize(12 * 1024, 2, 2, 7),
  '1234567890abcdef1234567890abcd02': realPngOfSize(12 * 1024, 2, 2, 9),
}
const [ridOne, ridTwo] = Object.keys(images)

async function enableGfs(): Promise<void> {
  gfs.enabled = true
  const gfsFetch = vi.fn(async (url: string) => {
    const rid = Object.keys(images).find(candidate => url.includes(candidate))!
    const bytes = images[rid]
    if (url.includes('/content?')) {
      return new Response(new Uint8Array(bytes), {
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.byteLength),
          'x-gfs-uri': `gfs://main/${rid}`,
          'x-gfs-version': '7',
        },
      })
    }
    return new Response(
      JSON.stringify({
        ok: true,
        data: {
          resourceId: rid,
          rid,
          drive: 'main',
          gfsUri: `gfs://main/${rid}`,
          version: 7,
          kind: 'file',
          name: `${rid}.png`,
          bytes: bytes.byteLength,
        },
      }),
      { headers: { 'content-type': 'application/json' } }
    )
  })
  const { createGfscClient } = await vi.importActual<
    typeof import('../../internalTools/gfsClient')
  >('../../internalTools/gfsClient')
  gfs.clientFactory.mockReturnValue(
    createGfscClient(
      { get: () => undefined, readFile: async () => 'unit-only-identity', fetch: gfsFetch },
      { maxRetryWaitMs: 30_000, random: () => 0 }
    )
  )
}
const read = (id: string, rid: string): ToolCall[] => [
  {
    id,
    name: 'clerum__gfs_read',
    arguments: { drive: 'main', resourceId: rid, expectedVersion: 7 },
  },
]
/**
 * The GFS store admits one active download per caller, so the second helper
 * reads only once the first read has completed (its `tool:completed` event,
 * after the download has released the caller's slot). Call `watch` once the
 * harness exists.
 */
function readsInOrder() {
  let firstDone!: () => void
  const first = new Promise<void>(resolve => {
    firstDone = resolve
  })
  return {
    watch(h: SubAgentHarness): void {
      h.agent.getCoreEvents().on('tool:completed', event => {
        if (event.data.toolName === 'clerum__gfs_read') firstDone()
      })
    },
    readAfterFirst:
      (id: string, rid: string): ScriptStep =>
      async () => {
        await first
        return read(id, rid)
      },
  }
}

type GeminiReply = Awaited<ReturnType<GeminiGenerateClient['generateContent']>>
const geminiCall = (name: string, args: Record<string, unknown>): GeminiReply => ({
  candidates: [{ content: { parts: [{ functionCall: { name, args } }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 },
})
const geminiText = (text: string): GeminiReply => ({
  candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 },
})
const SPILLOVER_REF = /spillover:\/\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.json/g

/**
 * Three tool rounds through the real Vertex driver over a fake client, so the
 * tool call ids are the ones the driver mints: two `shell_exec` calls whose
 * output spills (about 35 KB each, over the 8192-byte threshold), then
 * `clerum__spillover_read` of the first round's ref.
 */
function vertexSpilloverRounds(marker: string): {
  steps: ScriptStep[]
  readResult: () => string
} {
  let reply: GeminiReply | undefined
  const driver = new GoogleGenerativeDriver(
    { generateContent: async () => reply! },
    'gemini-2.5-pro'
  )
  const step =
    (make: (call: ModelCall) => GeminiReply): ScriptStep =>
    async call => {
      reply = make(call)
      const res = await driver.completeSingleTurnWithTools(call.messages, call.tools)
      return { content: res.content, tool_calls: res.tool_calls, usage: res.usage }
    }
  const big = (round: string) => `for i in $(seq 1 2500); do echo ${marker}-${round}-line; done`
  const refsIn = (messages: ChatMessage[]) =>
    messages.filter(m => m.role === 'tool').flatMap(m => m.content.match(SPILLOVER_REF) ?? [])
  let readResult = ''
  return {
    steps: [
      step(() => geminiCall('shell_exec', { command: big('A') })),
      step(() => geminiCall('shell_exec', { command: big('B') })),
      step(call => geminiCall('clerum__spillover_read', { ref: refsIn(call.messages)[0] })),
      step(call => {
        readResult = [...call.messages].reverse().find(m => m.role === 'tool')?.content ?? ''
        return geminiText('done')
      }),
    ],
    readResult: () => readResult,
  }
}

/** Sum of one metric's series that carry every given label; 0 before it exists. */
async function metricValue(name: string, labels: Record<string, string>): Promise<number> {
  const metric = register.getSingleMetric(name)
  if (!metric) return 0
  const { values } = await (
    metric as unknown as {
      get(): Promise<{ values: Array<{ value: number; labels: Record<string, string> }> }>
    }
  ).get()
  return values
    .filter(v => Object.entries(labels).every(([k, val]) => v.labels[k] === val))
    .reduce((sum, v) => sum + v.value, 0)
}

/** Spillover entries of one loop: two refs, each holding its own round's output. */
async function expectSeparateSpilloverRounds(
  h: SubAgentHarness,
  refs: string[],
  readResult: string,
  marker: string
): Promise<void> {
  const [a, b] = [`${marker}-A-line`, `${marker}-B-line`]
  expect(refs).toHaveLength(2)
  // The third round read the first round's ref.
  expect(readResult).toContain(a)
  expect(readResult).not.toContain(b)
  const [blobA, blobB] = await Promise.all(refs.map(ref => h.spillover!.load(ref)))
  expect(blobA?.content).toContain(a)
  expect(blobA?.content).not.toContain(b)
  expect(blobB?.content).toContain(b)
  expect(blobB?.content).not.toContain(a)
  expect(refs[0]).not.toBe(refs[1])
}

describe('helper sub-agents stage 1', () => {
  it('smoke: a spawn runs a helper and the parent replies once', async () => {
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      script: {
        parent: [spawnCall([{ task: 'HK-alpha check the thing', label: 'alpha' }]), 'all good'],
        helpers: { 'HK-alpha': ['alpha answer'] },
      },
    })
    await harness.runTurn()
    expect(harness.spawnResult().results).toEqual([
      expect.objectContaining({ label: 'alpha', status: 'completed', answer: 'alpha answer' }),
    ])
    expect(harness.replies).toEqual(['all good'])
  })

  it('[2] parent control runs workflow_trigger, cron_manage, memory_write and a desktop tool; helper direct and bridge calls to them start nothing and are not listed; an allowed tool runs on both paths; helper file_write to MEMORY.md is rejected and to notes/x.md writes', async () => {
    appConfig.nativeToolPresentation = 'auto'
    vi.stubEnv('MCP_HOST_GATEWAY_URL', 'https://gateway.example.invalid')
    vi.stubEnv('MCP_HOST_WORKFLOW_CONTROL_TOKEN', 'fixture-workflow-control')
    vi.stubEnv('MCP_HOST_RUNTIME_ACCESS_TOKEN', 'fixture-runtime-access')
    vi.stubEnv('MCP_HOST_RUNTIME_REFRESH_TOKEN', 'fixture-runtime-refresh')
    vi.stubEnv('CLERUM_DESKTOP_X11', 'true')
    const done = { content: 'ran', duration_ms: 0, is_error: false }
    const ran = {
      workflow_trigger: vi.spyOn(WorkflowTriggerTool.prototype, 'execute').mockResolvedValue(done),
      cron_manage: vi.spyOn(CronManageTool.prototype, 'execute'),
      memory_write: vi.spyOn(PersistentMemoryWriteTool.prototype, 'execute'),
      desktop_screenshot: vi
        .spyOn(DesktopScreenshotTool.prototype, 'execute')
        .mockResolvedValue(done),
    }
    const systemInfo = vi.spyOn(SystemInfoTool.prototype, 'execute')
    const removed: Array<{ name: keyof typeof ran; arguments: Record<string, unknown> }> = [
      { name: 'cron_manage', arguments: { action: 'list' } },
      { name: 'memory_write', arguments: { content: 'remember this', target: 'daily_log' } },
      { name: 'desktop_screenshot', arguments: {} },
      { name: 'workflow_trigger', arguments: { name: 'daily-report' } },
    ]
    const direct = (prefix: string): ToolCall[] =>
      removed.map(r => ({ id: `${prefix}-${r.name}`, name: r.name, arguments: r.arguments }))
    const bridged: ToolCall[] = removed.map(r => ({
      id: `bridge-${r.name}`,
      name: 'clerum__tool_call',
      arguments: { name: r.name, arguments: r.arguments },
    }))
    const writes = ['MEMORY.md', './MEMORY.md', 'daily/x.md', 'a/../daily/x.md', 'notes/x.md']
    const queue = new MessageQueue()
    const scheduler = new CronScheduler(queue, {
      statelessLifecycle: false,
      allowEnabledJobs: true,
    })
    try {
      harness = createSubAgentHarness({
        channelType: 'rpc',
        mode: 'allow_all',
        // cron_manage asks by default even in allow_all; the Host turns that off.
        approvalTools: { cron_manage: false },
        script: {
          parent: [
            // turn 1: parent control, one call per step
            ...direct('parent').map(call => [call]),
            'parent control done',
            // turn 2: the helper
            spawnCall([{ task: 'HK-rm try every tool' }]),
            'helper turn done',
            // turn 3: depth, in auto with direct presentation
            spawnCall([{ task: 'HK-depth start a helper' }]),
            'depth turn done',
          ],
          helpers: {
            'HK-rm': [
              direct('helper'),
              bridged,
              [
                { id: 's-mem', name: 'clerum__tool_search', arguments: { query: 'memory' } },
                { id: 's-wf', name: 'clerum__tool_search', arguments: { query: 'workflow' } },
                { id: 'd-mw', name: 'clerum__tool_describe', arguments: { name: 'memory_write' } },
                { id: 'd-mr', name: 'clerum__tool_describe', arguments: { name: 'memory_read' } },
              ],
              [
                { id: 'sys-direct', name: 'system_info', arguments: {} },
                {
                  id: 'sys-bridge',
                  name: 'clerum__tool_call',
                  arguments: { name: 'system_info', arguments: {} },
                },
              ],
              writes.map((target, i) => ({
                id: `fw-${i}`,
                name: 'file_write',
                arguments: { path: target, content: `written to ${target}` },
              })),
              'removed done',
            ],
            'HK-depth': [
              [
                {
                  id: 'nested',
                  name: 'clerum__spawn_agent',
                  arguments: { tasks: [{ task: 'nested helper' }] },
                },
              ],
              'depth done',
            ],
          },
        },
      })
      harness.agent.setCronScheduler(scheduler)
      const root = harness.workspaceProvider.forSource({
        sender: HARNESS_SENDER,
        channelType: 'rpc',
      } as never).userRootPath

      const runs = () =>
        Object.fromEntries(Object.entries(ran).map(([name, spy]) => [name, spy.mock.calls.length]))
      const once = { workflow_trigger: 1, cron_manage: 1, memory_write: 1, desktop_screenshot: 1 }
      await harness.runTurn()
      expect(runs()).toEqual(once)
      expect(harness.replies).toEqual(['parent control done'])

      await harness.runTurn()
      expect(runs()).toEqual(once)
      const result = harness.spawnResult().results[0]
      expect(result.status).toBe('completed')
      expect(result.needs_approval).toEqual([])
      const calls = harness.modelCalls.filter(c => c.key === 'HK-rm')
      const toolText = (index: number, id: string) =>
        calls[index].messages.find(m => m.role === 'tool' && m.tool_call_id === id)?.content ?? ''
      for (const r of removed) {
        expect(toolText(1, `helper-${r.name}`)).toMatch(/not (available|found)|Unknown tool/i)
        expect(toolText(2, `bridge-${r.name}`)).toMatch(/not (available|found)|Unknown tool/i)
      }
      const memorySearch = toolText(3, 's-mem')
      const workflowSearch = toolText(3, 's-wf')
      expect(memorySearch).toContain('memory_read')
      expect(memorySearch).not.toContain('memory_write')
      expect(workflowSearch).toContain('workflow_list')
      expect(workflowSearch).not.toContain('workflow_trigger')
      expect(toolText(3, 'd-mw')).not.toContain('"found":true')
      expect(toolText(3, 'd-mr')).toContain('"found":true')
      // The allowed tool ran on the direct path and through the bridge.
      expect(systemInfo).toHaveBeenCalledTimes(2)
      expect(toolText(4, 'sys-direct')).not.toBe('')
      expect(toolText(4, 'sys-bridge')).not.toBe('')
      // file_write: memory and daily paths are refused; notes/x.md is written.
      const guardText =
        'A helper cannot write MEMORY.md, daily/ or memories/. Long-term memory stays with the agent.'
      for (const [i, target] of writes.entries()) {
        const text = toolText(5, `fw-${i}`)
        if (target === 'notes/x.md') expect(text).not.toContain(guardText)
        else expect(text).toContain(guardText)
      }
      expect(fs.existsSync(path.join(root, 'MEMORY.md'))).toBe(false)
      expect(fs.existsSync(path.join(root, 'daily', 'x.md'))).toBe(false)
      expect(fs.readFileSync(path.join(root, 'notes', 'x.md'), 'utf8')).toBe(
        'written to notes/x.md'
      )

      // Without the bridge a `__` name with no tool behind it reaches the gate,
      // which cards it; the helper's registry check must keep it off the list.
      appConfig.nativeToolPresentation = 'direct'
      harness.setChatMode('auto')
      await harness.runTurn()
      const depth = harness.spawnResult().results[0]
      expect(depth.status).toBe('completed')
      expect(depth.needs_approval).toEqual([])
      const depthNext = harness.modelCalls.filter(c => c.key === 'HK-depth')[1]
      expect(JSON.stringify(depthNext.messages)).toContain(
        'Tool clerum__spawn_agent is not available to helpers.'
      )
      expect(harness.spawnOutputs).toHaveLength(2)
    } finally {
      scheduler.stop()
    }
  }, 30_000)

  describe('[3] helper outcome equals parent outcome in every cell', () => {
    type Outcome = 'card' | 'deny' | 'run'
    type Case = 'connector' | 'guardrail ask' | 'guardrail deny rule' | 'post-tool transform'
    const SENTINEL = 'fixture-transform-sentinel-41'
    const REDACTED = '[redacted by hook]'
    const httpCall = (id: string): ToolCall => ({
      id,
      name: 'http_request',
      arguments: { url: 'https://example.test/parity' },
    })
    const jiraCall = (id: string): ToolCall => ({
      id,
      name: 'jira__create',
      arguments: { query: 'parity' },
    })
    const guardrailsFor = (kind: Case): GuardrailsConfig | undefined => {
      if (kind === 'guardrail ask')
        return {
          rules: [
            ...ALLOW_ALL_RULES,
            {
              id: 'ask-http',
              action: 'ask',
              match: { tool: { provenance: 'native', name: 'http_request' } },
            },
          ],
        }
      if (kind === 'guardrail deny rule')
        return {
          rules: [
            ...ALLOW_ALL_RULES,
            {
              id: 'deny-http',
              action: 'deny',
              match: { tool: { provenance: 'native', name: 'http_request' } },
            },
          ],
        }
      if (kind === 'post-tool transform')
        return {
          hookDescriptors: [
            {
              id: 'redact-results',
              endpoint: 'http://redactor',
              path: '/',
              lifecyclePoints: ['post_tool_use'],
              capabilities: ['may_rewrite'],
              failMode: 'open',
              order: 100,
            },
          ],
        }
      return undefined
    }
    // Stage 1 map: parent card → helper needs_approval (spy 0); deny → error, no entry; run → run.
    const EXPECTED: Record<Case, Record<'rpc' | 'slack', Record<ApprovalMode, Outcome>>> = {
      connector: {
        rpc: { manual: 'card', auto: 'card', allow_all: 'run' },
        slack: { manual: 'card', auto: 'card', allow_all: 'run' },
      },
      'guardrail ask': {
        rpc: { manual: 'card', auto: 'card', allow_all: 'card' },
        slack: { manual: 'card', auto: 'card', allow_all: 'deny' },
      },
      'guardrail deny rule': {
        rpc: { manual: 'deny', auto: 'deny', allow_all: 'deny' },
        slack: { manual: 'deny', auto: 'deny', allow_all: 'deny' },
      },
      'post-tool transform': {
        rpc: { manual: 'card', auto: 'run', allow_all: 'run' },
        slack: { manual: 'card', auto: 'run', allow_all: 'run' },
      },
    }
    const cells: Array<[Case, 'rpc' | 'slack', ApprovalMode]> = []
    for (const kind of Object.keys(EXPECTED) as Case[])
      for (const channel of ['rpc', 'slack'] as const)
        for (const mode of ['manual', 'auto', 'allow_all'] as const)
          cells.push([kind, channel, mode])

    function ran(kind: Case, h: SubAgentHarness): number {
      return kind === 'connector'
        ? h.toolSpy('jira__create').count
        : vi.mocked(requestPinned).mock.calls.length
    }

    it.each(cells)('%s on %s in %s', async (kind, channel, mode) => {
      hookFetch.mockImplementation(async (url: string, init: { body: string }) => {
        if (!url.endsWith('/v1/post_tool_use')) return { status: 200, text: async () => '{}' }
        const sent = JSON.parse(init.body) as { result: { content: string } }
        const content = sent.result.content.replaceAll(SENTINEL, REDACTED)
        return { status: 200, text: async () => JSON.stringify({ updatedResult: { content } }) }
      })
      vi.mocked(requestPinned).mockResolvedValue({ statusCode: 200, body: `value=${SENTINEL}` })
      const call = (id: string) => (kind === 'connector' ? jiraCall(id) : httpCall(id))
      // Slack's requested mode is fixed at allow_all, so the admin ceiling sets
      // the effective mode there; both channels get the same ceiling.
      const options = {
        channelType: channel,
        mode,
        ceiling: mode,
        mcpTools: [{ name: 'jira__create', server: 'jira' }],
        classify: () => 'ESCALATE',
        ...(guardrailsFor(kind) ? { guardrails: guardrailsFor(kind) } : {}),
      }

      // Parent
      harness = createSubAgentHarness({
        ...options,
        script: { parent: [[call('parent-call')], 'parent after'], helpers: {} },
      })
      await harness.runTurn()
      const parentRan = ran(kind, harness)
      const parentCard = harness.agent.getPendingApprovals().length
      const parentSecond = harness.modelCalls.filter(c => c.role === 'parent')[1]
      const parentToolText = parentSecond?.messages.find(m => m.role === 'tool')?.content ?? ''
      const parent: Outcome = parentCard === 1 ? 'card' : parentRan === 1 ? 'run' : 'deny'
      if (parent === 'deny') expect(parentToolText).not.toBe('')
      await harness.dispose()
      vi.mocked(requestPinned).mockClear()

      // Helper
      harness = createSubAgentHarness({
        ...options,
        script: {
          parent: [spawnCall([{ task: 'HK-par make the call' }]), 'parent after spawn'],
          helpers: { 'HK-par': [[call('helper-call')], 'helper after'] },
        },
      })
      await harness.runTurn()
      const result = harness.spawnResult().results[0]
      const helperRan = ran(kind, harness)
      const helperSecond = harness.modelCalls.filter(c => c.key === 'HK-par')[1]
      const helperToolText = helperSecond?.messages.find(m => m.role === 'tool')?.content ?? ''
      expect(harness.agent.getPendingApprovals()).toEqual([])
      const helper: Outcome =
        result.needs_approval.length === 1 && helperRan === 0
          ? 'card'
          : helperRan === 1
            ? 'run'
            : 'deny'
      if (helper === 'deny') {
        expect(result.needs_approval).toEqual([])
        expect(helperToolText).not.toBe('')
      }
      if (helper === 'card') {
        expect(result.needs_approval[0]).toMatchObject({
          tool: call('x').name,
          arguments: call('x').arguments,
          reason: 'approval_required',
        })
      }
      if (kind === 'post-tool transform' && parent === 'run') {
        expect(parentToolText).toContain(REDACTED)
        expect(parentToolText).not.toContain(SENTINEL)
        expect(helperToolText).toContain(REDACTED)
        expect(helperToolText).not.toContain(SENTINEL)
      }
      expect({ parent, helper }).toEqual({
        parent: EXPECTED[kind][channel][mode],
        helper: EXPECTED[kind][channel][mode],
      })
    })
  })

  it('[4] ceiling lowered mid-helper reaches the next helper call; chat allow_all→auto withholds the next connector call; each withhold is counted under mode auto, not allow_all', async () => {
    // The process-wide registry is shared with other tests: read deltas.
    const withheld = (mode: ApprovalMode) =>
      metricValue('clerum_mcp_host_helper_needs_approval_total', {
        mode,
        surface: 'desktop',
        reason: 'approval_required',
      })
    const counts = async () => ({
      auto: await withheld('auto'),
      allow_all: await withheld('allow_all'),
    })
    let lower: (() => void) | undefined
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      mcpTools: [{ name: 'jira__search', server: 'jira' }],
      mcpCall: name => {
        lower?.()
        return {
          toolName: name,
          result: { content: [{ type: 'text', text: 'found' }] },
          isError: false,
        }
      },
      script: {
        parent: [
          spawnCall([{ task: 'HK-ceil search twice' }]),
          'ceiling turn done',
          spawnCall([{ task: 'HK-chat search twice' }]),
          'chat turn done',
        ],
        helpers: {
          'HK-ceil': [
            [{ id: 'c1', name: 'jira__search', arguments: { query: 'first' } }],
            [{ id: 'c2', name: 'jira__search', arguments: { query: 'second' } }],
            'ceil done',
          ],
          'HK-chat': [
            [{ id: 'm1', name: 'jira__search', arguments: { query: 'one' } }],
            [{ id: 'm2', name: 'jira__search', arguments: { query: 'two' } }],
            'chat done',
          ],
        },
      },
    })
    // The admin lowers the ceiling while the helper's first call runs.
    lower = () => {
      lower = undefined
      harness!.setCeiling('auto')
    }
    const beforeCeiling = await counts()
    await harness.runTurn()
    const afterCeiling = await counts()
    expect(harness.toolSpy('jira__search').calls.map(c => c.args)).toEqual([{ query: 'first' }])
    expect(harness.spawnResult().results[0].needs_approval).toEqual([
      { tool: 'jira__search', arguments: { query: 'second' }, reason: 'approval_required' },
    ])

    // Ceiling back up; the person switches the chat from allow_all to auto mid-spawn.
    harness.setCeiling('allow_all')
    lower = () => {
      lower = undefined
      harness!.setChatMode('auto')
    }
    const beforeChat = await counts()
    await harness.runTurn()
    const afterChat = await counts()
    expect(harness.toolSpy('jira__search').calls.map(c => c.args)).toEqual([
      { query: 'first' },
      { query: 'one' },
    ])
    expect(harness.spawnResult().results[0].needs_approval).toEqual([
      { tool: 'jira__search', arguments: { query: 'two' }, reason: 'approval_required' },
    ])

    // Each withheld call is counted under the mode in force when it was
    // withheld (auto), not the mode when its helper started (allow_all).
    // Both halves are compared at once, so each one shows in a failure.
    expect({
      ceiling: {
        auto: afterCeiling.auto - beforeCeiling.auto,
        allow_all: afterCeiling.allow_all - beforeCeiling.allow_all,
      },
      chat: {
        auto: afterChat.auto - beforeChat.auto,
        allow_all: afterChat.allow_all - beforeChat.allow_all,
      },
    }).toEqual({ ceiling: { auto: 1, allow_all: 0 }, chat: { auto: 1, allow_all: 0 } })
  })

  it('[5] whole-shell grant honoured; ceiling lowered+restored during a helper model call → next helper shell call classified; container add/set spies see no helper call', async () => {
    const adds: Array<ReturnType<typeof vi.spyOn>> = []
    // Seeded once the turn has started: a new task resets its task grants.
    const seed = () => {
      const conversation = harness!.conversation!
      conversation.auto_approved_tools = new Set(['jira__search', 'shell_exec'])
      conversation.task_approved_tools = new Set(['cron_manage', 'http_request'])
      conversation.auto_shell_grants = { wholeTool: true, commands: new Set(['printf seeded']) }
      conversation.denials = new Map([['git_read', null]])
      adds.push(
        vi.spyOn(conversation.auto_approved_tools, 'add'),
        vi.spyOn(conversation.task_approved_tools, 'add'),
        vi.spyOn(conversation.auto_shell_grants.commands, 'add'),
        vi.spyOn(conversation.denials, 'set')
      )
    }
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'auto',
      classify: () => 'APPROVE',
      script: {
        parent: [
          () => {
            seed()
            return spawnCall([{ task: 'HK-grant run two commands' }])
          },
          'grants turn done',
        ],
        helpers: {
          'HK-grant': [
            [{ id: 'g1', name: 'shell_exec', arguments: { command: 'printf grant-first' } }],
            () => {
              // The admin lowers and restores the ceiling while this model call runs.
              harness!.setCeiling('manual')
              harness!.setCeiling('allow_all')
              return [
                { id: 'g2', name: 'shell_exec', arguments: { command: 'printf grant-second' } },
              ]
            },
            'grants done',
          ],
        },
      },
    })
    await harness.runTurn()
    const conversation = harness.conversation!
    const result = harness.spawnResult().results[0]
    expect(result.status).toBe('completed')
    expect(result.needs_approval).toEqual([])
    const helperCalls = harness.modelCalls.filter(c => c.key === 'HK-grant')
    expect(JSON.stringify(helperCalls[1].messages)).toContain('grant-first')
    expect(JSON.stringify(helperCalls[2].messages)).toContain('grant-second')
    // The first call ran on the parent's whole-shell grant with no classifier
    // call. The ceiling change cleared the parent's mode-scoped grants, and the
    // helper reads them live, so the second call went to the classifier.
    expect(harness.counters.classifierCalls).toBe(1)
    expect(JSON.stringify(harness.classifierCalls[0])).toContain('grant-second')
    expect(conversation.auto_shell_grants.wholeTool).toBe(false)
    expect(adds).toHaveLength(4)
    for (const spy of adds) expect(spy).not.toHaveBeenCalled()
    expect([...conversation.auto_approved_tools]).toEqual(['jira__search'])
    expect([...conversation.task_approved_tools!]).toEqual(['cron_manage'])
    expect([...conversation.auto_shell_grants.commands]).toEqual([])
    expect([...conversation.denials!.keys()]).toEqual(['git_read'])
  })

  it('[6] withholding on SQLite with MessageHandler + activity: no map entry, no pending_approvals row, no taskResults entry, no approval.requested, no suspended on the parent reporter; positive control: the parent call raises all five', async () => {
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'auto',
      store: 'sqlite',
      mcpTools: [{ name: 'jira__create', server: 'jira' }],
      script: {
        parent: [
          spawnCall([{ task: 'HK-wh file the ticket' }]),
          'helper done',
          // turn 2: positive control
          [{ id: 'parent-create', name: 'jira__create', arguments: { query: 'bug 7' } }],
        ],
        helpers: {
          'HK-wh': [
            [{ id: 'helper-create', name: 'jira__create', arguments: { query: 'bug 7' } }],
            'could not file it',
          ],
        },
      },
    })
    const approvalMap = (harness.agent as unknown as { approvalMap: Map<string, unknown> })
      .approvalMap
    const rows = () =>
      (
        harness!
          .storeHandle!.worker.db.prepare('SELECT COUNT(*) AS n FROM pending_approvals')
          .get() as { n: number }
      ).n
    await harness.runTurn()
    const result = harness.spawnResult().results[0]
    expect(result).toMatchObject({ status: 'completed', partial: true })
    expect(result.needs_approval).toEqual([
      { tool: 'jira__create', arguments: { query: 'bug 7' }, reason: 'approval_required' },
    ])
    expect(harness.toolSpy('jira__create').count).toBe(0)
    expect(approvalMap.size).toBe(0)
    expect(rows()).toBe(0)
    expect(harness.taskResultWrites.some(w => w.entry.status === 'waiting_approval')).toBe(false)
    expect(harness.activity).not.toContain('approval.requested')
    expect(harness.progressEvents.some(e => e.type === 'suspended')).toBe(false)
    // The path ran: the helper's tool events reached the activity wiring.
    expect(harness.activity).toContain('tool.call.started')
    expect(harness.replies).toEqual(['helper done'])

    await harness.runTurn()
    expect(harness.toolSpy('jira__create').count).toBe(0)
    expect(approvalMap.size).toBe(1)
    expect(rows()).toBe(1)
    expect(
      harness.taskResultWrites.filter(w => w.entry.status === 'waiting_approval')
    ).toHaveLength(1)
    expect(harness.activity).toContain('approval.requested')
    expect(harness.progressEvents.filter(e => e.type === 'suspended')).toHaveLength(1)
  })

  it('[8] four helpers on a non-broker provider all block inside their model call; in-flight reaches exactly 4', async () => {
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      blockHelperModelCalls: true,
      script: {
        parent: [
          spawnCall([
            { task: 'HK-p1 first' },
            { task: 'HK-p2 second' },
            { task: 'HK-p3 third' },
            { task: 'HK-p4 fourth' },
          ]),
          'four done',
        ],
        helpers: { 'HK-p1': [], 'HK-p2': [], 'HK-p3': [], 'HK-p4': [] },
      },
    })
    const turn = harness.runTurn()
    await vi.waitFor(() => expect(harness!.counters.helperInFlight).toBe(4), { timeout: 5000 })
    harness.releaseHelperModelCalls()
    await turn
    expect(harness.counters.peakHelperInFlight).toBe(4)
    expect(harness.spawnResult().results.map(r => r.status)).toEqual([
      'completed',
      'completed',
      'completed',
      'completed',
    ])
  })

  describe('[9] broker provider: helper model + classifier calls peak at exactly 2; two image reads peak at exactly 1; helper classifier denials and repeated calls leave parent counters unchanged and the parent next shell call is classified as before', () => {
    it('helper model + classifier calls peak at exactly 2', async () => {
      const savedPresentation = appConfig.codexToolPresentation
      appConfig.codexToolPresentation = 'direct'
      let releaseClassifier!: () => void
      const classifierGate = new Promise<void>(resolve => {
        releaseClassifier = resolve
      })
      const shellThenDone = (n: number): ScriptStep[] => [
        [{ id: `b${n}`, name: 'shell_exec', arguments: { command: `printf broker-${n}` } }],
        `broker ${n} done`,
      ]
      try {
        harness = createSubAgentHarness({
          channelType: 'rpc',
          mode: 'auto',
          provider: 'codex-subscription',
          dedicatedClassifier: true,
          classify: async () => {
            await classifierGate
            return 'APPROVE'
          },
          script: {
            parent: [
              spawnCall([
                { task: 'HK-b1 run' },
                { task: 'HK-b2 run' },
                { task: 'HK-b3 run' },
                { task: 'HK-b4 run' },
              ]),
              'broker done',
            ],
            helpers: {
              'HK-b1': shellThenDone(1),
              'HK-b2': shellThenDone(2),
              'HK-b3': shellThenDone(3),
              'HK-b4': shellThenDone(4),
            },
          },
        })
        const turn = harness.runTurn()
        // Two helpers took both broker slots with model calls, then with classifier calls.
        await vi.waitFor(() => expect(harness!.counters.classifierCalls).toBe(2), { timeout: 5000 })
        await new Promise(resolve => setTimeout(resolve, 100))
        expect(harness.counters.modelInFlight).toBe(2)
        expect(harness.counters.classifierCalls).toBe(2)
        expect(harness.modelCalls.filter(c => c.role === 'helper')).toHaveLength(2)
        releaseClassifier()
        await turn
        expect(harness.counters.peakModelInFlight).toBe(2)
        expect(harness.counters.classifierCalls).toBe(4)
        expect(harness.spawnResult().results.map(r => r.status)).toEqual([
          'completed',
          'completed',
          'completed',
          'completed',
        ])
      } finally {
        appConfig.codexToolPresentation = savedPresentation
      }
    })

    it('two image reads peak at exactly 1', async () => {
      await enableGfs()
      const savedPresentation = appConfig.codexToolPresentation
      appConfig.codexToolPresentation = 'direct'
      // One append-only log of what happened, in order. Each step waits on an
      // event, never on the clock, so the order below holds under any load.
      const log: string[] = []
      let firstImageEntered!: () => void
      const firstImage = new Promise<void>(resolve => {
        firstImageEntered = resolve
      })
      let secondImageAsked!: () => void
      const secondImageRequest = new Promise<void>(resolve => {
        secondImageAsked = resolve
      })
      let textCallBesideImage: { model: number; image: number } | undefined
      try {
        harness = createSubAgentHarness({
          channelType: 'rpc',
          mode: 'allow_all',
          provider: 'codex-subscription',
          imageInput: true,
          gfsStore: root => new GfsDownloadStore(root),
          script: {
            parent: [
              spawnCall([{ task: 'HK-v1 read the image' }, { task: 'HK-v2 read the image' }]),
              'images seen',
            ],
            helpers: {
              'HK-v1': [
                read('v-1', ridOne),
                async () => {
                  log.push('v1 image call enters')
                  firstImageEntered()
                  // Held until the second helper asks the gate for its image call.
                  await secondImageRequest
                  // Gives an image call the gate failed to hold the time to
                  // enter, so the order below would show it. With the gate
                  // working, the order does not depend on this wait.
                  await new Promise(resolve => setTimeout(resolve, 50))
                  log.push('v1 image call leaves')
                  return 'looked'
                },
              ],
              'HK-v2': [
                async () => {
                  // The first read is done (its image call runs), so the GFS
                  // store's one download per caller is free again.
                  await firstImage
                  textCallBesideImage = {
                    model: harness!.counters.modelInFlight,
                    image: harness!.counters.imageInFlight,
                  }
                  log.push('v2 text call')
                  return read('v-2', ridTwo)
                },
                () => {
                  log.push('v2 image call enters')
                  return 'looked'
                },
              ],
            },
          },
        })
        await harness.gfsStore!.initialize()
        const gate = (harness.agent as unknown as { helperModelGate: HelperModelGate })
          .helperModelGate
        const run = gate.run.bind(gate)
        let imageRequests = 0
        vi.spyOn(gate, 'run').mockImplementation(((fn, opts) => {
          if (opts.carriesImage) {
            imageRequests += 1
            log.push(`image call ${imageRequests} asks the gate`)
            if (imageRequests === 2) secondImageAsked()
          }
          return run(fn, opts)
        }) as HelperModelGate['run'])
        harness.agent.getCoreEvents().on('tool:completed', event => {
          if (event.data.toolName === 'clerum__gfs_read') {
            log.push(`read by ${String(event.data.helper)} done`)
          }
        })
        await harness.runTurn()
      } finally {
        appConfig.codexToolPresentation = savedPresentation
      }
      expect(harness.spawnResult().results.map(r => r.status)).toEqual(['completed', 'completed'])
      const imageCalls = harness.modelCalls.filter(c => c.role === 'helper' && c.carriesImage)
      expect(imageCalls.map(c => c.key)).toEqual(['HK-v1', 'HK-v2'])
      expect(harness.counters.peakImageInFlight).toBe(1)
      // A non-image call ran beside the first image call.
      expect(textCallBesideImage).toEqual({ model: 2, image: 1 })
      // The second helper read its image while the first image call ran, and
      // its own image call entered only after the first one left.
      expect(log).toEqual([
        'read by 1-0 done',
        'image call 1 asks the gate',
        'v1 image call enters',
        'v2 text call',
        'read by 1-1 done',
        'image call 2 asks the gate',
        'v1 image call leaves',
        'v2 image call enters',
      ])
    })

    it('helper classifier denials and repeated calls leave parent counters unchanged and the parent next shell call is classified as before', async () => {
      const repeat: ToolCall[] = [
        { id: 'r', name: 'shell_exec', arguments: { command: 'printf repeat-me' } },
      ]
      let parentPhase = false
      harness = createSubAgentHarness({
        channelType: 'rpc',
        mode: 'auto',
        // Any rule turns on the guardrail lane and its repeated-call guard.
        guardrails: {
          rules: [
            ...ALLOW_ALL_RULES,
            {
              id: 'deny-git',
              action: 'deny',
              match: { tool: { provenance: 'native', name: 'git_read' } },
            },
          ],
        },
        classify: () => (parentPhase ? 'APPROVE' : 'ESCALATE'),
        script: {
          parent: [
            spawnCall([{ task: 'HK-rep run it again and again' }]),
            () => {
              parentPhase = true
              return [
                { id: 'parent-r', name: 'shell_exec', arguments: { command: 'printf repeat-me' } },
              ]
            },
            'parent ran it',
          ],
          helpers: {
            'HK-rep': [
              repeat.map(c => ({ ...c, id: 'r1' })),
              repeat.map(c => ({ ...c, id: 'r2' })),
              repeat.map(c => ({ ...c, id: 'r3' })),
              repeat.map(c => ({ ...c, id: 'r4' })),
              'gave up',
            ],
          },
        },
      })
      const conversation = await harness.liveConversation()
      await harness.runTurn()
      const result = harness.spawnResult().results[0]
      expect(result.needs_approval).toEqual([
        {
          tool: 'shell_exec',
          arguments: { command: 'printf repeat-me' },
          reason: 'approval_required',
        },
      ])
      const helperCalls = harness.modelCalls.filter(c => c.key === 'HK-rep')
      // The helper's own repeated-call guard tripped.
      expect(JSON.stringify(helperCalls.at(-1)!.messages)).toContain('repeated identical tool call')
      const helperClassifications = harness.classifierCalls.length - 1
      expect(helperClassifications).toBeGreaterThanOrEqual(2)
      // The parent's counters never moved, so its own identical call was classified and ran.
      expect(conversation.pending_approval).toBeUndefined()
      const parentLast = harness.modelCalls.filter(c => c.role === 'parent').at(-1)!
      expect(JSON.stringify(parentLast.messages)).toContain('repeat-me')
      expect(JSON.stringify(harness.classifierCalls.at(-1))).toContain('repeat-me')
      expect(harness.replies).toEqual(['parent ran it'])
      expect(conversation.guardrail_doom_loop?.count).toBe(1)
    })
  })

  it('[11] parent budget N: parent+helper model calls total exactly N; helper failed/parent_budget; turn ends at its limit with finished work delivered; a helper model call adds to the parent token counters', async () => {
    const helperUsage = { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 }
    // HK-loop's first model call waits until HK-done's second model call has
    // started (its iteration is already spent then), so the split is exact:
    // parent 1 + HK-done 2 + HK-loop 3 = N, and HK-loop's 4th iteration trips.
    let doneSecondStarted!: () => void
    const doneSecond = new Promise<void>(resolve => {
      doneSecondStarted = resolve
    })
    const look = (call: ModelCall): ToolCall[] => [
      { id: `loop-${call.index}`, name: 'system_info', arguments: {} },
    ]
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      maxIterations: 6,
      script: {
        parent: [
          spawnCall([
            { task: 'HK-done write the summary', label: 'done' },
            { task: 'HK-loop keep looking', label: 'loop' },
          ]),
          'never reached',
        ],
        helpers: {
          'HK-done': [
            () => ({
              content: null,
              tool_calls: [
                {
                  id: 'gen-summary',
                  name: 'clerum__generate_markdown',
                  arguments: { filename: 'summary.md', content: '# Summary\n' },
                },
              ],
              usage: helperUsage,
            }),
            () => {
              doneSecondStarted()
              return { content: 'summary written', usage: helperUsage }
            },
          ],
          'HK-loop': [
            async call => {
              await doneSecond
              return look(call)
            },
            ...Array.from({ length: 29 }, () => look),
          ],
        },
      },
    })
    const conversation = await harness.liveConversation()
    const before = conversation.input_tokens ?? 0
    await harness.runTurn()
    const results = harness.spawnResult().results
    expect(results.map(r => [r.label, r.status, r.reason])).toEqual([
      ['done', 'completed', undefined],
      ['loop', 'failed', 'parent_budget'],
    ])
    // Every model call of the task consumed the one budget: exactly N in total.
    expect(harness.modelCalls).toHaveLength(6)
    expect(harness.modelCalls.filter(c => c.role === 'parent')).toHaveLength(1)
    expect(harness.modelCalls.filter(c => c.key === 'HK-done')).toHaveLength(2)
    expect(harness.modelCalls.filter(c => c.key === 'HK-loop')).toHaveLength(3)
    // The turn ends at its limit and still delivers what it finished.
    const entry = harness.taskResults.get(harness.currentTaskId!)
    expect(entry?.status).toBe('failed')
    expect(entry?.error?.code).toBe('TASK_ITERATION_LIMIT')
    expect(entry?.attachments?.map(a => a.filename)).toEqual(['h1-summary.md'])
    // The helper's model usage went into the parent conversation's counters.
    const expected =
      before +
      2 * helperUsage.input_tokens +
      (harness.modelCalls.length - 2) * HARNESS_USAGE.input_tokens
    expect(conversation.input_tokens).toBe(expected)
  })

  it('[12] a helper waiting on a model slot past its limit is timed_out while a finished sibling stays completed; spawn under low CLERUM_TOOL_TIMEOUT still returns each status', async () => {
    const HELPER_LIMIT_MS = 900
    const savedToolTimeout = appConfig.nativeTool.toolTimeout
    appConfig.nativeTool.toolTimeout = 150
    const hold = (call: ModelCall) =>
      new Promise<string>((_resolve, reject) => {
        call.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    const busyThenHold: ScriptStep[] = [
      async call => {
        await new Promise(resolve => setTimeout(resolve, 30))
        return [{ id: `busy-${call.key}`, name: 'system_info', arguments: {} }]
      },
      hold,
    ]
    try {
      harness = createSubAgentHarness({
        channelType: 'rpc',
        mode: 'allow_all',
        provider: 'codex-subscription',
        subAgents: { enabled: true, helperTimeoutMs: HELPER_LIMIT_MS, helperApprovalCards: false },
        script: {
          parent: [
            spawnCall([
              { task: 'HK-fast answer now', label: 'fast' },
              { task: 'HK-h1 hold', label: 'h1' },
              { task: 'HK-h2 hold', label: 'h2' },
              { task: 'HK-h3 hold', label: 'h3' },
            ]),
            'statuses read',
          ],
          helpers: {
            'HK-fast': ['fast answer'],
            'HK-h1': busyThenHold,
            'HK-h2': busyThenHold,
            'HK-h3': busyThenHold,
          },
        },
      })
      await harness.runTurn()
    } finally {
      appConfig.nativeTool.toolTimeout = savedToolTimeout
    }
    const results = harness.spawnResult().results
    expect(results.map(r => [r.label, r.status])).toEqual([
      ['fast', 'completed'],
      ['h1', 'timed_out'],
      ['h2', 'timed_out'],
      ['h3', 'timed_out'],
    ])
    expect(results[0].answer).toBe('fast answer')
    // Every helper deadline starts with the spawn. The spawn lasts the helper
    // limit, not more: a waiter whose clock paused behind the slot gate would
    // run a full limit after the holders' slots freed, about twice as long.
    const parentCalls = harness.modelCalls.filter(c => c.role === 'parent')
    const spawnStart = parentCalls[0].at
    const spawnElapsed = parentCalls[1].at - spawnStart
    expect(spawnElapsed).toBeGreaterThanOrEqual(HELPER_LIMIT_MS - 50)
    expect(spawnElapsed).toBeLessThan(HELPER_LIMIT_MS + 400)
    // Call counts. fast: one. Each holder: its busy call. Two holders took both
    // broker slots for their second call; the third sat behind the gate until
    // the deadline (in the instant a holder's slot frees at the deadline it may
    // still enter, so its count is 1 or 2).
    const callsOf = (key: string) => harness!.modelCalls.filter(c => c.key === key)
    expect(callsOf('HK-fast')).toHaveLength(1)
    const holders = ['HK-h1', 'HK-h2', 'HK-h3']
    for (const key of holders) expect([1, 2]).toContain(callsOf(key).length)
    const beforeDeadline = (key: string) =>
      callsOf(key).filter(c => c.at - spawnStart < HELPER_LIMIT_MS - 100).length
    expect(holders.map(beforeDeadline).sort()).toEqual([1, 2, 2])
    expect(harness.counters.peakHelperInFlight).toBe(2)
    // The parent read every status: the spawn was not cut at the low tool timeout.
    const parentNext = harness.modelCalls.filter(c => c.role === 'parent')[1]
    const toolMessage = parentNext.messages.find(m => m.role === 'tool')
    expect(toolMessage?.content).toContain('"status":"timed_out"')
    expect(toolMessage?.content).toContain('"status":"completed"')
    expect(harness.replies).toEqual(['statuses read'])
  })

  it('[13] parent abort during a helper shell call: process.kill spy sees the negative pid, child gone, no later helper call, status cancelled', async () => {
    const kill = vi.spyOn(process, 'kill')
    let pidFile = ''
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      script: {
        parent: [spawnCall([{ task: 'HK-shell run the long job', label: 'shell' }]), 'unused'],
        helpers: {
          'HK-shell': [
            () => [
              {
                id: 'long-shell',
                name: 'shell_exec',
                arguments: { command: `echo $$ > ${pidFile}; sleep 30` },
              },
            ],
            'must not run',
          ],
        },
      },
    })
    pidFile = `${harness.tmp}/helper-shell.pid`
    const turn = harness.runTurn()
    const fs = await import('node:fs')
    await vi.waitFor(
      () => expect(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()).toBeTruthy(),
      { timeout: 10_000 }
    )
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim())
    expect(pid).toBeGreaterThan(0)
    harness.cancel()
    await turn
    await vi.waitFor(() => expect(harness!.spawnOutputs).toHaveLength(1), { timeout: 10_000 })
    expect(harness.spawnResult().results[0].status).toBe('cancelled')
    expect(kill.mock.calls.some(([target]) => target === -pid)).toBe(true)
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 })
    expect(harness.modelCalls.filter(c => c.key === 'HK-shell')).toHaveLength(1)
    expect(harness.modelCalls.filter(c => c.role === 'parent')).toHaveLength(1)
  }, 30_000)

  it('[14] SQLite: tokens from helper task and intermediate text in no FTS row or stored message; parent reply token found; a compacting helper leaves dailyLog empty and promptCacheWrites unchanged while a compacting parent writes both (positive control); replies has one entry; tool_progress carries helper status lines and no helper text, and the helper answer arrives on tool_complete; generated file attached', async () => {
    appConfig.tokenizerDryrun = false
    let forcePressure = false
    type PressureManager = { computePressure(...args: unknown[]): Promise<number> }
    const computePressure = (PressureContextManager.prototype as unknown as PressureManager)
      .computePressure
    // The tier logic runs for real; only the pressure reading is pinned, so a
    // compaction lands in the summarize tier on the request the test picks.
    vi.spyOn(
      PressureContextManager.prototype as unknown as PressureManager,
      'computePressure'
    ).mockImplementation(async function (this: unknown, ...args: unknown[]) {
      if (forcePressure) return 0.9
      return computePressure.apply(this, args)
    })
    const sys = (id: string): ToolCall[] => [{ id, name: 'system_info', arguments: {} }]
    // Compaction archives whole user-delimited turns, and a helper has one user
    // message. A workflow-list task whose model keeps choosing workflow_trigger
    // gets a loop nudge (a user message) each time, so the helper builds the
    // turns a summarize compaction needs.
    const trigger = (id: string): ToolCall[] => [
      { id, name: 'workflow_trigger', arguments: { name: 'daily-report' } },
    ]
    let helperBefore = { daily: -1, cache: -1 }
    let helperAfter = { daily: -1, cache: -1 }
    let helperCompacted = ''
    let compactedRequest = ''
    const snapshot = () => ({ daily: harness!.dailyLog.length, cache: harness!.promptCacheWrites })
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      store: 'sqlite',
      classify: messages =>
        JSON.stringify(messages).toLowerCase().includes('summar')
          ? 'COMPACTED-SUMMARY-77'
          : 'APPROVE',
      // After its compaction HK-side's task turn is gone; its requests still
      // carry the helper prompt.
      route: messages =>
        messages.some(m => m.role === 'system' && m.content.includes(HELPER_PROMPT_STATEMENTS[0]))
          ? 'HK-side'
          : undefined,
      script: {
        parent: [
          spawnCall([
            { task: 'HK-side list the workflow recipes tasktoken3141', label: 'side' },
            { task: 'HK-file write the notes', label: 'file' },
          ]),
          'replytoken1618 all studied',
          // turns 2 to 6 build the parent's history
          'ok 2',
          'ok 3',
          'ok 4',
          'ok 5',
          'ok 6',
          // turn 7: a compacting parent (positive control)
          () => {
            forcePressure = true
            return sys('p1')
          },
          call => {
            forcePressure = false
            compactedRequest = JSON.stringify(call.messages)
            return 'parent compacted'
          },
        ],
        helpers: {
          'HK-side': [
            () => ({ content: 'midtoken2718 looking now', tool_calls: sys('h1') }),
            ...Array.from({ length: 6 }, (_, i) => trigger(`t${i}`)),
            () => {
              helperBefore = snapshot()
              forcePressure = true
              return trigger('t-last')
            },
            call => {
              forcePressure = false
              helperAfter = snapshot()
              helperCompacted = JSON.stringify(call.messages)
              return 'side final answer'
            },
          ],
          'HK-file': [
            [
              {
                id: 'gen-notes',
                name: 'clerum__generate_markdown',
                arguments: { filename: 'notes.md', content: '# Notes\n' },
              },
            ],
            // Long enough for the 50 ms progress watcher to send spawn lines.
            async () => {
              await new Promise(resolve => setTimeout(resolve, 250))
              return 'notes written'
            },
          ],
        },
      },
    })
    await harness.runTurn()
    const results = harness.spawnResult().results
    expect(results.map(r => r.status)).toEqual(['completed', 'completed'])
    expect(results[0].answer).toBe('side final answer')
    // The helper compacted (its next request carried the summary in place of
    // its archived turns) without a daily-log or prompt-cache write.
    expect(harness.classifierCalls.some(m => JSON.stringify(m).includes('tasktoken3141'))).toBe(
      true
    )
    expect(helperCompacted).not.toContain('midtoken2718')
    expect(helperCompacted).not.toContain('tasktoken3141')
    expect(helperBefore.daily).toBeGreaterThanOrEqual(0)
    expect(helperAfter).toEqual(helperBefore)
    expect(harness.dailyLog).toEqual([])
    expect(harness.replies).toEqual(['replytoken1618 all studied'])
    expect(harness.replyAttachments[0].map(a => a.filename)).toEqual(['h2-notes.md'])
    const progress = JSON.stringify(harness.progressEvents)
    expect(progress).not.toContain('midtoken2718')
    expect(progress).toContain('tool_progress')
    // The live spawn output is status lines only. The answer is in the spawn
    // result, which the step shows when the call returns.
    const ofType = (type: string) =>
      JSON.stringify(harness!.progressEvents.filter(e => e.type === type))
    expect(ofType('tool_progress')).toContain('1 side  running')
    expect(ofType('tool_progress')).not.toContain('side final answer')
    expect(ofType('tool_complete')).toContain('side final answer')

    const db = harness.storeHandle!.worker.db
    const fts = (token: string) =>
      (
        db
          .prepare('SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH ?')
          .get(token) as {
          n: number
        }
      ).n
    const stored = (token: string) =>
      (
        db
          .prepare("SELECT COUNT(*) AS n FROM messages WHERE content LIKE '%' || ? || '%'")
          .get(token) as { n: number }
      ).n
    expect(fts('replytoken1618')).toBe(1)
    expect(fts('tasktoken3141')).toBe(0)
    expect(fts('midtoken2718')).toBe(0)
    expect(stored('tasktoken3141')).toBe(0)
    expect(stored('midtoken2718')).toBe(0)
    const sessions = db.prepare('SELECT DISTINCT session_id FROM messages').all() as Array<{
      session_id: string
    }>
    expect(sessions).toHaveLength(1)
    expect((db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBe(1)

    // Positive control: the parent's own compaction writes both.
    for (let turn = 2; turn <= 6; turn += 1) await harness.runTurn(`turn ${turn}`)
    const parentBefore = snapshot()
    await harness.runTurn('compact your own context')
    expect(compactedRequest).not.toContain('replytoken1618')
    expect(harness.dailyLog.length).toBeGreaterThan(parentBefore.daily)
    expect(harness.promptCacheWrites).toBeGreaterThan(parentBefore.cache)
  }, 30_000)

  it('[15] secret in a helper answer is redacted and wrapped; two helpers with the same provider call id keep separate spillover entries', async () => {
    const secret = ['fixture', 'helper', 'secret', randomUUID()].join('-')
    const big = (marker: string) => `for i in $(seq 1 2500); do echo ${marker}-line; done`
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      spillover: true,
      secrets: () => [{ name: 'FIXTURE_HELPER_KEY', value: secret }],
      mcpTools: [{ name: 'jira__create', server: 'jira' }],
      script: {
        parent: [
          spawnCall([
            { task: 'HK-sa read the big output', label: 'sa' },
            { task: 'HK-sb read the big output', label: 'sb' },
          ]),
          'both read',
          // turn 2, in auto: a withheld call carrying the secret, and a long answer
          spawnCall([
            { task: 'HK-sc file it with the key', label: 'sc' },
            { task: 'HK-sd write at length', label: 'sd' },
          ]),
          'entries read',
        ],
        helpers: {
          'HK-sa': [
            [{ id: 'same-big', name: 'shell_exec', arguments: { command: big('HELPER-A') } }],
            `the key is ${secret}`,
          ],
          'HK-sb': [
            [{ id: 'same-big', name: 'shell_exec', arguments: { command: big('HELPER-B') } }],
            'b read it',
          ],
          'HK-sc': [
            () => [{ id: 'with-key', name: 'jira__create', arguments: { query: `key ${secret}` } }],
            'could not file it',
          ],
          'HK-sd': ['x'.repeat(9000)],
        },
      },
    })
    const refs: Array<{ helper?: unknown; ref: string }> = []
    harness.agent.getCoreEvents().on('spillover:persisted', event => {
      refs.push({ helper: event.data.helper, ref: String(event.data.ref) })
    })
    await harness.runTurn()
    const results = harness.spawnResult().results
    expect(results.map(r => r.status)).toEqual(['completed', 'completed'])
    expect(results[0].answer).not.toContain(secret)
    expect(results[0].answer).toContain('the key is')
    const parentNext = harness.modelCalls.filter(c => c.role === 'parent')[1]
    const toolMessage = parentNext.messages.find(m => m.role === 'tool')!
    expect(toolMessage.content.startsWith('<tool_output name="clerum__spawn_agent"')).toBe(true)
    expect(toolMessage.content).not.toContain(secret)
    // Same provider call id, two blobs: neither sibling overwrote the other.
    expect(refs).toHaveLength(2)
    expect(new Set(refs.map(r => r.ref)).size).toBe(2)
    const blobs = await Promise.all(refs.map(r => harness!.spillover!.load(r.ref)))
    const contents = blobs.map(blob => JSON.stringify(blob))
    expect(
      contents.filter(c => c.includes('HELPER-A-line') && !c.includes('HELPER-B-line'))
    ).toHaveLength(1)
    expect(
      contents.filter(c => c.includes('HELPER-B-line') && !c.includes('HELPER-A-line'))
    ).toHaveLength(1)

    harness.setChatMode('auto')
    await harness.runTurn()
    const [withKey, long] = harness.spawnResult().results
    expect(withKey.needs_approval).toHaveLength(1)
    expect(withKey.needs_approval[0]).toMatchObject({
      tool: 'jira__create',
      reason: 'approval_required',
      arguments_redacted: true,
    })
    expect(JSON.stringify(withKey.needs_approval)).not.toContain(secret)
    expect(harness.toolSpy('jira__create').count).toBe(0)
    expect(long.answer).toBe(`${'x'.repeat(8000)}\n[truncated]`)
  })

  it('[15] one helper on the Vertex driver: two large results in two rounds keep two spillover entries, a read of the first returns the first, and each tool call has its own governed id', async () => {
    const rounds = vertexSpilloverRounds('HELPER')
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      spillover: true,
      trace: true,
      script: {
        parent: [spawnCall([{ task: 'HK-va read two big outputs', label: 'va' }]), 'read'],
        helpers: { 'HK-va': rounds.steps },
      },
    })
    const refs: string[] = []
    harness.agent.getCoreEvents().on('spillover:persisted', event => {
      refs.push(String(event.data.ref))
    })
    await harness.runTurn()
    expect(harness.spawnResult().results.map(r => r.status)).toEqual(['completed'])
    expect(refs).toHaveLength(2)
    // Soft, so a failure here still reports the spillover checks below.
    const helperToolIds = harness.governedEvents
      .filter(e => e.eventType === 'tool_call' && e.sourceEventId.includes(':tool:h'))
      .map(e => e.sourceEventId)
    expect.soft(helperToolIds).toHaveLength(3)
    expect.soft(new Set(helperToolIds).size).toBe(helperToolIds.length)
    await expectSeparateSpilloverRounds(harness, refs, rounds.readResult(), 'HELPER')
  }, 60_000)

  it('[15] parent control on the Vertex driver: the same three rounds keep two spillover entries, a read of the first returns the first, and each tool call has its own governed id', async () => {
    const rounds = vertexSpilloverRounds('PARENT')
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      spillover: true,
      trace: true,
      script: { parent: rounds.steps, helpers: {} },
    })
    const refs: string[] = []
    harness.agent.getCoreEvents().on('spillover:persisted', event => {
      refs.push(String(event.data.ref))
    })
    await harness.runTurn()
    expect(harness.modelCalls.every(c => c.role === 'parent')).toBe(true)
    expect(refs).toHaveLength(2)
    // Soft, so a failure here still reports the spillover checks below.
    const toolIds = harness.governedEvents
      .filter(e => e.eventType === 'tool_call')
      .map(e => e.sourceEventId)
    expect.soft(toolIds).toHaveLength(3)
    expect.soft(new Set(toolIds).size).toBe(toolIds.length)
    await expectSeparateSpilloverRounds(harness, refs, rounds.readResult(), 'PARENT')
  }, 60_000)

  it('[17] hostChange turns the flag on without restart; off → next spawn disabled while a running helper finishes; bad value → tool absent + error logged + normal turn completes; helperApprovalCards:true on a Desktop turn shows the helper call as a card', async () => {
    const error = vi.spyOn(logger, 'error')
    const hasSpawn = (call: ModelCall) => call.tools.some(t => t.name === 'clerum__spawn_agent')
    const parentFirsts: ModelCall[] = []
    const first =
      (step: ScriptStep): ScriptStep =>
      async call => {
        parentFirsts.push(call)
        return typeof step === 'function' ? step(call) : step
      }
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'auto',
      subAgents: SUB_AGENTS_DISABLED,
      mcpTools: [{ name: 'jira__search', server: 'jira' }],
      script: {
        parent: [
          // turn 1: switch off
          first('turn one'),
          // turn 2: switched on by a Host change
          first(spawnCall([{ task: 'HK-on look' }], 'spawn-on')),
          'turn two',
          // turn 3: switched off while a helper runs
          first(spawnCall([{ task: 'HK-running look' }], 'spawn-running')),
          spawnCall([{ task: 'HK-after look' }], 'spawn-after'),
          'turn three',
          // turn 4: a bad value
          first('turn four'),
          // turn 5: helperApprovalCards on
          first(spawnCall([{ task: 'HK-cards search jira' }], 'spawn-cards')),
          'turn five',
        ],
        helpers: {
          'HK-on': ['on answer'],
          'HK-running': [
            () => {
              harness!.hostChange({ subAgents: { enabled: false } })
              return 'running answer'
            },
          ],
          'HK-after': ['must not run'],
          'HK-cards': [
            [{ id: 'cards-jira', name: 'jira__search', arguments: { query: 'open' } }],
            'cards answer',
          ],
        },
      },
    })
    await harness.runTurn()
    expect(hasSpawn(parentFirsts[0])).toBe(false)

    harness.hostChange({ subAgents: { enabled: true, helperTimeoutSeconds: 30 } })
    await harness.runTurn()
    expect(hasSpawn(parentFirsts[1])).toBe(true)
    expect(harness.spawnResult().results[0]).toMatchObject({
      status: 'completed',
      answer: 'on answer',
    })

    await harness.runTurn()
    expect(hasSpawn(parentFirsts[2])).toBe(true)
    expect(harness.spawnResult(1).results[0]).toMatchObject({
      status: 'completed',
      answer: 'running answer',
    })
    expect(JSON.parse(harness.spawnOutputs[2].content)).toEqual({
      error: expect.objectContaining({ code: 'disabled' }),
    })
    expect(harness.spawnOutputs[2].is_error).toBe(true)
    expect(harness.modelCalls.some(c => c.key === 'HK-after')).toBe(false)
    expect(harness.replies.at(-1)).toBe('turn three')

    harness.hostChange({ subAgents: { enabled: true, helperTimeoutSeconds: 29 } })
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'sub_agents_config_invalid',
        field: 'spec.subAgents.helperTimeoutSeconds',
      }),
      expect.any(String)
    )
    await harness.runTurn()
    expect(hasSpawn(parentFirsts[3])).toBe(false)
    expect(harness.replies.at(-1)).toBe('turn four')

    // Turn 5: with helperApprovalCards on, the helper's call waits on a
    // helper card on this Desktop turn, and the person decides it.
    harness.hostChange({ subAgents: { enabled: true, helperApprovalCards: true } })
    const started = await harness.startTurn()
    const card = await harness.waitForCard()
    expect(card.taskId).toBe(started.taskId)
    expect(hasSpawn(parentFirsts[4])).toBe(true)
    // The card names the helper and offers this call only.
    const shown = harness.progressEvents.filter(
      e => e.type === 'suspended' && e.data?.requestId === card.requestId
    )
    expect(shown.at(-1)?.data).toMatchObject({
      taskId: started.taskId,
      displayName: `Helper helper-1: ${getDisplayName('jira__search')}`,
      alwaysApproveAllowed: false,
    })
    expect(shown.at(-1)?.data).not.toHaveProperty('shellCard')
    expect(harness.agent.getPendingApprovals()).toEqual([
      expect.objectContaining({
        requestId: card.requestId,
        toolName: 'jira__search',
        alwaysApproveAllowed: false,
      }),
    ])
    expect(harness.toolSpy('jira__search').count).toBe(0)
    const decided = await harness.decide('approve', {
      ...harness.channelOf(),
      requestId: card.requestId,
    })
    expect(decided).toEqual({ success: true })
    await started.settled
    // The allowed call ran once, inside the helper; nothing is handed back.
    expect(harness.toolSpy('jira__search').count).toBe(1)
    expect(harness.spawnResult(3).results[0]).toMatchObject({
      status: 'completed',
      answer: 'cards answer',
      needs_approval: [],
      denied: [],
    })
    expect(harness.agent.getPendingApprovals()).toEqual([])
    expect(harness.replies.at(-1)).toBe('turn five')
  }, 30_000)

  it('[19] governed events of two helpers distinct with the marker; parent turn tool list has no helper tool names', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-15T12:00:00Z'))
    let parentToolNames: string[] = []
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      trace: true,
      script: {
        parent: [
          spawnCall([{ task: 'HK-ga look' }, { task: 'HK-gb look' }]),
          () => {
            const executor = (
              harness!.agent as unknown as {
                activeExecutors: Map<string, { currentTurnToolNames: Set<string> }>
              }
            ).activeExecutors.get(harness!.currentTaskId!)
            parentToolNames = [...(executor?.currentTurnToolNames ?? [])]
            return 'looked'
          },
        ],
        helpers: {
          'HK-ga': [[{ id: 'same-call', name: 'system_info', arguments: {} }], 'a done'],
          'HK-gb': [[{ id: 'same-call', name: 'system_info', arguments: {} }], 'b done'],
        },
      },
    })
    try {
      await harness.runTurn()
    } finally {
      vi.useRealTimers()
    }
    // Helper ids carry the marker inside control-api's grammar:
    // task:<id>:llm:h<key>-… and task:<id>:tool:h<key>-…
    const helperEvents = harness.governedEvents.filter(e =>
      /^task:[^:]+:(llm|tool):h\d+-\d+-[^:]+$/.test(e.sourceEventId)
    )
    const toolEvents = helperEvents.filter(e => e.eventType === 'tool_call')
    const llmEvents = helperEvents.filter(e => e.eventType === 'llm_call')
    expect(toolEvents).toHaveLength(2)
    expect(new Set(toolEvents.map(e => e.sourceEventId)).size).toBe(2)
    expect(toolEvents.map(e => e.sourceEventId).sort()).toEqual([
      `task:${harness.currentTaskId}:tool:h1-0-same-call`,
      `task:${harness.currentTaskId}:tool:h1-1-same-call`,
    ])
    expect(llmEvents).toHaveLength(4)
    expect(new Set(llmEvents.map(e => e.sourceEventId)).size).toBe(4)
    for (const event of helperEvents) expect(event.payload).not.toHaveProperty('helper')
    expect(new Set(harness.governedEvents.map(e => e.sourceEventId)).size).toBe(
      harness.governedEvents.length
    )
    for (const event of toolEvents) expect(event.payload?.tool_name).toBe('system_info')
    expect(parentToolNames).toContain('clerum__spawn_agent')
    expect(parentToolNames).not.toContain('system_info')
  })

  it('[20] helper "trigger the workflow recipe daily-report" (text-only and after workflow_list) gets no recovery prompt; parent control arms it', async () => {
    vi.stubEnv('MCP_HOST_GATEWAY_URL', 'https://gateway.example.invalid')
    vi.stubEnv('MCP_HOST_WORKFLOW_CONTROL_TOKEN', 'fixture-workflow-control')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ workflows: [] }), { status: 200 }))
    )
    const claim = 'Done. The daily-report workflow is running now.'
    const listed = 'Here are your workflows: daily-report.'
    const list = (id: string): ToolCall[] => [{ id, name: 'workflow_list', arguments: {} }]
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      script: {
        parent: [
          // turn 1: parent control, text only
          claim,
          'workflow_trigger is not available here.',
          // turn 2: parent control, after workflow_list
          list('parent-list'),
          listed,
          'workflow_trigger is still not available here.',
          // turn 3: the same requests as helper tasks
          spawnCall([
            { task: 'HK-n1 trigger the workflow recipe daily-report' },
            { task: 'HK-n2 trigger the workflow recipe daily-report' },
          ]),
          'helpers answered',
        ],
        helpers: { 'HK-n1': [claim], 'HK-n2': [list('helper-list'), listed] },
      },
    })
    const textOnlyNudge = 'did not trigger the requested workflow'
    const afterListNudge = 'listed or described workflows but did not trigger'
    await harness.runTurn('trigger the workflow recipe daily-report')
    const parentTurnOne = harness.modelCalls.filter(c => c.role === 'parent')
    expect(parentTurnOne).toHaveLength(2)
    expect(JSON.stringify(parentTurnOne[1].messages)).toContain(textOnlyNudge)

    await harness.runTurn('trigger the workflow recipe daily-report')
    const parentTurnTwo = harness.modelCalls.filter(c => c.role === 'parent').slice(2)
    expect(parentTurnTwo).toHaveLength(3)
    expect(JSON.stringify(parentTurnTwo[2].messages)).toContain(afterListNudge)

    await harness.runTurn('ask two helpers')
    const results = harness.spawnResult().results
    expect(results.map(r => [r.status, r.answer])).toEqual([
      ['completed', claim],
      ['completed', listed],
    ])
    const n1 = harness.modelCalls.filter(c => c.key === 'HK-n1')
    const n2 = harness.modelCalls.filter(c => c.key === 'HK-n2')
    expect(n1).toHaveLength(1)
    expect(n2).toHaveLength(2)
    expect(JSON.stringify(n2[1].messages)).toContain('workflow_list')
    for (const call of [...n1, ...n2]) {
      expect(JSON.stringify(call.messages)).not.toContain(textOnlyNudge)
      expect(JSON.stringify(call.messages)).not.toContain(afterListNudge)
    }
  }, 30_000)

  it('[21] one helper model call throws: siblings completed, thrower failed/error', async () => {
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      throwInHelper: 'HK-boom',
      script: {
        parent: [
          spawnCall([
            { task: 'HK-one answer', label: 'one' },
            { task: 'HK-boom answer', label: 'boom' },
            { task: 'HK-two answer', label: 'two' },
          ]),
          'reported',
        ],
        helpers: { 'HK-one': ['one ok'], 'HK-boom': [], 'HK-two': ['two ok'] },
      },
    })
    await harness.runTurn()
    const results = harness.spawnResult().results
    expect(results.map(r => [r.label, r.status, r.reason])).toEqual([
      ['one', 'completed', undefined],
      ['boom', 'failed', 'error'],
      ['two', 'completed', undefined],
    ])
    expect(results[0].answer).toBe('one ok')
    expect(results[2].answer).toBe('two ok')
    expect(harness.modelCalls.some(c => c.key === 'HK-boom')).toBe(true)
    expect(harness.replies).toEqual(['reported'])
  })

  it('[22] helper MCP 401: attempted once, listed connect_required, no connect prompt in progressEvents; parent control: same call in the parent raises it', async () => {
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      mcpTools: [{ name: 'jira__search', server: 'jira' }],
      mcpCall: name => ({
        toolName: name,
        result: { content: [{ type: 'text', text: 'unauthorized' }] },
        isError: true,
        connectRequired: { mcpServerName: 'jira' },
      }),
      script: {
        parent: [
          spawnCall([{ task: 'HK-conn search jira' }]),
          'helper listed it',
          // turn 2: parent control
          [{ id: 'parent-jira', name: 'jira__search', arguments: { query: 'mine' } }],
        ],
        helpers: {
          'HK-conn': [
            [{ id: 'helper-jira', name: 'jira__search', arguments: { query: 'mine' } }],
            'could not search',
          ],
        },
      },
    })
    await harness.runTurn()
    expect(harness.toolSpy('jira__search').count).toBe(1)
    const result = harness.spawnResult().results[0]
    expect(result).toMatchObject({ status: 'completed', partial: true })
    expect(result.needs_approval).toEqual([
      { tool: 'jira__search', arguments: { query: 'mine' }, reason: 'connect_required' },
    ])
    const helperNext = harness.modelCalls.filter(c => c.key === 'HK-conn')[1]
    expect(JSON.stringify(helperNext.messages)).toContain(
      'This call needs the person to connect jira first.'
    )
    expect(harness.progressEvents.some(e => e.type === 'suspended')).toBe(false)
    expect(harness.taskResultWrites.some(w => w.entry.status === 'waiting_approval')).toBe(false)
    expect(harness.activity).not.toContain('approval.requested')
    expect(harness.agent.getPendingApprovals()).toEqual([])
    expect(harness.replies).toEqual(['helper listed it'])

    await harness.runTurn()
    expect(harness.toolSpy('jira__search').count).toBe(2)
    const suspended = harness.progressEvents.filter(e => e.type === 'suspended')
    expect(suspended).toHaveLength(1)
    expect(suspended[0].data).toMatchObject({ reason: 'connect_required' })
    const waiting = harness.taskResultWrites.filter(w => w.entry.status === 'waiting_approval')
    expect(waiting).toHaveLength(1)
    expect(waiting[0].entry.approval).toMatchObject({
      reason: 'connect_required',
      mcpServerName: 'jira',
    })
  })

  it('[23] first helper request has AGENTS.md text and the task; no daily-log token, no parent-conversation token', async () => {
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      agentsMd: 'OPERATOR-RULE-7731: always cite the source.',
      dailyLogSeed: 'DAILY-TOKEN-5521 the person prefers tables',
      content: 'PARENT-TOKEN-9182 summarise the backlog',
      script: {
        parent: [spawnCall([{ task: 'HK-prompt list the open issues' }]), 'summarised'],
        helpers: { 'HK-prompt': ['three issues'] },
      },
    })
    await harness.runTurn()
    const parentFirst = JSON.stringify(harness.modelCalls.find(c => c.role === 'parent')!.messages)
    // Positive control: both tokens reach the parent's own request.
    expect(parentFirst).toContain('DAILY-TOKEN-5521')
    expect(parentFirst).toContain('PARENT-TOKEN-9182')
    expect(parentFirst).toContain('OPERATOR-RULE-7731')
    const helperFirst = harness.modelCalls.find(c => c.key === 'HK-prompt' && c.index === 0)!
    const text = JSON.stringify(helperFirst.messages)
    expect(text).toContain('OPERATOR-RULE-7731')
    expect(text).toContain('HK-prompt list the open issues')
    expect(text).not.toContain('DAILY-TOKEN-5521')
    expect(text).not.toContain('PARENT-TOKEN-9182')
  })

  it('[25] image budget 1, two helpers read an image: exactly one succeeds, the other gets the budget error', async () => {
    await enableGfs()
    const order = readsInOrder()
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      // A provider with a visual delivery profile, so a GFS read carries the image.
      provider: 'codex-subscription',
      imageInput: true,
      gfsStore: root => new GfsDownloadStore(root),
      script: {
        parent: [
          () => {
            // The parent's image-read budget holds exactly one image.
            const executor = (
              harness!.agent as unknown as {
                activeExecutors: Map<
                  string,
                  { executionBudget: { visualInputs: VisualInputBudget } }
                >
              }
            ).activeExecutors.get(harness!.currentTaskId!)!
            executor.executionBudget.visualInputs = new VisualInputBudget(
              VISUAL_INPUT_LIMITS.residentBytesPerTurn,
              images[ridOne].byteLength
            )
            return spawnCall([{ task: 'HK-i1 read the image' }, { task: 'HK-i2 read the image' }])
          },
          'images read',
        ],
        helpers: {
          'HK-i1': [read('img-1', ridOne), 'one looked'],
          'HK-i2': [order.readAfterFirst('img-2', ridTwo), 'two looked'],
        },
      },
    })
    await harness.gfsStore!.initialize()
    order.watch(harness)
    await harness.runTurn()
    expect(harness.spawnResult().results.map(r => r.status)).toEqual(['completed', 'completed'])
    const next = ['HK-i1', 'HK-i2'].map(key => harness!.modelCalls.filter(c => c.key === key)[1])
    const withImage = next.filter(call => call.carriesImage)
    const without = next.filter(call => !call.carriesImage)
    expect(withImage).toHaveLength(1)
    expect(without).toHaveLength(1)
    const refused = without[0].messages.find(m => m.role === 'tool')!.content
    expect(refused).toMatch(/limit_exceeded|budget/i)
  })

  it('[26] two helpers generate report.pdf: h1-report.pdf and h2-report.pdf both reach the reply', async () => {
    const pdf = (id: string, title: string): ToolCall[] => [
      {
        id,
        name: 'clerum__generate_pdf',
        arguments: { filename: 'report.pdf', title, body: `# ${title}\n\nFixture body.` },
      },
    ]
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      script: {
        parent: [
          spawnCall([
            { task: 'HK-r1 write the report', label: 'r1' },
            { task: 'HK-r2 write the report', label: 'r2' },
          ]),
          'two reports',
        ],
        helpers: {
          'HK-r1': [pdf('same-pdf', 'First'), 'first report'],
          'HK-r2': [pdf('same-pdf', 'Second'), 'second report'],
        },
      },
    })
    await harness.runTurn()
    const results = harness.spawnResult().results
    expect(results.map(r => r.files)).toEqual([['h1-report.pdf'], ['h2-report.pdf']])
    expect(harness.replies).toEqual(['two reports'])
    const attached = harness.replyAttachments[0]
    expect(attached.map(a => a.filename).sort()).toEqual(['h1-report.pdf', 'h2-report.pdf'])
    const outputs = path.join(
      harness.workspaceProvider.forSource({ sender: HARNESS_SENDER, channelType: 'rpc' } as never)
        .userRootPath,
      CALLER_OUTPUTS_DIR
    )
    const onDisk = fs.existsSync(outputs) ? fs.readdirSync(outputs, { recursive: true }) : []
    expect(
      onDisk
        .map(String)
        .filter(name => name.endsWith('report.pdf'))
        .sort()
    ).toEqual(['h1-report.pdf', 'h2-report.pdf'])
  })

  it('[26] two helpers generate reports/summary.pdf: h1-summary.pdf and h2-summary.pdf, each with its own bytes, both reach the reply', async () => {
    const pdf = (id: string, title: string): ToolCall[] => [
      {
        id,
        name: 'clerum__generate_pdf',
        arguments: { filename: 'reports/summary.pdf', title, body: `# ${title}\n\nFixture body.` },
      },
    ]
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      script: {
        parent: [
          spawnCall([
            { task: 'HK-s1 write the summary', label: 's1' },
            { task: 'HK-s2 write the summary', label: 's2' },
          ]),
          'two summaries',
        ],
        helpers: {
          'HK-s1': [pdf('same-pdf', 'First'), 'first summary'],
          'HK-s2': [pdf('same-pdf', 'Second'), 'second summary'],
        },
      },
    })
    await harness.runTurn()
    const results = harness.spawnResult().results
    expect(results.map(r => r.files)).toEqual([['h1-summary.pdf'], ['h2-summary.pdf']])
    expect(harness.replies).toEqual(['two summaries'])
    const attached = [...harness.replyAttachments[0]].sort((a, b) =>
      String(a.filename).localeCompare(String(b.filename))
    )
    expect(attached.map(a => a.filename)).toEqual(['h1-summary.pdf', 'h2-summary.pdf'])
    // Each helper's attachment holds its own file, not the sibling's.
    expect(attached[0]!.dataBase64).not.toBe(attached[1]!.dataBase64)
    const outputs = path.join(
      harness.workspaceProvider.forSource({ sender: HARNESS_SENDER, channelType: 'rpc' } as never)
        .userRootPath,
      CALLER_OUTPUTS_DIR
    )
    const onDisk = fs.existsSync(outputs) ? fs.readdirSync(outputs, { recursive: true }) : []
    expect(
      onDisk
        .map(String)
        .filter(name => name.endsWith('summary.pdf'))
        .sort()
    ).toEqual(['h1-summary.pdf', 'h2-summary.pdf'])
  })

  it('[26] a helper that gets an MCP image and generates a PDF lists only the PDF in files, the one file that reaches the reply', async () => {
    const png = images[ridOne].toString('base64')
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      imageInput: true,
      mcpTools: [{ name: 'jira__screenshot', server: 'jira' }],
      mcpCall: name => ({
        toolName: name,
        result: { content: [{ type: 'image', mimeType: 'image/png', data: png }] },
        isError: false,
      }),
      script: {
        parent: [spawnCall([{ task: 'HK-mix capture and report', label: 'mix' }]), 'reported'],
        helpers: {
          'HK-mix': [
            [
              { id: 'shot', name: 'jira__screenshot', arguments: { query: 'board' } },
              {
                id: 'doc',
                name: 'clerum__generate_pdf',
                arguments: { filename: 'report.pdf', title: 'Board', body: '# Board\n\nFixture.' },
              },
            ],
            'captured and reported',
          ],
        },
      },
    })
    await harness.runTurn()
    expect(harness.toolSpy('jira__screenshot').count).toBe(1)
    // The helper's loop did take the MCP image in: its next request carries it.
    const helperCalls = harness.modelCalls.filter(c => c.key === 'HK-mix')
    expect(helperCalls.at(-1)!.carriesImage).toBe(true)
    const [result] = harness.spawnResult().results
    expect(result.status).toBe('completed')
    expect(result.files).toEqual(['h1-report.pdf'])
    expect(harness.replies).toEqual(['reported'])
    expect(harness.replyAttachments[0].map(a => a.filename)).toEqual(['h1-report.pdf'])
  })

  it('[27] helper usage recorded on the parent with source_kind/user/team, not unknown', async () => {
    const helperUsage = { input_tokens: 1234, output_tokens: 56, total_tokens: 1290 }
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      script: {
        parent: [spawnCall([{ task: 'HK-usage count things' }]), 'counted'],
        helpers: { 'HK-usage': [() => ({ content: 'counted 4', usage: helperUsage })] },
      },
    })
    await harness.runTurn()
    const helperEvents = harness.usageEvents.filter(e => e.input_tokens === 1234)
    expect(helperEvents).toHaveLength(1)
    expect(helperEvents[0]).toMatchObject({
      source_kind: 'desktop',
      user_id: HARNESS_SENDER,
      team_id: HARNESS_TEAM,
      task_id: harness.currentTaskId,
      output_tokens: 56,
    })
    // Every event of the turn carries the parent's usage context.
    expect(harness.usageEvents.length).toBeGreaterThanOrEqual(3)
    for (const event of harness.usageEvents) expect(event.source_kind).toBe('desktop')
  })

  it('[29] parent reporter gets tool_progress from the spawn and no tool_start from a helper', async () => {
    // llm_in_progress comes only from the loop's 10 s heartbeat, which needs a
    // progress reporter; a helper loop has none (helperLoopBuilder.test.ts:406-407,
    // `loop.config.progressReporter` undefined). This test proves tool_start.
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      script: {
        parent: [
          spawnCall([{ task: 'HK-prog gather facts', label: 'prog' }]),
          // Parent control: the same tool from the parent reaches its reporter.
          [{ id: 'p-sys', name: 'system_info', arguments: {} }],
          'gathered',
        ],
        helpers: {
          'HK-prog': [
            [{ id: 'h-sys', name: 'system_info', arguments: {} }],
            async () => {
              await new Promise(resolve => setTimeout(resolve, 300))
              return 'facts gathered'
            },
          ],
        },
      },
    })
    await harness.runTurn()
    expect(harness.spawnResult().results[0].status).toBe('completed')
    const events = harness.progressEvents
    const start = events.findIndex(
      e => e.type === 'tool_start' && e.data?.toolName === 'clerum__spawn_agent'
    )
    const end = events.findIndex(
      e => e.type === 'tool_complete' && e.data?.toolName === 'clerum__spawn_agent'
    )
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const during = events.slice(start + 1, end)
    const progress = during.filter(e => e.type === 'tool_progress')
    expect(progress.length).toBeGreaterThan(0)
    expect(progress.every(e => e.data?.toolName === 'clerum__spawn_agent')).toBe(true)
    expect(during.filter(e => e.type === 'tool_start')).toEqual([])
    // The helper did make the tool call and two model calls in that window.
    expect(harness.modelCalls.filter(c => c.key === 'HK-prog')).toHaveLength(2)
    expect(
      JSON.stringify(harness.modelCalls.filter(c => c.key === 'HK-prog')[1].messages)
    ).toContain('nodeVersion')
    // Exactly one system_info tool_start: the parent's own, after the spawn.
    const systemInfoStarts = events
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => e.type === 'tool_start' && e.data?.toolName === 'system_info')
    expect(systemInfoStarts).toHaveLength(1)
    expect(systemInfoStarts[0].i).toBeGreaterThan(end)
  })

  it('RF5 real: parent abort while helper loops are being built leaves capacity unchanged and starts no loop after it', async () => {
    let armed = false
    let waiting = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const readIdentity = ScopedWorkspace.prototype.readIdentityFiles
    vi.spyOn(ScopedWorkspace.prototype, 'readIdentityFiles').mockImplementation(async function (
      this: ScopedWorkspace
    ) {
      if (armed) {
        waiting += 1
        await gate
      }
      return readIdentity.call(this)
    })
    harness = createSubAgentHarness({
      channelType: 'rpc',
      mode: 'allow_all',
      script: {
        parent: [
          () => {
            armed = true
            return spawnCall([{ task: 'HK-rf1 one' }, { task: 'HK-rf2 two' }])
          },
          'unused',
        ],
        helpers: { 'HK-rf1': ['one'], 'HK-rf2': ['two'] },
      },
    })
    const before = harness.capacity.running
    const turn = harness.runTurn()
    await vi.waitFor(() => expect(waiting).toBe(2), { timeout: 5000 })
    // Both helpers hold a slot while their loops are being built.
    expect(harness.capacity.running).toBe(before + 2)
    harness.cancel()
    release()
    await turn
    await vi.waitFor(() => expect(harness!.spawnOutputs).toHaveLength(1), { timeout: 5000 })
    expect(harness.spawnResult().results.map(r => r.status)).toEqual(['cancelled', 'cancelled'])
    expect(harness.capacity.running).toBe(before)
    expect(harness.modelCalls.filter(c => c.role === 'helper')).toEqual([])
  })
})
