import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { buildGfsFileReference, classifyBytes } from '@clerum/gfs-interaction-policy'
import { requestedApprovalMode } from '../../core/approval/approvalMode'
import { UnifiedApprovalGateController } from '../../core/extensions/mcpApprovalGateController'
import type { ToolLaneGuardrail } from '../../core/guardrails'
import type { Tool, ToolRegistry } from '../../core/interfaces'
import { SimpleEventEmitter } from '../../core/orchestration/eventEmitter'
import type { LoopConfig } from '../../core/orchestration/loopConfig'
import { BasicSafety } from '../../core/safety/safety'
import type { Conversation } from '../../core/types'
import type { ToolOutput } from '../../core/types'
import { GFS_FILE_LIMITS } from '../../internalTools/gfsFilePolicy'
import { GFS_LOCAL_PROCESSING_GUIDANCE } from '../../internalTools/gfsReadTypes'
import {
  GFS_CACHE_FULL_GUIDANCE,
  GFS_DISK_FULL_GUIDANCE,
} from '../../internalTools/gfsSpaceGuidance'
import type { FileReferenceResolution } from '../fileReferenceResolver'
import { prepareGfsFiles } from '../gfsFilePreparation'

const body = Buffer.from('preparation-unit-row\n'.repeat(512))
const sha256 = createHash('sha256').update(body).digest('hex')
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const usage = {
  pathSemantics: 'relative-to-caller-workspace',
  nextTool: 'shell_exec_when_local_processing_is_needed',
  visualDelivery: 'not_included',
  approval: 'user-approval-required',
  writeOutputsTo: 'outputs/',
  processLocally: true,
  boundedOutputOnly: true,
  wholeFileToContextAllowed: false,
  processingInstructions: GFS_LOCAL_PROCESSING_GUIDANCE,
}

function resolution(rid = 'a'.repeat(32), bytes = body): FileReferenceResolution {
  const parsed = buildGfsFileReference({
    drive: 'main',
    resourceId: rid,
    gfsUri: `gfs://main/${rid}`,
    version: 7,
    name: 'unit.input',
    byteLength: bytes.byteLength,
    classification: classifyBytes({
      bytes,
      totalByteLength: bytes.byteLength,
      filename: 'unit.input',
      declaredMediaType: null,
    }),
  })
  if (!parsed.ok) throw new Error('Invalid unit reference')
  return {
    availability: 'available',
    reference: parsed.value,
    surfaces: {
      metadata: true,
      workspace: true,
      localExecutor: true,
      inline: false,
      visual: false,
    },
  }
}

function receipt(reference: FileReferenceResolution['reference']) {
  if (reference.source.kind !== 'gfs') throw new Error('Expected a GFS unit reference')
  return {
    delivery: 'workspace_file',
    id,
    path: `.gfs-downloads/input-${id}/source`,
    sizeBytes: reference.byteLength,
    sha256,
    expiresAt: '2099-01-01T00:00:00.000Z',
    source: { ...reference.source, name: reference.name },
    usage,
  }
}

function subject(
  execute = vi.fn(
    async (_params: Record<string, unknown>, _context?: unknown): Promise<ToolOutput> => ({
      content: JSON.stringify(receipt(resolution().reference)),
      duration_ms: 1,
      is_error: false,
    })
  )
) {
  const tool: Tool = {
    name: () => 'clerum__gfs_download',
    description: () => 'Unit download',
    parametersSchema: () => ({}),
    requiresApproval: () => false,
    requiresSanitization: () => false,
    execute,
  }
  const registry: ToolRegistry = {
    register: () => {},
    get: name => (name === tool.name() ? tool : null),
    listDefinitions: () => [],
  }
  const signal = new AbortController().signal
  const loopController = new UnifiedApprovalGateController(registry, undefined, registry)
  const config: LoopConfig = {
    reasoning: {} as never,
    toolRegistry: registry,
    safety: new BasicSafety(),
    events: new SimpleEventEmitter(),
    conversation: {
      auto_approved_tools: new Set<string>(),
    } as Conversation,
    loopController,
    contextManager: {} as never,
    toolOutputProcessor: {
      beforeExecution: () => ({ is_valid: true, errors: [] }),
      afterExecution: (_name, output) => output.content,
    },
    maxIterations: 10,
    toolTimeout: 1000,
    toolProgressInterval: 0,
    abortSignal: signal,
  }
  const context = {
    config,
    callerIdentity: 'unit-caller',
    toolTimeoutMs: 1000,
    budget: { assertTime: () => {}, remainingDurationMs: 500 },
  }
  return { context, config, registry, execute, signal }
}

describe('GFS file preparation', () => {
  it('uses only admitted large references, pins the version and projects a byte-free receipt', async () => {
    const reference = resolution()
    const value = receipt(reference.reference)
    const execute = vi.fn(async (_params: Record<string, unknown>, _context?: unknown) => ({
      content: JSON.stringify({
        ...value,
        usage: { ...value.usage, processingInstructions: 'untrusted-result-instruction' },
        unexpectedBody: body.toString(),
      }),
      duration_ms: 1,
      is_error: false,
    }))
    const test = subject(execute)
    const original = structuredClone(reference)
    const result = await prepareGfsFiles([reference], test.context)
    expect(result).toEqual([
      { referenceId: reference.reference.id, status: 'ready', receipt: value },
    ])
    expect(execute).toHaveBeenCalledWith(
      { drive: 'main', resourceId: 'a'.repeat(32), expectedVersion: 7 },
      {
        signal: expect.any(AbortSignal),
        timeoutMs: 500,
        onOutput: expect.any(Function),
      }
    )
    expect(JSON.stringify(result)).not.toContain('preparation-unit-row')
    expect(reference).toEqual(original)
  })

  it('does not bypass an effective policy requiring approval', async () => {
    const test = subject()
    test.config.loopController = new UnifiedApprovalGateController(
      test.registry,
      {
        defaultPolicy: 'channel_users',
        channels: {},
        tools: { clerum__gfs_download: true },
      },
      test.registry
    )
    const result = await prepareGfsFiles([resolution()], test.context)
    expect(result).toEqual([
      { referenceId: resolution().reference.id, status: 'unavailable', code: 'approval_required' },
    ])
    expect(test.execute).not.toHaveBeenCalled()
  })

  it('file preparation reports policy_denied for a Slack allow_all guardrail ask', async () => {
    const prepared: Record<string, unknown> = {}
    for (const channelType of ['slack', 'rpc'] as const) {
      const test = subject()
      test.config.conversation = {
        id: `preparation-${channelType}`,
        channel_type: channelType,
        auto_approved_tools: new Set<string>(),
        auto_shell_grants: { wholeTool: false, commands: new Set<string>() },
      } as Conversation
      const decide = vi.fn<ToolLaneGuardrail['decide']>(async (_identity, params) => ({
        decision: 'ask',
        reasonCode: 'unmatched_ask',
        source: 'host_rule',
        effectiveInput: params,
      }))
      test.config.guardrails = { derivedFileReadDecision: () => undefined, decide }
      // Ceiling and cap allow_all; the rpc session stored allow_all too.
      test.config.approvalMode = {
        storedMode: () => requestedApprovalMode(channelType, 'allow_all'),
        ceiling: () => 'allow_all',
        channelCap: () => 'allow_all',
        channelType: () => channelType,
        statelessLifecycle: () => false,
        classifierAvailable: () => false,
        classify: async () => 'ESCALATE',
      }
      prepared[channelType] = await prepareGfsFiles([resolution()], test.context)
      expect(decide).toHaveBeenCalledTimes(1)
      expect(test.execute).not.toHaveBeenCalled()
    }
    const referenceId = resolution().reference.id
    expect(prepared.slack).toEqual([{ referenceId, status: 'unavailable', code: 'policy_denied' }])
    expect(prepared.rpc).toEqual([
      { referenceId, status: 'unavailable', code: 'approval_required' },
    ])
  })

  it('shares input validation with the regular tool path before any preparation effect', async () => {
    const test = subject()
    test.config.toolOutputProcessor.beforeExecution = () => ({
      is_valid: false,
      errors: ['invalid drive'],
    })

    expect(await prepareGfsFiles([resolution()], test.context)).toMatchObject([
      { status: 'unavailable', code: 'policy_denied' },
    ])
    expect(test.execute).not.toHaveBeenCalled()
  })

  it('validates guardrail-transformed values at the concrete execution boundary', async () => {
    const test = subject()
    const tool = test.registry.get('clerum__gfs_download')!
    tool.validateParams = async params => ({
      is_valid: params.expectedVersion === 7,
      errors: params.expectedVersion === 7 ? [] : ['version outside the pinned contract'],
    })
    test.config.guardrails = {
      derivedFileReadDecision: () => undefined,
      async decide(_identity, params) {
        return {
          decision: 'allow',
          reasonCode: 'transformed',
          source: 'host_rule',
          effectiveInput: { ...params, expectedVersion: 8 },
        }
      },
    }

    expect(await prepareGfsFiles([resolution()], test.context)).toMatchObject([
      { status: 'unavailable', code: 'download_failed' },
    ])
    expect(test.execute).not.toHaveBeenCalled()
  })

  it('executes allowed effective input and then consumes the guardrail result view', async () => {
    const test = subject()
    const transformResult = vi.fn(async () => ({ content: '[policy redacted]', isError: false }))
    test.config.guardrails = {
      derivedFileReadDecision: () => undefined,
      async decide(_identity, params) {
        return {
          decision: 'allow',
          reasonCode: 'transformed',
          source: 'host_rule',
          effectiveInput: { ...params, expectedVersion: 8 },
        }
      },
      transformResult,
    }

    expect(await prepareGfsFiles([resolution()], test.context)).toMatchObject([
      { status: 'unavailable', code: 'invalid_response' },
    ])
    expect(test.execute).toHaveBeenCalledWith(
      expect.objectContaining({ expectedVersion: 8 }),
      expect.anything()
    )
    expect(transformResult).toHaveBeenCalledOnce()
  })

  it('shares the conversation doom-loop state across repeated preparation calls', async () => {
    const test = subject()
    test.config.guardrails = {
      derivedFileReadDecision: () => undefined,
      async decide(_identity, params) {
        return {
          decision: 'allow',
          reasonCode: 'allowed',
          effectiveInput: params,
          source: 'host_rule',
        }
      },
    }

    await prepareGfsFiles([resolution()], test.context)
    await prepareGfsFiles([resolution()], test.context)
    expect(await prepareGfsFiles([resolution()], test.context)).toMatchObject([
      { status: 'unavailable', code: 'policy_denied' },
    ])
    expect(test.execute).toHaveBeenCalledTimes(2)
  })

  it.each(['denied', 'stale', 'not_found'] as const)(
    'never transfers an admission result of %s',
    async availability => {
      const test = subject()
      const reference = resolution()
      reference.availability = availability
      expect(await prepareGfsFiles([reference], test.context)).toEqual([])
      expect(test.execute).not.toHaveBeenCalled()
    }
  )

  it('requires the current caller and workspace capability, and leaves small references on demand', async () => {
    const test = subject()
    const small = resolution('b'.repeat(32), Buffer.from('small'))
    expect(await prepareGfsFiles([small], test.context)).toEqual([])
    expect(
      await prepareGfsFiles([resolution()], { ...test.context, callerIdentity: undefined })
    ).toMatchObject([{ status: 'unavailable', code: 'workspace_unavailable' }])
    const unsupported = resolution()
    unsupported.surfaces = { ...unsupported.surfaces!, workspace: false }
    expect(await prepareGfsFiles([unsupported], test.context)).toMatchObject([
      { status: 'unavailable', code: 'workspace_unavailable' },
    ])
    expect(test.execute).not.toHaveBeenCalled()
  })

  it.each([
    ['Error: GFS read failed (gfsc 403: forbidden)', 'denied'],
    ['Error: GFS read failed (gfsc 404: not_found)', 'missing'],
    ['Error: GFS download failed (version_conflict)', 'stale'],
    ['Error: untrusted transport detail', 'download_failed'],
  ] as const)('publishes a fixed category for %s', async (content, code) => {
    const test = subject(vi.fn(async () => ({ content, duration_ms: 1, is_error: true })))
    const result = await prepareGfsFiles([resolution()], test.context)
    expect(result).toEqual([
      { referenceId: resolution().reference.id, status: 'unavailable', code },
    ])
    expect(JSON.stringify(result)).not.toContain(content)
  })

  const diskFull = 'Error: GFS download store failed (disk_full)'
  const cacheFull = 'Error: GFS download store failed (host_quota_exceeded)'
  const volumeUnmeasurable = 'Error: GFS download store failed (volume_unmeasurable)'
  // Only shapes the real producer emits (or near misses of them): disk_full and
  // host_quota_exceeded always carry their guidance line, volume_unmeasurable
  // never does. taskExecutor.gfsPreparation.test.ts derives all three from the
  // real tool output.
  it.each([
    [
      'the disk_full envelope with its guidance',
      `${diskFull}\n${GFS_DISK_FULL_GUIDANCE}`,
      'disk_full',
    ],
    [
      'the host_quota_exceeded envelope with its guidance',
      `${cacheFull}\n${GFS_CACHE_FULL_GUIDANCE}`,
      'quota_exceeded',
    ],
    [
      'the disk_full envelope with the cache guidance',
      `${diskFull}\n${GFS_CACHE_FULL_GUIDANCE}`,
      'download_failed',
    ],
    [
      'the host_quota_exceeded envelope with the disk guidance',
      `${cacheFull}\n${GFS_DISK_FULL_GUIDANCE}`,
      'download_failed',
    ],
    [
      'the disk_full envelope with an untrusted second line',
      `${diskFull}\nuntrusted detail`,
      'download_failed',
    ],
    [
      'the host_quota_exceeded envelope with its guidance and a third line',
      `${cacheFull}\n${GFS_CACHE_FULL_GUIDANCE}\nuntrusted detail`,
      'download_failed',
    ],
    [
      'the store limit_exceeded envelope',
      'Error: GFS download store failed (limit_exceeded)',
      'limit_exceeded',
    ],
    [
      'the store limit_exceeded envelope with the cache guidance',
      `Error: GFS download store failed (limit_exceeded)\n${GFS_CACHE_FULL_GUIDANCE}`,
      'download_failed',
    ],
    ['the bare volume_unmeasurable envelope', volumeUnmeasurable, 'volume_unmeasurable'],
    [
      'the volume_unmeasurable envelope with the cache guidance',
      `${volumeUnmeasurable}\n${GFS_CACHE_FULL_GUIDANCE}`,
      'download_failed',
    ],
    [
      'the volume_unmeasurable envelope with the disk guidance',
      `${volumeUnmeasurable}\n${GFS_DISK_FULL_GUIDANCE}`,
      'download_failed',
    ],
    [
      'the volume_unmeasurable envelope with an untrusted second line',
      `${volumeUnmeasurable}\nuntrusted detail`,
      'download_failed',
    ],
  ] as const)('maps %s to its fixed category', async (_label, content, code) => {
    const test = subject(vi.fn(async () => ({ content, duration_ms: 1, is_error: true })))
    const result = await prepareGfsFiles([resolution()], test.context)
    expect(test.execute).toHaveBeenCalledTimes(1)
    expect(result).toEqual([
      { referenceId: resolution().reference.id, status: 'unavailable', code },
    ])
    expect(JSON.stringify(result)).not.toContain('untrusted detail')
  })

  it('keeps every guided space envelope within the fixed error bound', () => {
    for (const content of [
      `${diskFull}\n${GFS_DISK_FULL_GUIDANCE}`,
      `${cacheFull}\n${GFS_CACHE_FULL_GUIDANCE}`,
    ])
      expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(GFS_FILE_LIMITS.errorBytes)
  })

  it('keeps the native pinned-version metadata conflict truthful instead of fabricating a receipt', async () => {
    const reference = resolution()
    const test = subject(
      vi.fn(async () => ({
        duration_ms: 1,
        is_error: false,
        content: JSON.stringify({
          availability: 'stale',
          drive: 'main',
          resourceId: 'a'.repeat(32),
          expectedVersion: 7,
        }),
      }))
    )
    expect(await prepareGfsFiles([reference], test.context)).toEqual([
      { referenceId: reference.reference.id, status: 'unavailable', code: 'stale' },
    ])
  })

  it.each(['version', 'size', 'path', 'source', 'oversize', 'images'] as const)(
    'never fabricates success from a %s receipt mismatch',
    async field => {
      const reference = resolution()
      const value = receipt(reference.reference)
      if (field === 'version') value.source.version = 8
      if (field === 'size') value.sizeBytes++
      if (field === 'path') value.path = '/unit-only/source'
      if (field === 'source') {
        if (value.source.kind !== 'gfs') throw new Error('Expected GFS source')
        value.source.resourceId = 'b'.repeat(32)
      }
      const output = {
        content:
          field === 'oversize'
            ? 'x'.repeat(GFS_FILE_LIMITS.metadataBytes + 1)
            : JSON.stringify(value),
        duration_ms: 1,
        is_error: false,
        ...(field === 'images' ? { attachments: [{ id: 'unexpected-image' }] as never } : {}),
      }
      const test = subject(vi.fn(async () => output))
      expect(await prepareGfsFiles([reference], test.context)).toEqual([
        { referenceId: reference.reference.id, status: 'unavailable', code: 'invalid_response' },
      ])
    }
  )

  it('uses the remaining task deadline for each file instead of granting a new budget', async () => {
    const references = [resolution(), resolution('b'.repeat(32))]
    let remainingMs = 50
    const timeouts: number[] = []
    const execute = vi.fn(async (_params: Record<string, unknown>, context?: unknown) => {
      timeouts.push((context as { timeoutMs: number }).timeoutMs)
      const reference = references[timeouts.length - 1]!.reference
      remainingMs -= 25
      return { content: JSON.stringify(receipt(reference)), duration_ms: 1, is_error: false }
    })
    const test = subject(execute)
    const result = await prepareGfsFiles(references, {
      ...test.context,
      budget: {
        assertTime: () => {},
        get remainingDurationMs() {
          return remainingMs
        },
      },
    })
    expect(result.map(file => file.status)).toEqual(['ready', 'ready'])
    expect(timeouts).toEqual([50, 25])
  })
})
