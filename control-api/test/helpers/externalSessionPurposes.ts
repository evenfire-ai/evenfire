import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

// What the source declares and asks for, read from its syntax. The purposes are a type, so nothing
// lists them at run time, and the tests are not type-checked: an exhaustive Record would not fail.

const SOURCE_ROOT = join(process.cwd(), 'src')
const BOUNDARY = 'services/auth/externalSessionAuthentication.ts'

const parse = (file: string) =>
  ts.createSourceFile(
    file,
    readFileSync(join(SOURCE_ROOT, file), 'utf8'),
    ts.ScriptTarget.Latest,
    true
  )

function sourceFiles(directory = SOURCE_ROOT): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.isFile() && entry.name.endsWith('.ts') ? [relative(SOURCE_ROOT, path)] : []
  })
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  ts.forEachChild(node, child => walk(child, visit))
}

/** Every purpose an external session can be authenticated for. */
export function externalSessionPurposes(): string[] {
  const purposes: string[] = []
  walk(parse(BOUNDARY), node => {
    if (!ts.isTypeAliasDeclaration(node) || node.name.text !== 'ExternalSessionPurpose') return
    if (!ts.isUnionTypeNode(node.type)) throw new Error('ExternalSessionPurpose is not a union')
    for (const member of node.type.types) {
      if (!ts.isLiteralTypeNode(member) || !ts.isStringLiteral(member.literal)) {
        throw new Error(`ExternalSessionPurpose has a non-literal member: ${member.getText()}`)
      }
      purposes.push(member.literal.text)
    }
  })
  if (purposes.length === 0) throw new Error('ExternalSessionPurpose was not found')
  return purposes
}

/** The route registration a node sits in, as `POST /path`, or the file when it is in none. */
function placeOf(node: ts.Node, file: string): string {
  for (let at = node.parent; at; at = at.parent) {
    if (
      ts.isCallExpression(at) &&
      ts.isPropertyAccessExpression(at.expression) &&
      at.arguments[0] &&
      ts.isStringLiteral(at.arguments[0]) &&
      at.arguments[0].text.startsWith('/')
    ) {
      return `${at.expression.name.text.toUpperCase()} ${at.arguments[0].text}`
    }
  }
  return file
}

function placesOutsideBoundary(matches: (node: ts.Node) => boolean): string[] {
  return sourceFiles()
    .filter(file => file !== BOUNDARY)
    .flatMap(file => {
      const places: string[] = []
      walk(parse(file), node => {
        if (matches(node)) places.push(placeOf(node, file))
      })
      return places
    })
}

/** Where the source writes this purpose, outside the module that defines what it allows. */
export const placesNamingPurpose = (purpose: string) =>
  placesOutsideBoundary(node => ts.isStringLiteralLike(node) && node.text === purpose)

/** Where the source calls this function, outside the module that defines it. */
export const placesCalling = (name: string) =>
  placesOutsideBoundary(
    node =>
      ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name
  )
