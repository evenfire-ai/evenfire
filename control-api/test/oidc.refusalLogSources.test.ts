import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const OIDC_DIR = join(import.meta.dirname, '..', 'src', 'oidc')
const MARKER = 'new OidcProviderIncompatibleError('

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
  if (/^'(?:[^'\\]|\\.)*'$/.test(argument) || /^"(?:[^"\\]|\\.)*"$/.test(argument)) return true
  if (!argument.startsWith('`') || !argument.endsWith('`')) return false
  const placeholders = [...argument.matchAll(/\$\{([^}]*)\}/g)].map(match => match[1]!.trim())
  return placeholders.every(name => name === 'field' || name === 'OIDC_ID_TOKEN_ALGORITHM')
}

function oidcSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory()
      ? oidcSourceFiles(join(dir, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(dir, entry.name)]
        : []
  )
}

describe('OidcProviderIncompatibleError messages are fixed text', () => {
  it('every construction under src/oidc has a literal message, so the log can write it', () => {
    let found = 0
    const dynamic: string[] = []
    for (const file of oidcSourceFiles(OIDC_DIR)) {
      const source = readFileSync(file, 'utf8')
      for (let at = source.indexOf(MARKER); at !== -1; at = source.indexOf(MARKER, at + 1)) {
        found += 1
        const argument = firstArgument(source, at + MARKER.length)
        if (!isFixedMessage(argument)) dynamic.push(`${file}: ${argument}`)
      }
    }
    expect(found).toBeGreaterThanOrEqual(30)
    expect(dynamic).toEqual([])
  })
})
