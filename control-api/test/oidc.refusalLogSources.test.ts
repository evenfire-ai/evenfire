import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const SRC_DIR = join(import.meta.dirname, '..', 'src')
const MARKER = 'new OidcProviderIncompatibleError('
const SUBCLASS = /class\s+(\w+)\s+extends\s+OidcProviderIncompatibleError\b/g

/**
 * Subclasses whose constructor takes a message the log never writes: the
 * attempt-rejection line records only its `attemptReason`, never the message.
 */
const SUBCLASSES_WITH_UNLOGGED_MESSAGE: ReadonlySet<string> = new Set(['OidcAttemptRejectedError'])

/** The argument with every quoted run removed, so only code outside quotes remains. */
function outsideQuotes(argument: string): string {
  let result = ''
  let quote: string | undefined
  for (let i = 0; i < argument.length; i += 1) {
    const char = argument[i]!
    if (quote) {
      if (char === '\\') i += 1
      else if (char === quote) quote = undefined
    } else if (char === "'" || char === '"' || char === '`') quote = char
    else result += char
  }
  return result
}

/** Text of the first argument of the call starting at `start`, or '' when there is none. */
function firstArgument(source: string, start: number): string {
  let depth = 0
  let quote: string | undefined
  for (let i = start; i < source.length; i += 1) {
    const char = source[i]!
    if (quote) {
      if (char === '\\') i += 1
      else if (char === quote) quote = undefined
      continue
    }
    if (char === "'" || char === '"' || char === '`') quote = char
    else if (char === '(' || char === '[' || char === '{') depth += 1
    else if (char === ')' || char === ']' || char === '}') {
      if (depth === 0) return source.slice(start, i).trim()
      depth -= 1
    } else if (char === ',' && depth === 0) return source.slice(start, i).trim()
  }
  throw new Error('unterminated constructor call')
}

function isFixedMessage(argument: string): boolean {
  if (argument === '') return true
  if (outsideQuotes(argument).includes('+')) return false
  if (/^'(?:[^'\\]|\\.)*'$/.test(argument) || /^"(?:[^"\\]|\\.)*"$/.test(argument)) return true
  if (!argument.startsWith('`') || !argument.endsWith('`')) return false
  const placeholders = [...argument.matchAll(/\$\{([^}]*)\}/g)].map(match => match[1]!.trim())
  return placeholders.every(name => name === 'field' || name === 'OIDC_ID_TOKEN_ALGORITHM')
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory()
      ? sourceFiles(join(dir, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(dir, entry.name)]
        : []
  )
}

describe('OidcProviderIncompatibleError messages are fixed text', () => {
  it('isFixedMessage accepts fixed text and rejects anything built at runtime', () => {
    expect(isFixedMessage("'a fixed message'")).toBe(true)
    expect(isFixedMessage('`fixed ${field} text`')).toBe(true)
    expect(isFixedMessage('')).toBe(true)
    for (const dynamic of ['`a` + x + `b`', "'msg' + x", 'x', '`a ${x}`']) {
      expect(isFixedMessage(dynamic), dynamic).toBe(false)
    }
  })

  it('every construction under src has a literal message, so the log can write it', () => {
    let found = 0
    let subclasses = 0
    const dynamic: string[] = []
    for (const file of sourceFiles(SRC_DIR)) {
      const source = readFileSync(file, 'utf8')
      for (let at = source.indexOf(MARKER); at !== -1; at = source.indexOf(MARKER, at + 1)) {
        found += 1
        const argument = firstArgument(source, at + MARKER.length)
        if (!isFixedMessage(argument)) dynamic.push(`${file}: ${argument}`)
      }
      for (const match of source.matchAll(SUBCLASS)) {
        subclasses += 1
        if (SUBCLASSES_WITH_UNLOGGED_MESSAGE.has(match[1]!)) continue
        const superCall = source.indexOf('super(', match.index)
        const argument = firstArgument(source, superCall + 'super('.length)
        if (!isFixedMessage(argument)) dynamic.push(`${file}: ${match[1]} super(${argument})`)
      }
    }
    expect(found).toBeGreaterThanOrEqual(30)
    expect(subclasses).toBe(2)
    expect(dynamic).toEqual([])
  })
})
