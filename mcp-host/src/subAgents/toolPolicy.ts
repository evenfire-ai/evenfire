import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ExecutionContext, Tool } from '../core/interfaces'
import type { ToolOutput } from '../core/types'
import { GFS_TOOL_NAMES } from '../internalTools/gfs'
import { normalizeWorkspacePath } from '../workspace/protectedPaths'

/**
 * Tools a helper never has: they act for the person, change the agent's memory
 * or list the people of the channel.
 */
export const HELPER_REMOVED_TOOLS: readonly string[] = [
  'clerum__spawn_agent',
  'workflow_trigger',
  'cron_manage',
  'memory_write',
  'clerum__channel_directory',
]

export const HELPER_REMOVED_PREFIXES: readonly string[] = ['desktop_', 'browser_']

/** Tools a helper may have, when the parent's registry has them. */
export const HELPER_ALLOWED_TOOLS: readonly string[] = [
  'file_read',
  'file_write',
  'shell_exec',
  'http_request',
  'system_info',
  'json_transform',
  'git_read',
  'memory_search',
  'memory_read',
  'memory_tree',
  ...GFS_TOOL_NAMES,
  'clerum__spillover_read',
  'clerum__session_search',
  'clerum__attachment_read',
  'clerum__document_read',
  'workflow_list',
  'workflow_status',
  'workflow_health',
  'workflow_result',
  'clerum__context_files_list',
  'clerum__context_files_read',
  'clerum__get_capabilities',
  'clerum__tool_search',
  'clerum__tool_describe',
  'clerum__tool_call',
]

export const HELPER_ALLOWED_PREFIXES: readonly string[] = ['clerum__generate_']

export type HelperToolDisposition = 'allowed' | 'removed' | 'unlisted'

/**
 * Removal wins over allowance. A name in neither list is `unlisted`, which
 * the helper registry treats as unavailable and the census test reports.
 */
export function helperToolDisposition(name: string): HelperToolDisposition {
  if (
    HELPER_REMOVED_TOOLS.includes(name) ||
    HELPER_REMOVED_PREFIXES.some(prefix => name.startsWith(prefix))
  ) {
    return 'removed'
  }
  if (
    HELPER_ALLOWED_TOOLS.includes(name) ||
    HELPER_ALLOWED_PREFIXES.some(prefix => name.startsWith(prefix))
  ) {
    return 'allowed'
  }
  return 'unlisted'
}

export function isHelperToolAllowed(name: string): boolean {
  return helperToolDisposition(name) === 'allowed'
}

/**
 * Binds every optional Tool method that `inner` has to `inner`, so a wrapper
 * neither hides a method (the loop would stop applying it) nor adds one the
 * inner tool lacks (the loop treats presence as opt-in).
 */
function forwardOptionalMethods(wrapper: Tool, inner: Tool): void {
  const optional = [
    'validateParams',
    'approvalAlso',
    'fileReads',
    'traceDescriptor',
    'supportsProgressOutput',
    'timeoutCleanupMs',
    'spilloverExempt',
    'executionTimeoutMs',
    'finalizeResult',
    'joinsAbortSettlement',
  ] as const
  const target = wrapper as unknown as Record<string, unknown>
  const source = inner as unknown as Record<string, unknown>
  for (const method of optional) {
    const fn = source[method]
    if (typeof fn === 'function') target[method] = fn.bind(inner)
  }
}

const GUARD_MESSAGE =
  'A helper cannot write MEMORY.md, daily/ or memories/. Long-term memory stays with the agent.'

function isMemoryPath(normalized: string): boolean {
  return (
    normalized === 'MEMORY.md' ||
    normalized === 'daily' ||
    normalized.startsWith('daily/') ||
    normalized === 'memories' ||
    normalized.startsWith('memories/')
  )
}

function isUnder(candidate: string, directory: string): boolean {
  return candidate === directory || candidate.startsWith(directory + path.sep)
}

/** realpath of the deepest existing ancestor, with the missing tail re-appended. */
function realpathOfPossiblyMissing(target: string): string {
  const missing: string[] = []
  let current = target
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing)
    } catch (err) {
      // Only a missing path component is expected: the write may create it.
      // Anything else (EACCES, ELOOP) must stay visible, never read as safe.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      const parent = path.dirname(current)
      if (parent === current) throw err
      missing.unshift(path.basename(current))
      current = parent
    }
  }
}

/**
 * Keeps a helper's file_write out of the agent's long-term memory: MEMORY.md,
 * daily/ and memories/. Checks the lexical path first, then the real location
 * of the target so a symlinked directory cannot reach them.
 */
export class HelperFileWriteGuard implements Tool {
  constructor(
    private readonly inner: Tool,
    private readonly root: string
  ) {
    forwardOptionalMethods(this, inner)
  }

  name(): string {
    return this.inner.name()
  }
  description(): string {
    return this.inner.description()
  }
  parametersSchema(): Record<string, unknown> {
    return this.inner.parametersSchema()
  }
  requiresSanitization(): boolean {
    return this.inner.requiresSanitization()
  }
  requiresApproval(): boolean {
    return this.inner.requiresApproval()
  }

  validateParams?: Tool['validateParams']
  approvalAlso?: Tool['approvalAlso']
  fileReads?: Tool['fileReads']
  traceDescriptor?: Tool['traceDescriptor']
  supportsProgressOutput?: Tool['supportsProgressOutput']
  timeoutCleanupMs?: Tool['timeoutCleanupMs']
  spilloverExempt?: Tool['spilloverExempt']
  executionTimeoutMs?: Tool['executionTimeoutMs']
  finalizeResult?: Tool['finalizeResult']
  joinsAbortSettlement?: Tool['joinsAbortSettlement']

  async execute(params: Record<string, unknown>, context?: ExecutionContext): Promise<ToolOutput> {
    const started = Date.now()
    const requested = params.path
    // A non-string path is the inner tool's to reject.
    if (typeof requested === 'string' && this.targetsMemory(requested)) {
      return { content: GUARD_MESSAGE, duration_ms: Date.now() - started, is_error: true }
    }
    return this.inner.execute(params, context)
  }

  private targetsMemory(requested: string): boolean {
    if (isMemoryPath(normalizeWorkspacePath(requested))) return true
    if (path.isAbsolute(requested) || requested.includes('\0')) return false // inner rejects
    const realRoot = realpathOfPossiblyMissing(this.root)
    const target = realpathOfPossiblyMissing(path.resolve(this.root, requested))
    return (
      target === path.join(realRoot, 'MEMORY.md') ||
      isUnder(target, path.join(realRoot, 'daily')) ||
      isUnder(target, path.join(realRoot, 'memories'))
    )
  }
}

/**
 * Prefixes the `filename` a document generator is given. Generators replace a
 * file of the same name in the shared output folder, so each helper writes
 * under its own prefix.
 */
export class HelperGeneratorNaming implements Tool {
  constructor(
    private readonly inner: Tool,
    private readonly prefix: string
  ) {
    forwardOptionalMethods(this, inner)
  }

  name(): string {
    return this.inner.name()
  }
  description(): string {
    return this.inner.description()
  }
  parametersSchema(): Record<string, unknown> {
    return this.inner.parametersSchema()
  }
  requiresSanitization(): boolean {
    return this.inner.requiresSanitization()
  }
  requiresApproval(): boolean {
    return this.inner.requiresApproval()
  }

  validateParams?: Tool['validateParams']
  approvalAlso?: Tool['approvalAlso']
  fileReads?: Tool['fileReads']
  traceDescriptor?: Tool['traceDescriptor']
  supportsProgressOutput?: Tool['supportsProgressOutput']
  timeoutCleanupMs?: Tool['timeoutCleanupMs']
  spilloverExempt?: Tool['spilloverExempt']
  executionTimeoutMs?: Tool['executionTimeoutMs']
  finalizeResult?: Tool['finalizeResult']
  joinsAbortSettlement?: Tool['joinsAbortSettlement']

  execute(params: Record<string, unknown>, context?: ExecutionContext): Promise<ToolOutput> {
    // Generators keep only the last path segment of the filename
    // (`outputFilename` takes its `path.basename`), so the prefix goes on that
    // segment: a prefix in front of a folder would be dropped with the folder.
    // A missing, empty or non-string filename, or one with no last segment,
    // would make the generator fall back to its own default stem (output,
    // chart, deck, dashboard), a name every helper shares. `<prefix>output`
    // keeps that fallback per helper.
    const filename = params.filename
    const base = typeof filename === 'string' ? path.basename(filename) : ''
    const renamed = {
      ...params,
      filename: base.length > 0 ? this.prefix + base : `${this.prefix}output`,
    }
    return this.inner.execute(renamed, context)
  }
}
