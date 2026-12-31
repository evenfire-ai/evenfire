import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'

// db.ts takes the schema of some tables from services. Such a module must not
// lead back to db.ts: in a suite that mocks db.ts, a module of that cycle is
// loaded while the original is imported, and then holds the real pool.
//
// The walk follows the static imports and re-exports that stay after
// compilation, as far as their statement says so: `type` marks one that does not.

const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')

function staysAfterCompilation(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return false
    const names = node.exportClause
    if (!names || !ts.isNamedExports(names)) return true
    return names.elements.some(element => !element.isTypeOnly)
  }
  const clause = node.importClause
  if (!clause) return true
  if (clause.isTypeOnly) return false
  const names = clause.namedBindings
  if (clause.name || !names || !ts.isNamedImports(names)) return true
  return names.elements.some(element => !element.isTypeOnly)
}

/** The modules of src that a file of src loads, both as paths below src. */
function importsOf(file: string): string[] {
  const path = join(src, file)
  const ast = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest)
  return ast.statements.flatMap(node => {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) return []
    const from = node.moduleSpecifier
    if (!from || !ts.isStringLiteral(from) || !from.text.startsWith('.')) return []
    if (!staysAfterCompilation(node) || from.text.endsWith('.json')) return []
    const target = join(dirname(path), from.text.replace(/\.js$/, ''))
    const found = existsSync(`${target}.ts`) ? `${target}.ts` : join(target, 'index.ts')
    return [relative(src, found)]
  })
}

function loadedBy(entry: string): Map<string, string[]> {
  const modules = new Map<string, string[]>()
  const waiting = [entry]
  for (let file = waiting.pop(); file; file = waiting.pop()) {
    if (modules.has(file)) continue
    const imports = importsOf(file)
    modules.set(file, imports)
    waiting.push(...imports)
  }
  return modules
}

describe('imports of db.ts', () => {
  const modules = loadedBy('db.ts')

  it('loads only these files of the identity services', () => {
    expect(
      [...modules.keys()].filter(file => file.startsWith('services/identity/')).sort()
    ).toEqual([
      'services/identity/authorityRecord.ts',
      'services/identity/canonicalConstraints.ts',
      'services/identity/storedAdminProof.ts',
    ])
  })

  it('loads no further module that imports db.ts again', () => {
    const importers = [...modules].filter(([, imports]) => imports.includes('db.ts'))
    // The catalog of Codex models is the one such module from before.
    expect(importers.map(([file]) => file)).toEqual(['services/codexSubscriptionCatalog.ts'])
  })
})
