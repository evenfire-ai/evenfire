/**
 * The error codes of the link-session confirm are the ones of
 * `tests/contracts/link-session-refusal-codes.json`, which channel-reader's
 * `rpcClient.test.ts` reads too. channel-reader tells the person that the link
 * failed only for a code it knows, so a code added or renamed here must change
 * the contract, and with it channel-reader's sets.
 *
 * The codes are read from the source, because no request can show that a new code
 * exists: from the confirm route, the rate limiter, the confirm of the service and
 * the two target resolvers, each with the functions it calls in its own file. A
 * code of any other file is not seen, such as the ones of the service token check
 * and of `workflowApprovalMediumIdentityService.ts`.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const contract = JSON.parse(
  readFileSync(
    new URL('../../tests/contracts/link-session-refusal-codes.json', import.meta.url),
    'utf8'
  )
) as { slack: string[]; teams: string[]; neither: string[] }

const CONFIRM_PATH = '/workflow-approval-mediums/link-sessions/confirm'

function parse(file: string): ts.SourceFile {
  const path = fileURLToPath(new URL(`../src/${file}`, import.meta.url))
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
}

/** Every function and constant declared in `source`, at any depth, by name. */
function declarations(source: ts.SourceFile): Map<string, ts.Node[]> {
  const byName = new Map<string, ts.Node[]>()
  const visit = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      byName.set(node.name.text, [...(byName.get(node.name.text) ?? []), node])
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return byName
}

function stringsIn(node: ts.Node): string[] {
  if (ts.isStringLiteralLike(node)) return [node.text]
  // The condition of `a === 'x' ? 'code' : 'other'` is not a code.
  if (ts.isConditionalExpression(node)) {
    return [...stringsIn(node.whenTrue), ...stringsIn(node.whenFalse)]
  }
  const found: string[] = []
  ts.forEachChild(node, child => {
    found.push(...stringsIn(child))
  })
  return found
}

/** Whether `name` is the variable of a `catch` around it: an error passed on, not a code. */
function isCaughtError(name: ts.Identifier): boolean {
  for (let node: ts.Node = name; node; node = node.parent) {
    if (ts.isCatchClause(node) && node.variableDeclaration?.name.getText() === name.text)
      return true
  }
  return false
}

function unreadable(source: ts.SourceFile, node: ts.Node): Error {
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
  return new Error(`${source.fileName}:${line + 1}: write the code as a string in place`)
}

/**
 * The codes `start` and the functions it calls in the same file can answer: the strings of an
 * `error:` property and of a `new Error(...)`. A code held in a variable throws, since its text
 * is not read here. A caught error, or its message, is passed on from its own `new Error`.
 */
function codesFrom(source: ts.SourceFile, start: ts.Node): string[] {
  const byName = declarations(source)
  const seen = new Set<ts.Node>()
  const codes: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'error') {
      if (ts.isIdentifier(node.initializer) && !isCaughtError(node.initializer)) {
        throw unreadable(source, node)
      }
      codes.push(...stringsIn(node.initializer))
    }
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'error') {
      throw unreadable(source, node)
    }
    if (ts.isNewExpression(node) && node.expression.getText(source) === 'Error') {
      for (const argument of node.arguments ?? []) {
        if (ts.isIdentifier(argument)) throw unreadable(source, node)
        codes.push(...stringsIn(argument))
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      for (const declaration of byName.get(node.expression.text) ?? []) enter(declaration)
    }
    ts.forEachChild(node, visit)
  }
  const enter = (node: ts.Node): void => {
    if (seen.has(node)) return
    seen.add(node)
    visit(node)
  }
  enter(start)
  return codes
}

function functionCodes(file: string, name: string): string[] {
  const source = parse(file)
  const found = declarations(source).get(name) ?? []
  if (found.length !== 1) throw new Error(`${file}: ${found.length} declarations of ${name}`)
  const codes = codesFrom(source, found[0]!)
  if (codes.length === 0) throw new Error(`${file}: no code found from ${name}`)
  return codes
}

function confirmRouteCodes(): string[] {
  const file = 'routes/mcp-host/user-approval-requests.routes.ts'
  const source = parse(file)
  const routes: ts.CallExpression[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const [path] = node.arguments
      if (path && ts.isStringLiteralLike(path) && path.text === CONFIRM_PATH) routes.push(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (routes.length !== 1) throw new Error(`${file}: ${routes.length} confirm routes`)
  const codes = codesFrom(source, routes[0]!)
  if (codes.length === 0) throw new Error(`${file}: no code found in the confirm route`)
  return codes
}

const sorted = (codes: Iterable<string>) => [...new Set(codes)].sort()

describe('the error codes of the link-session confirm', () => {
  it('are the ones of the shared contract', () => {
    const inSource = [
      ...confirmRouteCodes(),
      ...functionCodes('middleware/rateLimitMiddleware.ts', 'createRateLimitEnforcer'),
      ...functionCodes(
        'services/workflowApprovalMediumLinkSessionService.ts',
        'confirmMediumLinkSessionFromReader'
      ),
      ...functionCodes(
        'services/workflowApprovalMediumSlackVerificationService.ts',
        'resolveSlackCommunicationChannelTarget'
      ),
      ...functionCodes(
        'services/workflowApprovalMediumTeamsVerificationService.ts',
        'resolveTeamsCommunicationChannelTarget'
      ),
    ]
    expect(sorted(inSource)).toEqual(
      sorted([...contract.slack, ...contract.teams, ...contract.neither])
    )
  })

  it('are the same for Slack and Teams, except the ones that name a medium or a directory id', () => {
    const shared = (codes: string[]) =>
      sorted(codes.filter(code => !/^(slack|teams)_|directory_user_id/.test(code)))
    expect(shared(contract.slack).length).toBeGreaterThan(0)
    expect(shared(contract.slack)).toEqual(shared(contract.teams))
    expect(contract.slack.filter(code => code.startsWith('teams_'))).toEqual([])
    expect(contract.teams.filter(code => code.startsWith('slack_'))).toEqual([])
    const refusals = new Set([...contract.slack, ...contract.teams])
    expect(contract.neither.filter(code => refusals.has(code))).toEqual([])
  })
})
