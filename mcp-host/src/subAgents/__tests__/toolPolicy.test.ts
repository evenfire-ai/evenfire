import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Tool } from '../../core/interfaces'
import { FileWriteTool } from '../../core/tools/fileWrite'
import { outputFilename } from '../../workflow/artifactOutput'
import {
  HELPER_ALLOWED_TOOLS,
  HELPER_REMOVED_TOOLS,
  HelperFileWriteGuard,
  HelperGeneratorNaming,
  helperToolDisposition,
  isHelperToolAllowed,
} from '../toolPolicy'

let root: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'helper-guard-')))
  fs.mkdirSync(path.join(root, 'daily'))
  fs.mkdirSync(path.join(root, 'memories'))
  fs.mkdirSync(path.join(root, 'notes'))
  fs.symlinkSync('daily', path.join(root, 'link-to-daily'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function listing(): string[] {
  return fs
    .readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(entry => fs.statSync(path.join(root, entry)).isFile())
}

describe('helperToolDisposition', () => {
  it('classifies allowed, removed and unlisted names', () => {
    expect(helperToolDisposition('shell_exec')).toBe('allowed')
    expect(helperToolDisposition('clerum__generate_pdf')).toBe('allowed')
    expect(helperToolDisposition('clerum__gfs_copy')).toBe('allowed')
    expect(helperToolDisposition('memory_write')).toBe('removed')
    expect(helperToolDisposition('desktop_click')).toBe('removed')
    expect(helperToolDisposition('browser_open')).toBe('removed')
    for (const name of [
      'git_read',
      'clerum__gfs_create_file_from_workspace',
      'clerum__gfs_write_from_workspace',
    ]) {
      expect(helperToolDisposition(name)).toBe('allowed')
    }
    expect(helperToolDisposition('brand_new_tool')).toBe('unlisted')
    expect(isHelperToolAllowed('file_write')).toBe(true)
    expect(isHelperToolAllowed('cron_manage')).toBe(false)
    expect(isHelperToolAllowed('brand_new_tool')).toBe(false)
  })

  it('keeps the two lists disjoint', () => {
    expect(HELPER_ALLOWED_TOOLS.filter(n => HELPER_REMOVED_TOOLS.includes(n))).toEqual([])
  })
})

describe('HelperFileWriteGuard', () => {
  it.each([
    'MEMORY.md',
    './MEMORY.md',
    'daily/x.md',
    'a/../daily/x.md',
    'memories/x.md',
    'link-to-daily/x.md',
  ])('rejects %s and writes nothing', async target => {
    const guard = new HelperFileWriteGuard(new FileWriteTool(root), root)
    const out = await guard.execute({ path: target, content: 'x' })
    expect(out.is_error).toBe(true)
    expect(out.content).toBe(
      'A helper cannot write MEMORY.md, daily/ or memories/. Long-term memory stays with the agent.'
    )
    expect(listing()).toEqual([])
  })

  it('lets notes/x.md through', async () => {
    const guard = new HelperFileWriteGuard(new FileWriteTool(root), root)
    const out = await guard.execute({ path: 'notes/x.md', content: 'hello' })
    expect(out.is_error).toBe(false)
    expect(fs.readFileSync(path.join(root, 'notes/x.md'), 'utf8')).toBe('hello')
  })

  it('forwards validateParams, fileReads, approvalAlso and traceDescriptor to the inner tool', () => {
    const inner = {
      name: () => 'file_write',
      description: () => 'd',
      parametersSchema: () => ({}),
      requiresSanitization: () => true,
      requiresApproval: () => false,
      execute: vi.fn(),
      validateParams: vi.fn(() => ({ valid: true })),
      fileReads: vi.fn(() => ({ paths: ['a'] })),
      approvalAlso: vi.fn(() => ['x']),
      traceDescriptor: vi.fn(() => ({ kind: 'internal' })),
    } as unknown as Tool
    const guard = new HelperFileWriteGuard(inner, root)
    expect(guard.validateParams!({ a: 1 })).toEqual({ valid: true })
    expect(guard.fileReads!({ a: 1 })).toEqual({ paths: ['a'] })
    expect(guard.approvalAlso!({ a: 1 })).toEqual(['x'])
    expect(guard.traceDescriptor!({ a: 1 })).toEqual({ kind: 'internal' })
    expect(inner.validateParams).toHaveBeenCalledWith({ a: 1 })
    expect(inner.fileReads).toHaveBeenCalledWith({ a: 1 })
    // A method the inner tool lacks stays absent.
    expect(guard.spilloverExempt).toBeUndefined()
  })
})

describe('HelperGeneratorNaming', () => {
  it('prefixes the filename and keeps other params', async () => {
    const execute = vi.fn(async () => ({ content: 'ok', duration_ms: 0, is_error: false }))
    const inner = {
      name: () => 'clerum__generate_pdf',
      description: () => 'd',
      parametersSchema: () => ({}),
      requiresSanitization: () => false,
      requiresApproval: () => false,
      execute,
    } as unknown as Tool
    const naming = new HelperGeneratorNaming(inner, 'h2-')
    await naming.execute({ filename: 'report.pdf', title: 'T' })
    expect(execute).toHaveBeenCalledWith({ filename: 'h2-report.pdf', title: 'T' }, undefined)
    expect(naming.name()).toBe('clerum__generate_pdf')
  })

  it.each([
    ['reports/summary.pdf', 'h2-summary.pdf'],
    ['./summary.pdf', 'h2-summary.pdf'],
    ['a/b/c/summary.pdf', 'h2-summary.pdf'],
  ])(
    'prefixes the last segment of %s, so the prefix survives outputFilename',
    async (requested, expected) => {
      const execute = vi.fn(async () => ({ content: 'ok', duration_ms: 0, is_error: false }))
      const inner = {
        name: () => 'clerum__generate_pdf',
        description: () => 'd',
        parametersSchema: () => ({}),
        requiresSanitization: () => false,
        requiresApproval: () => false,
        execute,
      } as unknown as Tool
      await new HelperGeneratorNaming(inner, 'h2-').execute({ filename: requested })
      const passed = (execute.mock.calls[0] as unknown as [{ filename: string }])[0].filename
      expect(passed).toBe(expected)
      // What the generator writes: the prefix is still there, and differs per helper.
      expect(outputFilename(passed, 'pdf', 'output')).toBe(expected)
      expect(outputFilename(passed, 'pdf', 'output')).not.toBe(
        outputFilename(requested, 'pdf', 'output')
      )
    }
  )

  it.each([
    ['missing', undefined, false],
    ['empty', '', true],
    ['a number', 42, true],
    ['null', null, true],
    ['a bare slash', '/', true],
  ])('gives a %s filename the prefixed fallback', async (_label, value, present) => {
    const execute = vi.fn(async () => ({ content: 'ok', duration_ms: 0, is_error: false }))
    const inner = {
      name: () => 'clerum__generate_pdf',
      description: () => 'd',
      parametersSchema: () => ({}),
      requiresSanitization: () => false,
      requiresApproval: () => false,
      execute,
    } as unknown as Tool
    await new HelperGeneratorNaming(inner, 'h1-').execute({
      title: 'T',
      ...(present ? { filename: value } : {}),
    })
    expect(execute).toHaveBeenCalledWith({ title: 'T', filename: 'h1-output' }, undefined)
  })

  it.each([
    ['pdf', 'pdf'],
    ['docx', 'docx'],
    ['xlsx', 'xlsx'],
    ['markdown', 'md'],
    ['pptx', 'pptx'],
    ['chart', 'png'],
    ['dashboard', 'html'],
  ])('the prefixed fallback survives outputFilename for %s', (_tool, ext) => {
    expect(outputFilename('h1-output', ext, 'whatever')).toBe(`h1-output.${ext}`)
  })
})
