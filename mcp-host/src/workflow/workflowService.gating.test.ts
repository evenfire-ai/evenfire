import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { config } from '../config'
import { FinishReason } from '../core/types'
import { gfscProducer } from '../internalTools/__tests__/gfscProducer'
import { createGfscClient } from '../internalTools/gfsClient'
import type { SingleTurnProvider } from '../llm'
import { getMcpHostJwtStateFilePath } from './mcpHostJwtState'
import { gateStep } from './userApprovalRequester'
import { WorkflowService } from './workflowService'

vi.mock('./userApprovalRequester', () => ({
  gateStep: vi.fn(),
}))

const gfsGate = vi.hoisted(() => ({ enabled: false }))
const gfsClient = vi.hoisted(() => ({
  accessible: vi.fn(),
  list: vi.fn(),
  read: vi.fn(),
  stat: vi.fn(),
  resolve: vi.fn(),
  write: vi.fn(),
}))

vi.mock('../internalTools/gfsClient', () => ({
  hasGfsRuntimeAccess: vi.fn(() => gfsGate.enabled),
  createGfscClient: vi.fn(() => gfsClient),
}))

function makeJwt(exp: number, label: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      exp,
      label,
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'recipe-1',
      hostRefs: ['sandbox-recipes/recipe-1'],
    })
  ).toString('base64url')
  return `${header}.${payload}.sig`
}

function makeProvider(): SingleTurnProvider {
  return {
    completeSingleTurn: vi.fn().mockResolvedValue({
      content: 'final answer',
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
    completeSingleTurnWithTools: vi.fn().mockResolvedValue({
      content: 'final answer',
      tool_calls: [],
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
    getProviderType: () => 'openai',
    classifyError: () => ({
      code: 'unknown_error',
      retryable: false,
      message: 'unknown',
    }),
  } as unknown as SingleTurnProvider
}

describe('WorkflowService approval gating', () => {
  const originalMcpHostRuntimeAccessToken = config.mcpHostRuntimeAccessToken
  const originalMcpHostRuntimeRefreshToken = config.mcpHostRuntimeRefreshToken
  const originalMcpHostGatewayUrl = config.mcpHostGatewayUrl
  const originalOutputDir = process.env.CLERUM_OUTPUT_DIR
  const originalRuntimeAuthStateDir = process.env.MCP_HOST_RUNTIME_AUTH_STATE_DIR
  const originalWorkflowNamespace = process.env.CLERUM_WORKFLOW_NAMESPACE
  const originalWorkflowRecipe = process.env.CLERUM_WORKFLOW_RECIPE
  let tempOutputDir = ''

  beforeEach(() => {
    vi.clearAllMocks()
    gfsGate.enabled = false
    const nowSecs = Math.floor(Date.now() / 1000)
    config.mcpHostRuntimeAccessToken = makeJwt(nowSecs + 600, 'initial-access')
    config.mcpHostRuntimeRefreshToken = makeJwt(nowSecs + 900, 'initial-refresh')
    config.mcpHostGatewayUrl = 'http://gateway:8092'
    tempOutputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-approval-auth-'))
    process.env.CLERUM_OUTPUT_DIR = tempOutputDir
    process.env.MCP_HOST_RUNTIME_AUTH_STATE_DIR = tempOutputDir
    process.env.CLERUM_WORKFLOW_NAMESPACE = 'sandbox-recipes'
    process.env.CLERUM_WORKFLOW_RECIPE = 'recipe-1-run-12345678'
  })

  afterEach(() => {
    vi.restoreAllMocks()
    config.mcpHostRuntimeAccessToken = originalMcpHostRuntimeAccessToken
    config.mcpHostRuntimeRefreshToken = originalMcpHostRuntimeRefreshToken
    config.mcpHostGatewayUrl = originalMcpHostGatewayUrl
    if (originalOutputDir === undefined) {
      delete process.env.CLERUM_OUTPUT_DIR
    } else {
      process.env.CLERUM_OUTPUT_DIR = originalOutputDir
    }
    if (originalRuntimeAuthStateDir === undefined) {
      delete process.env.MCP_HOST_RUNTIME_AUTH_STATE_DIR
    } else {
      process.env.MCP_HOST_RUNTIME_AUTH_STATE_DIR = originalRuntimeAuthStateDir
    }
    if (originalWorkflowNamespace === undefined) {
      delete process.env.CLERUM_WORKFLOW_NAMESPACE
    } else {
      process.env.CLERUM_WORKFLOW_NAMESPACE = originalWorkflowNamespace
    }
    if (originalWorkflowRecipe === undefined) {
      delete process.env.CLERUM_WORKFLOW_RECIPE
    } else {
      process.env.CLERUM_WORKFLOW_RECIPE = originalWorkflowRecipe
    }
    fs.rmSync(tempOutputDir, { recursive: true, force: true })
  })

  it('reuses one mcpHost runtime auth holder across step executions and preserves rotated tokens', async () => {
    const provider = makeProvider()
    vi.mocked(gateStep).mockImplementationOnce(async (_params, auth) => {
      auth.accessToken = 'rotated-access'
      auth.refreshToken = 'rotated-refresh'
      return { status: 'approved' }
    })
    vi.mocked(gateStep).mockResolvedValueOnce({ status: 'approved' })

    const service = new WorkflowService('recipe-1', {
      llmFactory: () => provider,
      mcpClientFactory: () => {
        throw new Error('mcp client should not be created in this test')
      },
    })

    expect(
      service.configure({ provider: 'openai', apiKey: 'test-key', model: 'gpt-4o' })
    ).toMatchObject({ configured: true })

    const first = await service.executeStep({
      stepId: 'step-1',
      instruction: 'Explain the result',
      requiresApproval: {
        target: { userId: 'user-1' },
        message: 'approve step 1',
      },
      contextVars: { workflowExecutionId: 'exec-123' },
    })
    const second = await service.executeStep({
      stepId: 'step-2',
      instruction: 'Explain the next result',
      requiresApproval: {
        target: { userId: 'user-1' },
        message: 'approve step 2',
      },
      contextVars: { workflowExecutionId: 'exec-123' },
    })

    expect(first.status).toBe('completed')
    expect(second.status).toBe('completed')
    expect(gateStep).toHaveBeenCalledTimes(2)

    const firstParams = vi.mocked(gateStep).mock.calls[0]?.[0]
    const secondParams = vi.mocked(gateStep).mock.calls[1]?.[0]
    const firstAuth = vi.mocked(gateStep).mock.calls[0]?.[1]
    const secondAuth = vi.mocked(gateStep).mock.calls[1]?.[1]

    expect(firstParams).toMatchObject({
      stepId: 'step-1',
      executionId: 'exec-123',
      runtimeMcpHostRef: 'sandbox-recipes/recipe-1-run-12345678',
    })
    expect(secondParams).toMatchObject({
      stepId: 'step-2',
      executionId: 'exec-123',
      runtimeMcpHostRef: 'sandbox-recipes/recipe-1-run-12345678',
    })
    expect(firstAuth).toBe(secondAuth)
    expect(secondAuth).toMatchObject({
      accessToken: 'rotated-access',
      refreshToken: 'rotated-refresh',
      baseUrl: 'http://gateway:8092',
    })
  })

  it('starts a new workflow service from the fresher persisted mcpHost runtime tokens after rotation', async () => {
    const provider = makeProvider()
    // Use future Unix timestamps so loadPersistedRuntimeAuth's freshness guard
    // (persistedRefreshExpiry <= now => treat as stale) does not discard the
    // rotated refresh token as already-expired.
    const nowSecs = Math.floor(Date.now() / 1000)
    const mountedAccess = makeJwt(nowSecs + 100, 'mounted-access')
    const mountedRefresh = makeJwt(nowSecs + 200, 'mounted-refresh')
    const rotatedAccess = makeJwt(nowSecs + 300, 'rotated-access')
    const rotatedRefresh = makeJwt(nowSecs + 400, 'rotated-refresh')
    config.mcpHostRuntimeAccessToken = mountedAccess
    config.mcpHostRuntimeRefreshToken = mountedRefresh

    vi.mocked(gateStep)
      .mockImplementationOnce(async (_params, auth) => {
        auth.accessToken = rotatedAccess
        auth.refreshToken = rotatedRefresh
        await auth.persistRotatedTokens?.({
          accessToken: rotatedAccess,
          refreshToken: rotatedRefresh,
        })
        return { status: 'approved' }
      })
      .mockResolvedValueOnce({ status: 'approved' })

    const firstService = new WorkflowService('recipe-1', {
      llmFactory: () => provider,
      mcpClientFactory: () => {
        throw new Error('mcp client should not be created in this test')
      },
    })
    firstService.configure({ provider: 'openai', apiKey: 'test-key', model: 'gpt-4o' })

    await firstService.executeStep({
      stepId: 'step-rotated-once',
      instruction: 'Explain the result',
      requiresApproval: {
        target: { userId: 'user-1' },
        message: 'approve step 1',
      },
    })

    const secondService = new WorkflowService('recipe-1', {
      llmFactory: () => provider,
      mcpClientFactory: () => {
        throw new Error('mcp client should not be created in this test')
      },
    })
    secondService.configure({ provider: 'openai', apiKey: 'test-key', model: 'gpt-4o' })

    const result = await secondService.executeStep({
      stepId: 'step-after-restart',
      instruction: 'Explain the next result',
      requiresApproval: {
        target: { userId: 'user-1' },
        message: 'approve step 2',
      },
    })

    expect(result.status).toBe('completed')
    expect(gateStep).toHaveBeenCalledTimes(2)
    expect(vi.mocked(gateStep).mock.calls[1]?.[1]).toMatchObject({
      accessToken: rotatedAccess,
      refreshToken: rotatedRefresh,
      baseUrl: 'http://gateway:8092',
    })
  })

  it('does not use correlationId as an approval execution id fallback', async () => {
    const provider = makeProvider()
    vi.mocked(gateStep).mockResolvedValueOnce({ status: 'approved' })

    const service = new WorkflowService('recipe-1', {
      llmFactory: () => provider,
      mcpClientFactory: () => {
        throw new Error('mcp client should not be created in this test')
      },
    })

    service.configure({ provider: 'openai', apiKey: 'test-key', model: 'gpt-4o' })

    const result = await service.executeStep({
      stepId: 'step-correlation',
      instruction: 'Explain the result',
      requiresApproval: {
        target: { teamId: 'team-1' },
        message: 'approve step',
      },
      contextVars: { correlationId: 'corr-456' },
    })

    expect(result.status).toBe('completed')
    expect(gateStep).toHaveBeenCalledWith(
      expect.objectContaining({
        executionId: undefined,
      }),
      expect.any(Object)
    )
  })

  it('prefers mounted mcpHost runtime tokens over stale persisted approval state on startup', async () => {
    const provider = makeProvider()
    const mountedAccess = makeJwt(500, 'mounted-access')
    const mountedRefresh = makeJwt(600, 'mounted-refresh')
    const persistedAccess = makeJwt(300, 'persisted-access')
    const persistedRefresh = makeJwt(400, 'persisted-refresh')
    config.mcpHostRuntimeAccessToken = mountedAccess
    config.mcpHostRuntimeRefreshToken = mountedRefresh
    vi.mocked(gateStep).mockResolvedValueOnce({ status: 'approved' })

    const stateFile = getMcpHostJwtStateFilePath(tempOutputDir)
    fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        accessToken: persistedAccess,
        refreshToken: persistedRefresh,
      }),
      'utf-8'
    )

    const service = new WorkflowService('recipe-1', {
      llmFactory: () => provider,
      mcpClientFactory: () => {
        throw new Error('mcp client should not be created in this test')
      },
    })

    expect(
      service.configure({ provider: 'openai', apiKey: 'test-key', model: 'gpt-4o' })
    ).toMatchObject({ configured: true })

    const result = await service.executeStep({
      stepId: 'step-persisted',
      instruction: 'Explain the result',
      requiresApproval: {
        target: { userId: 'user-1' },
        message: 'approve persisted state',
      },
    })

    expect(result.status).toBe('completed')
    expect(gateStep).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        accessToken: mountedAccess,
        refreshToken: mountedRefresh,
        baseUrl: 'http://gateway:8092',
      })
    )
  })
})

// #592: the recipe runtime registers internal tools through resolveInternalTools()
// (workflowService.ts), which drops the clerum__context_files_* tools when no
// SharedFileSystem is mounted. internalTools.test.ts covers the accessor in
// isolation; this suite covers the WIRING — it drives the real
// WorkflowService.executeStep() path and inspects the tool list actually handed
// to the LLM provider, so a regression that reverts the gated accessor to a raw
// [...INTERNAL_TOOLS] spread is caught behaviorally (not by a source-token guard).
describe('WorkflowService internal-tools capability gate (#592)', () => {
  const originalOutputDir = process.env.CLERUM_OUTPUT_DIR
  const originalMounts = process.env.CLERUM_CONTEXT_FILES_MOUNTS
  const originalGfsScopes = process.env.MCP_HOST_GFS_SCOPES
  let tempDir = ''

  beforeEach(() => {
    vi.clearAllMocks()
    gfsGate.enabled = false
    delete process.env.MCP_HOST_GFS_SCOPES
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-capgate-'))
    process.env.CLERUM_OUTPUT_DIR = tempDir
  })

  afterEach(() => {
    vi.restoreAllMocks()
    if (originalOutputDir === undefined) delete process.env.CLERUM_OUTPUT_DIR
    else process.env.CLERUM_OUTPUT_DIR = originalOutputDir
    if (originalMounts === undefined) delete process.env.CLERUM_CONTEXT_FILES_MOUNTS
    else process.env.CLERUM_CONTEXT_FILES_MOUNTS = originalMounts
    if (originalGfsScopes === undefined) delete process.env.MCP_HOST_GFS_SCOPES
    else process.env.MCP_HOST_GFS_SCOPES = originalGfsScopes
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  // Run a single text step that allow-lists a generate tool plus the two
  // context-files tools, then return the tool names that reached the provider.
  // getFilteredTools() returns the intersection of the REGISTERED catalog with
  // the include list, so a context-files tool appears here only if
  // workflowService actually registered it (i.e. the SFS gate let it through).
  async function toolNamesExposedToProvider(
    include = [
      'clerum__generate_markdown',
      'clerum__context_files_list',
      'clerum__context_files_read',
    ]
  ): Promise<string[]> {
    const provider = makeProvider()
    const service = new WorkflowService('recipe-1', {
      llmFactory: () => provider,
      mcpClientFactory: () => {
        throw new Error('mcp client must not be created in this gate test')
      },
    })
    expect(
      service.configure({ provider: 'openai', apiKey: 'test-key', model: 'gpt-4o' })
    ).toMatchObject({ configured: true })

    const result = await service.executeStep({
      stepId: 'gate-step',
      instruction: 'Do the thing.',
      allowedTools: {
        include,
      },
    })
    expect(result.status).toBe('completed')

    const call = vi.mocked(provider.completeSingleTurnWithTools).mock.calls[0]
    expect(
      call,
      'provider.completeSingleTurnWithTools was not called with a tool list'
    ).toBeDefined()
    const toolDefs = call[1] as Array<{ name: string }>
    return toolDefs.map(t => t.name)
  }

  it('does NOT expose clerum__context_files_* to recipe steps when no SFS is mounted (the recipe case)', async () => {
    delete process.env.CLERUM_CONTEXT_FILES_MOUNTS
    const names = await toolNamesExposedToProvider()
    // The allow-listed generate tool proves tools ARE being surfaced...
    expect(names).toContain('clerum__generate_markdown')
    // ...while the gated context-files tools are absent because no SFS is mounted.
    expect(names).not.toContain('clerum__context_files_list')
    expect(names).not.toContain('clerum__context_files_read')
  })

  it('exposes clerum__context_files_* only when CLERUM_CONTEXT_FILES_MOUNTS is present (gate is env-driven, not hardcoded off)', async () => {
    process.env.CLERUM_CONTEXT_FILES_MOUNTS = JSON.stringify([
      { name: 'team-mission', namespace: 'mcp-host', mountPath: '/cf/tm', pvcName: 'sfs-x-files' },
    ])
    const names = await toolNamesExposedToProvider()
    expect(names).toContain('clerum__generate_markdown')
    expect(names).toContain('clerum__context_files_list')
    expect(names).toContain('clerum__context_files_read')
  })

  it('does not expose GFS tools when runtime access is absent', async () => {
    process.env.MCP_HOST_GFS_SCOPES = 'gfs.read,gfs.write'
    const names = await toolNamesExposedToProvider([
      'clerum__generate_markdown',
      'clerum__gfs_read',
      'clerum__gfs_write',
    ])

    expect(names).toContain('clerum__generate_markdown')
    expect(names).not.toContain('clerum__gfs_read')
    expect(names).not.toContain('clerum__gfs_write')
  })

  it('does not register or expose GFS tools without an explicit allowedTools opt-in', async () => {
    gfsGate.enabled = true
    process.env.MCP_HOST_GFS_SCOPES = 'gfs.read,gfs.write'

    const names = await toolNamesExposedToProvider(['clerum__generate_markdown'])

    expect(names).toEqual(['clerum__generate_markdown'])
    expect(createGfscClient).not.toHaveBeenCalled()
  })

  it('exposes the existing GFS read and write tools when runtime access is present', async () => {
    gfsGate.enabled = true
    process.env.MCP_HOST_GFS_SCOPES = 'gfs.read,gfs.write'

    const names = await toolNamesExposedToProvider([
      'clerum__generate_markdown',
      'clerum__gfs_accessible',
      'clerum__gfs_list',
      'clerum__gfs_read',
      'clerum__gfs_stat',
      'clerum__gfs_resolve',
      'clerum__gfs_write',
    ])

    expect(names).toEqual(
      expect.arrayContaining([
        'clerum__generate_markdown',
        'clerum__gfs_accessible',
        'clerum__gfs_list',
        'clerum__gfs_read',
        'clerum__gfs_stat',
        'clerum__gfs_resolve',
        'clerum__gfs_write',
      ])
    )
  })

  it('does not register the workspace upload tools even when the recipe names them', async () => {
    gfsGate.enabled = true
    process.env.MCP_HOST_GFS_SCOPES = 'gfs.read,gfs.write'

    const names = await toolNamesExposedToProvider([
      'clerum__gfs_write',
      'clerum__gfs_write_from_workspace',
      'clerum__gfs_create_file_from_workspace',
    ])

    // A step has no caller root to read from.
    expect(names).toContain('clerum__gfs_write')
    expect(names).not.toContain('clerum__gfs_write_from_workspace')
    expect(names).not.toContain('clerum__gfs_create_file_from_workspace')
  })

  it('does not register a GFS write tool for a read-only runtime credential', async () => {
    gfsGate.enabled = true
    process.env.MCP_HOST_GFS_SCOPES = 'gfs.read'

    const names = await toolNamesExposedToProvider([
      'clerum__generate_markdown',
      'clerum__gfs_read',
      'clerum__gfs_write',
    ])

    expect(names).toContain('clerum__gfs_read')
    expect(names).not.toContain('clerum__gfs_write')
  })

  it('dispatches workflow GFS calls through the existing gfsc client boundary, bounded by the step', async () => {
    gfsGate.enabled = true
    process.env.MCP_HOST_GFS_SCOPES = 'gfs.read'
    const release = vi.fn()
    gfsClient.read.mockResolvedValue({
      source: {
        kind: 'gfs',
        drive: 'main',
        resourceId: '0123456789abcdef0123456789abcdef',
        gfsUri: 'gfs://main/0123456789abcdef0123456789abcdef',
        version: 1,
        name: 'note.txt',
      },
      bytes: Buffer.from('granted file content'),
      reservation: { release },
    })
    // The step starts at T and the model takes 30 s before it asks for the
    // read. The call must carry the step's own end (T + 120 s), not a fresh
    // full timeout from the moment of the call (T + 150 s).
    const T = 1_900_000_000_000
    let clock = T
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const provider = makeProvider()
    vi.mocked(provider.completeSingleTurnWithTools)
      .mockImplementationOnce(async () => {
        clock += 30_000
        return {
          content: '',
          tool_calls: [
            {
              id: 'gfs-read-1',
              name: 'clerum__gfs_read',
              arguments: { drive: 'main', resourceId: '0123456789abcdef0123456789abcdef' },
            },
          ],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          finish_reason: FinishReason.ToolUse,
        }
      })
      .mockResolvedValueOnce({
        content: 'Read completed.',
        tool_calls: [],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finish_reason: FinishReason.Stop,
      })
    const service = new WorkflowService('recipe-1', {
      llmFactory: () => provider,
      mcpClientFactory: () => {
        throw new Error('mcp client must not be created in this GFS gate test')
      },
    })
    service.configure({ provider: 'openai', apiKey: 'test-key', model: 'gpt-4o' })

    const result = await service.executeStep({
      stepId: 'gfs-read-step',
      instruction: 'Read the granted file.',
      allowedTools: { include: ['clerum__gfs_read'] },
      timeoutSeconds: 120,
    })

    expect(result.status).toBe('completed')
    expect(result.toolsCalled).toEqual([
      expect.objectContaining({
        serverName: 'clerum',
        toolName: 'gfs_read',
        result: expect.objectContaining({ success: true }),
      }),
    ])
    expect(createGfscClient).toHaveBeenCalledTimes(1)
    expect(vi.mocked(createGfscClient).mock.calls[0]?.[1]).toEqual({ maxRetryWaitMs: 120_000 })
    expect(gfsClient.read).toHaveBeenCalledTimes(1)
    const [args, call] = gfsClient.read.mock.calls[0] ?? []
    expect(args).toEqual({ drive: 'main', resourceId: '0123456789abcdef0123456789abcdef' })
    expect(call).toMatchObject({
      signal: expect.any(AbortSignal),
      deadlineMs: T + 120_000,
      timeoutMs: expect.any(Number),
      budget: expect.any(Object),
    })
    expect(release).toHaveBeenCalledOnce()
  })

  it('fails the step, without rejecting, when the gfsc client cannot be created', async () => {
    gfsGate.enabled = true
    process.env.MCP_HOST_GFS_SCOPES = 'gfs.read'
    vi.mocked(createGfscClient).mockImplementationOnce(() => {
      throw new Error('gfsc client maxRetryWaitMs must be a non-negative number, got NaN')
    })
    const provider = makeProvider()
    const service = new WorkflowService('recipe-1', {
      llmFactory: () => provider,
      mcpClientFactory: () => {
        throw new Error('mcp client must not be created in this GFS gate test')
      },
    })
    service.configure({ provider: 'openai', apiKey: 'fake-api-key', model: 'gpt-4o' })

    const result = await service.executeStep({
      stepId: 'gfs-client-fails',
      instruction: 'Read the granted file.',
      allowedTools: { include: ['clerum__gfs_read'] },
    })

    // Witness: the step reached the client construction.
    expect(createGfscClient).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ stepId: 'gfs-client-fails', status: 'failed' })
    expect(result.error).toContain('maxRetryWaitMs')
    expect(provider.completeSingleTurnWithTools).not.toHaveBeenCalled()
  })

  it.each([
    ['links', 'https://profile.example.com'],
    ['leaves unlinked', null],
  ])('%s workflow GFS results with the configured profile-ui base', async (_label, base) => {
    gfsGate.enabled = true
    process.env.MCP_HOST_GFS_SCOPES = 'gfs.read'
    const savedBase = config.profileUiBaseUrl
    config.profileUiBaseUrl = base
    const producer = await gfscProducer()
    const rid = '0123456789abcdef0123456789abcdef'
    gfsClient.stat.mockResolvedValue(
      producer.ok(
        producer.toView({
          resourceId: rid,
          drive: 'main',
          parentResourceId: null,
          name: 'note.txt',
          kind: 'file',
          pathCache: '/note.txt',
          version: 1,
          bytes: 4,
          blobKey: null,
          contentSha256: null,
          deletedAt: null,
          updatedAt: '2026-11-01T10:00:00.000Z',
        })
      )
    )
    const provider = makeProvider()
    vi.mocked(provider.completeSingleTurnWithTools)
      .mockResolvedValueOnce({
        content: '',
        tool_calls: [
          {
            id: 'gfs-stat-1',
            name: 'clerum__gfs_stat',
            arguments: { drive: 'main', resourceId: rid },
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finish_reason: FinishReason.ToolUse,
      })
      .mockResolvedValueOnce({
        content: 'Stat completed.',
        tool_calls: [],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finish_reason: FinishReason.Stop,
      })
    const service = new WorkflowService('recipe-1', {
      llmFactory: () => provider,
      mcpClientFactory: () => {
        throw new Error('mcp client must not be created in this GFS link test')
      },
    })
    service.configure({ provider: 'openai', apiKey: 'fake-api-key', model: 'gpt-4o' })

    try {
      const result = await service.executeStep({
        stepId: 'gfs-stat-step',
        instruction: 'Stat the granted file.',
        allowedTools: { include: ['clerum__gfs_stat'] },
      })
      expect(result.status).toBe('completed')
      const [, followUp] = vi.mocked(provider.completeSingleTurnWithTools).mock.calls
      const toolResult = JSON.stringify(followUp?.[0])
      // Witness: the stat result reached the model.
      expect(toolResult).toContain(`gfs://main/${rid}`)
      if (base) expect(toolResult).toContain(`${base}/open/files?uri=`)
      else expect(toolResult).not.toContain('webLink')
    } finally {
      config.profileUiBaseUrl = savedBase
    }
  })

  it.each([
    ['links', 'https://profile.example.com'],
    ['leaves unlinked', null],
  ])('%s workflow GFS write results with the configured profile-ui base', async (_label, base) => {
    gfsGate.enabled = true
    process.env.MCP_HOST_GFS_SCOPES = 'gfs.read,gfs.write'
    const savedBase = config.profileUiBaseUrl
    config.profileUiBaseUrl = base
    const producer = await gfscProducer()
    const rid = '0123456789abcdef0123456789abcdef'
    // gfsc answers a write with the view of the file at its new version.
    gfsClient.write.mockResolvedValue(
      producer.ok(
        producer.toView({
          resourceId: rid,
          drive: 'main',
          parentResourceId: null,
          name: 'note.txt',
          kind: 'file',
          pathCache: '/note.txt',
          version: 2,
          bytes: 5,
          blobKey: null,
          contentSha256: null,
          deletedAt: null,
          updatedAt: '2026-11-01T10:00:00.000Z',
        })
      )
    )
    const provider = makeProvider()
    vi.mocked(provider.completeSingleTurnWithTools)
      .mockResolvedValueOnce({
        content: '',
        tool_calls: [
          {
            id: 'gfs-write-1',
            name: 'clerum__gfs_write',
            arguments: { drive: 'main', resourceId: rid, content: 'hello', ifMatch: 1 },
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finish_reason: FinishReason.ToolUse,
      })
      .mockResolvedValueOnce({
        content: 'Write completed.',
        tool_calls: [],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finish_reason: FinishReason.Stop,
      })
    const service = new WorkflowService('recipe-1', {
      llmFactory: () => provider,
      mcpClientFactory: () => {
        throw new Error('mcp client must not be created in this GFS link test')
      },
    })
    service.configure({ provider: 'openai', apiKey: 'fake-api-key', model: 'gpt-4o' })

    try {
      const result = await service.executeStep({
        stepId: 'gfs-write-step',
        instruction: 'Write the granted file.',
        allowedTools: { include: ['clerum__gfs_write'] },
      })
      expect(result.status).toBe('completed')
      expect(gfsClient.write).toHaveBeenCalledTimes(1)
      const [, followUp] = vi.mocked(provider.completeSingleTurnWithTools).mock.calls
      const toolResult = JSON.stringify(followUp?.[0])
      // Witness: the write result reached the model.
      expect(toolResult).toContain(`gfs://main/${rid}`)
      if (base) expect(toolResult).toContain(`${base}/open/files?uri=`)
      else expect(toolResult).not.toContain('webLink')
    } finally {
      config.profileUiBaseUrl = savedBase
    }
  })

  it('fails closed when toolChoice is required but no allowed tool is available', async () => {
    const provider = makeProvider()
    const service = new WorkflowService('recipe-1', {
      llmFactory: () => provider,
      mcpClientFactory: () => {
        throw new Error('mcp client must not be created in this required-tool gate test')
      },
    })
    service.configure({ provider: 'openai', apiKey: 'test-key', model: 'gpt-4o' })

    const result = await service.executeStep({
      stepId: 'required-missing-tool',
      instruction: 'Use the unavailable tool.',
      allowedTools: { include: ['clerum__gfs_read'] },
      toolChoice: 'required',
    })

    expect(result).toMatchObject({
      status: 'failed',
      error:
        'required-tool-unavailable: step requires a tool call but no allowed tools are available',
    })
    expect(provider.completeSingleTurn).not.toHaveBeenCalled()
    expect(provider.completeSingleTurnWithTools).not.toHaveBeenCalled()
  })
})
