import type { OutputPreview } from '../../progress/types.js'

const INPUT_PREVIEW_KEYS: Record<string, string> = {
  shell_exec: 'command',
  memory_read: 'key',
  memory_write: 'key',
}

/**
 * A short preview of a call's input for progress events. Arguments that are
 * not a JSON object get none: an approval persisted before admission refused
 * them can still resume with them, and the refusal comes after this preview.
 */
export function extractInputPreview(toolName: string, args: unknown): string | undefined {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
  const record = args as Record<string, unknown>
  const key = INPUT_PREVIEW_KEYS[toolName]
  if (key && typeof record[key] === 'string') {
    const val = record[key] as string
    return val.length > 200 ? val.slice(0, 197) + '...' : val
  }
  if (toolName.includes('__')) {
    const firstStr = Object.values(record).find(v => typeof v === 'string') as string | undefined
    if (firstStr) return firstStr.length > 200 ? firstStr.slice(0, 197) + '...' : firstStr
  }
  return undefined
}

const HEAD_LINES = 3
const TAIL_LINES = 10
const MAX_LINE_LENGTH = 200

export function buildOutputPreview(content: string): OutputPreview | undefined {
  if (!content) return undefined

  const lines = content
    .split('\n')
    .map(l => (l.length > MAX_LINE_LENGTH ? l.slice(0, MAX_LINE_LENGTH - 3) + '...' : l))
  const totalLines = lines.length

  if (totalLines <= HEAD_LINES + TAIL_LINES) {
    return { headLines: lines, tailLines: [], totalLines, truncated: false }
  }

  return {
    headLines: lines.slice(0, HEAD_LINES),
    tailLines: lines.slice(-TAIL_LINES),
    totalLines,
    truncated: true,
  }
}
