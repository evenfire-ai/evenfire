import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import type { CronScheduler } from '../../agent/cronScheduler'
import { validateIncomingAttachments } from '../../agent/incomingAttachments'
import { AttachmentReadLedger } from '../../core/attachments/attachmentReadBudget'
import type { NativeToolConfig, Tool } from '../../core/interfaces'
import type { SessionSearchService } from '../../core/sessionSearch'
import { SpilloverStorage } from '../../core/spillover'
import { registerDesktopTools } from '../../core/tools/desktopTools'
import { NativeToolRegistry } from '../../core/tools/nativeToolRegistry'
import type { McpManager } from '../../mcp/manager'
import type { IncomingMessage } from '../../server'
import type { Workspace } from '../../workspace/service'
import { helperToolDisposition, isHelperToolAllowed } from '../toolPolicy'

/**
 * Census: a registry built with every optional dependency, so every native,
 * bridge, generator and desktop tool a Host can hold is named here. A tool in
 * neither the allowed nor the removed list of toolPolicy fails the test, so a
 * new native tool cannot reach helpers (or be hidden from them) unnoticed.
 *
 * Not reachable in a unit test, and why:
 * - `git_read`: needs a probed git binary (`config.gitRead.available`). It is
 *   in the allowed list by name and covered by the policy test.
 * - `clerum__gfs_create_file_from_workspace` and `clerum__gfs_write_from_workspace`:
 *   registered only with a Host GFS store, the caller's roots and secrets.
 *   Both are in GFS_TOOL_NAMES, which the allowed list spreads.
 * - `clerum__spawn_agent`: registered by the spawn task, not by this registry.
 */

const config: NativeToolConfig = {
  workspacePath: '/tmp',
  shellTimeout: 5000,
  toolTimeout: 60000,
  toolProgressInterval: 30000,
  httpAllowlist: [],
  envAllowlist: ['PATH'],
  memoryMaxSize: 1048576,
  attachmentTextReadMaxBytes: 65_536,
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

async function pdfAttachment() {
  const document = await PDFDocument.create()
  const font = await document.embedFont(StandardFonts.Helvetica)
  document.addPage([300, 200]).drawText('fixture', { x: 20, y: 100, size: 12, font })
  const bytes = Buffer.from(await document.save())
  const result = validateIncomingAttachments(
    [
      {
        id: 'file-1',
        kind: 'file',
        mimeType: 'application/pdf',
        detectedMediaType: 'application/pdf',
        encoding: 'base64',
        dataBase64: bytes.toString('base64'),
        filename: 'fixture.pdf',
        sizeBytes: bytes.length,
        digest: { algorithm: 'sha256', hex: createHash('sha256').update(bytes).digest('hex') },
      },
    ],
    { maxCount: 4, maxBytes: 2_000_000, maxFileBytes: 1_000_000, messageId: 'm-1' }
  )
  if (!result.ok) throw new Error(`fixture rejected: ${result.error.code}`)
  return result.attachments!
}

let spillRoot: string

interface Built {
  registry: NativeToolRegistry
  names: string[]
}

async function build(
  options: { filter?: (name: string) => boolean; sessionSearch?: boolean } = {}
): Promise<Built> {
  const sourceMessage: IncomingMessage = {
    content: 'go',
    channelType: 'rpc',
    channelId: 'agent-1',
    sender: 'user-1',
    threadId: 'thread-1',
    timestamp: '2026-12-15T10:00:00Z',
    messageId: 'm-1',
    hostRef: 'host-1',
    attachments: await pdfAttachment(),
  }
  const registry = new NativeToolRegistry(
    config,
    'census',
    {} as CronScheduler,
    sourceMessage,
    {} as Workspace,
    undefined,
    { targetUserId: 'user-1', conversationId: 'thread-1', originChannelType: 'rpc' },
    {
      maxBytes: 3_145_728,
      ledger: new AttachmentReadLedger(),
      contextWindowTokens: 100_000,
    },
    new SpilloverStorage({
      workspacePath: spillRoot,
      thresholdBytes: 8192,
      ttlMs: 60_000,
      gcIntervalMs: 0,
    }),
    options.sessionSearch === false ? undefined : ({} as SessionSearchService),
    { getAllTools: () => [] } as unknown as McpManager,
    { mcpDiscovery: true, nativeDiscovery: true },
    undefined,
    undefined,
    undefined,
    options.filter,
    {
      providerIdentity: {
        medium: 'slack',
        providerUserId: 'U0CENSUS',
        providerWorkspaceId: 'T0CENSUS',
        providerChannelId: 'C0CENSUS',
      },
      admittedUserId: 'user-1',
      onLookup: () => {
        throw new Error('the census runs no lookup')
      },
    },
    () => false
  )
  await registerDesktopTools(registry)
  return { registry, names: registry.listDefinitions().map(d => d.name) }
}

beforeEach(() => {
  spillRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-census-'))
  vi.stubEnv(
    'MCP_HOST_GFS_TOKEN',
    `${encode({ alg: 'none' })}.${encode({ scopes: ['gfs.read', 'gfs.write'] })}.fixture-sig`
  )
  vi.stubEnv('MCP_HOST_GATEWAY_URL', 'https://gateway.example.invalid')
  vi.stubEnv('MCP_HOST_WORKFLOW_CONTROL_TOKEN', 'fixture-workflow-control')
  vi.stubEnv('MCP_HOST_RUNTIME_ACCESS_TOKEN', 'fixture-runtime-access')
  vi.stubEnv('MCP_HOST_RUNTIME_REFRESH_TOKEN', 'fixture-runtime-refresh')
  vi.stubEnv(
    'CLERUM_CONTEXT_FILES_MOUNTS',
    JSON.stringify([
      { name: 'fixture-mount', namespace: 'ns', mountPath: '/context-files/m', pvcName: 'pvc' },
    ])
  )
  vi.stubEnv('CLERUM_DESKTOP_X11', 'true')
  vi.stubEnv('CLERUM_DESKTOP_BROWSER', 'true')
})

afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(spillRoot, { recursive: true, force: true })
})

describe('helper tool census', () => {
  it('the full registry holds the conditional tools the census depends on', async () => {
    const { names } = await build()
    for (const expected of [
      'memory_write',
      'cron_manage',
      'clerum__gfs_list',
      'clerum__session_search',
      'clerum__attachment_read',
      'clerum__channel_directory',
      'clerum__document_read',
      'clerum__spillover_read',
      'workflow_trigger',
      'workflow_result',
      'clerum__context_files_read',
      'clerum__tool_call',
      'clerum__generate_pdf',
    ]) {
      expect(names).toContain(expected)
    }
    expect(names.some(n => n.startsWith('desktop_'))).toBe(true)
    expect(names.some(n => n.startsWith('browser_'))).toBe(true)
  })

  it('every native, desktop and bridge name is allowed or removed', async () => {
    const { names } = await build()
    expect(names.filter(n => helperToolDisposition(n) === 'unlisted')).toEqual([])
  })

  it('a fake tool registered on the full registry and in neither list fails the census', async () => {
    const { registry } = await build()
    registry.register({
      name: () => 'brand_new_tool',
      description: () => 'd',
      parametersSchema: () => ({ type: 'object' }),
      requiresSanitization: () => false,
      requiresApproval: () => false,
      execute: async () => ({ content: '', duration_ms: 0, is_error: false }),
    } as Tool)
    const names = registry.listDefinitions().map(d => d.name)
    expect(names.filter(n => helperToolDisposition(n) === 'unlisted')).toEqual(['brand_new_tool'])
  })

  it('the filtered registry holds only allowed tools; search and describe omit removed names and show shell_exec', async () => {
    const full = await build()
    const helper = await build({ filter: isHelperToolAllowed })
    expect(helper.names.length).toBeGreaterThan(0)
    expect(helper.names.every(isHelperToolAllowed)).toBe(true)
    expect(helper.names).toContain('shell_exec')
    for (const removed of [
      'memory_write',
      'cron_manage',
      'workflow_trigger',
      'clerum__channel_directory',
    ]) {
      expect(full.names).toContain(removed)
      expect(helper.names).not.toContain(removed)
      expect(helper.registry.get(removed)).toBeNull()
    }
    const search = helper.registry.get('clerum__tool_search')!
    const out = await search.execute({ query: 'shell' })
    expect(out.content).toContain('shell_exec')
    const everything = await search.execute({ query: 'memory write cron manage workflow trigger' })
    const found = (JSON.parse(everything.content) as { results: Array<{ name: string }> }).results
    expect(found.length).toBeGreaterThan(0)
    expect(found.map(r => r.name).filter(n => !isHelperToolAllowed(n))).toEqual([])
    const describeTool = helper.registry.get('clerum__tool_describe')!
    const described = await describeTool.execute({ name: 'cron_manage' })
    expect(described.content).not.toContain('"name":"cron_manage"')
    const shell = await describeTool.execute({ name: 'shell_exec' })
    expect(shell.content).toContain('shell_exec')
  })

  it('an allowed tool the parent lacks is absent: no session search service means none in either registry', async () => {
    const full = await build({ sessionSearch: false })
    const helper = await build({ filter: isHelperToolAllowed, sessionSearch: false })
    expect(full.names).not.toContain('clerum__session_search')
    expect(helper.names).not.toContain('clerum__session_search')
    // Control: the same builds do carry it when the service is wired.
    expect((await build()).names).toContain('clerum__session_search')
    expect((await build({ filter: isHelperToolAllowed })).names).toContain('clerum__session_search')
  })

  it('a desktop tool registered after construction is filtered', async () => {
    const full = await build()
    const helper = await build({ filter: isHelperToolAllowed })
    expect(full.names.filter(n => n.startsWith('desktop_')).length).toBeGreaterThan(0)
    expect(helper.names.filter(n => n.startsWith('desktop_') || n.startsWith('browser_'))).toEqual(
      []
    )
  })
})
