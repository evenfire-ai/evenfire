/**
 * `no-text-decision`: flags code that decides what to do by reading the wording
 * of an error. Such a decision breaks without a failing test when the wording is
 * corrected or translated.
 *
 * It is heuristic: it goes by names (`message`, `errorText`...), follows at most
 * one local variable, and uses no type information.
 */
import { createRequire } from 'node:module'

/**
 * - zero: every case fails, also one that was already there.
 * - new: only the cases that a change adds fail.
 * - inform, for every other service: the cases that a change adds are notes.
 */
const SERVICE_MODES = {
  'control-ui': 'zero',
  'channel-reader': 'new',
  'workflow-recipes': 'new',
  'workflow-approval-request-reader': 'new',
}
const modeOf = file => SERVICE_MODES[file.split('/')[0]] ?? 'inform'

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const NON_PRODUCTION_FILE = /\.d\.[cm]?ts$|\.(?:test|spec)\./
const NON_PRODUCTION_DIRECTORY =
  /(?:^|\/)(?:__tests__|__fixtures__|e2e|fixtures|mocks|tests?|testSupport|scripts|dist|docs)\//
const NON_PRODUCTION_ROOT = /^tools\//

const ERROR_TEXT_NAME =
  /^(?:message|msg|statusText|errorText|errText|errMsg)$|(?:Message|ErrorText|StatusText)$/
const CAUGHT_ERROR_NAME = /^(?:e|err|error|cause)$/
const CONSTANT_NAME = /^[A-Z][A-Z0-9_]+$/
const SEARCH_METHODS = new Set(['includes', 'startsWith', 'endsWith', 'match', 'search', 'indexOf'])
const REGEX_METHODS = new Set(['test', 'exec'])
const TEXT_PRESERVING_METHODS = new Set([
  'toLowerCase',
  'toUpperCase',
  'trim',
  'toString',
  'slice',
  'replace',
])

const MAX_SHOWN_EXPRESSION = 100

let typescript

/** The `typescript` package, or null when the root dependencies are not installed. */
export function loadTypescript() {
  if (typescript === undefined) {
    try {
      typescript = createRequire(import.meta.url)('typescript')
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
      typescript = null
    }
  }
  return typescript
}

/**
 * @returns {Array<{ line: number, expression: string, key: string }>} `key` identifies
 *   the expression regardless of its layout, quotes and comments.
 */
function findTextDecisions(file, content) {
  const ts = loadTypescript()
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true)
  const found = []

  const unwrap = node => {
    while (
      ts.isParenthesizedExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isAsExpression(node)
    ) {
      node = node.expression
    }
    return node
  }

  const kindOfName = name => {
    if (ERROR_TEXT_NAME.test(name)) return 'text'
    // Many responses carry a code in `error`, so it only counts as text when it is
    // searched or compared with a phrase.
    return name === 'error' ? 'code-or-text' : null
  }

  const kindOfDeclaration = identifier => {
    for (let scope = identifier.parent; scope; scope = scope.parent) {
      if (
        ts.isFunctionLike(scope) &&
        scope.parameters.some(parameter => parameter.name.getText() === identifier.text)
      ) {
        return null
      }
      if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue
      for (const statement of scope.statements) {
        if (!ts.isVariableStatement(statement)) continue
        for (const declaration of statement.declarationList.declarations) {
          if (declaration.name.getText() !== identifier.text) continue
          return declaration.initializer ? kindOf(declaration.initializer, false) : null
        }
      }
    }
    return null
  }

  const kindOf = (expression, followVariable = true) => {
    const node = unwrap(expression)
    if (ts.isPropertyAccessExpression(node)) return kindOfName(node.name.text)
    if (ts.isIdentifier(node)) {
      return kindOfName(node.text) ?? (followVariable ? kindOfDeclaration(node) : null)
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (ts.isIdentifier(callee) && callee.text === 'String' && node.arguments.length > 0) {
        const argument = unwrap(node.arguments[0])
        return ts.isIdentifier(argument) && CAUGHT_ERROR_NAME.test(argument.text)
          ? 'text'
          : kindOf(argument, followVariable)
      }
      if (ts.isPropertyAccessExpression(callee) && TEXT_PRESERVING_METHODS.has(callee.name.text)) {
        return kindOf(callee.expression, followVariable)
      }
      return null
    }
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      return kindOf(node.left, followVariable) ?? kindOf(node.right, followVariable)
    }
    if (ts.isConditionalExpression(node)) {
      return kindOf(node.whenTrue, followVariable) ?? kindOf(node.whenFalse, followVariable)
    }
    if (ts.isTemplateExpression(node)) {
      for (const span of node.templateSpans) {
        const kind = kindOf(span.expression, followVariable)
        if (kind) return kind
      }
    }
    return null
  }

  const literalText = expression => {
    const node = unwrap(expression)
    return ts.isStringLiteralLike(node) ? node.text : ''
  }
  const isPhrase = expression => /\s/.test(literalText(expression))
  const isEmptyLiteral = expression => {
    const node = unwrap(expression)
    return ts.isStringLiteralLike(node) && node.text === ''
  }
  const isConstant = expression => {
    const node = unwrap(expression)
    return ts.isIdentifier(node) && CONSTANT_NAME.test(node.text)
  }

  const comparesText = (subject, other) => {
    const kind = kindOf(subject)
    if (kind === 'text') return literalText(other) !== '' || isConstant(other)
    return kind === 'code-or-text' && isPhrase(other)
  }

  const isEquality = node =>
    [
      ts.SyntaxKind.EqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsToken,
      ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ].includes(node.operatorToken.kind)

  const decidingExpression = node => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      if (node.arguments.length === 0) return null
      const method = node.expression.name.text
      const searched = SEARCH_METHODS.has(method)
        ? node.expression.expression
        : REGEX_METHODS.has(method)
          ? node.arguments[0]
          : null
      return searched && kindOf(searched) ? node : null
    }
    if (ts.isBinaryExpression(node) && isEquality(node)) {
      return comparesText(node.left, node.right) || comparesText(node.right, node.left)
        ? node
        : null
    }
    return null
  }

  const decidesByCase = clause => {
    const kind = kindOf(clause.parent.parent.expression)
    if (kind === 'text') return !isEmptyLiteral(clause.expression)
    return kind === 'code-or-text' && isPhrase(clause.expression)
  }

  const tokensOf = node => {
    // A tag can read the raw text, where different templates have the same value.
    const isTagged = ts.isTaggedTemplateExpression(node.parent)
    if (ts.isStringLiteralLike(node) && !isTagged) return [JSON.stringify(node.text)]
    const children = node.getChildren(source).filter(child => !ts.isJSDoc(child))
    return children.length > 0 ? children.flatMap(tokensOf) : [node.getText(source)]
  }
  const keyOf = node =>
    tokensOf(node)
      // Prettier adds a trailing comma when it breaks an argument list.
      .filter((token, i, all) => token !== '' && !(token === ',' && /^[)\]}]$/.test(all[i + 1])))
      .join(' ')

  const textOf = node => node.getText(source).replace(/\s+/g, ' ')
  const report = (node, expression, key) =>
    found.push({
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      expression,
      key,
    })

  const visit = node => {
    const expression = decidingExpression(node)
    if (expression) report(expression, textOf(expression), keyOf(expression))
    // One finding per case, so that a case added to an existing switch is new.
    if (ts.isCaseClause(node) && decidesByCase(node)) {
      const subject = node.parent.parent.expression
      report(
        node,
        `switch (${textOf(subject)}) case ${textOf(node.expression)}`,
        `switch ${keyOf(subject)} case ${keyOf(node.expression)}`
      )
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function shorten(expression) {
  return expression.length > MAX_SHOWN_EXPRESSION
    ? `${expression.slice(0, MAX_SHOWN_EXPRESSION)}...`
    : expression
}

export const noTextDecision = {
  id: 'no-text-decision',
  severity: 'error',
  onlyNew: file => modeOf(file) !== 'zero',
  description:
    'Code must not decide by the wording of an error. How strict it is depends on the service.',
  applies(file) {
    return (
      SOURCE_FILE.test(file) &&
      !NON_PRODUCTION_FILE.test(file) &&
      !NON_PRODUCTION_DIRECTORY.test(file) &&
      !NON_PRODUCTION_ROOT.test(file)
    )
  },
  check({ file, content }) {
    const severityOverride = modeOf(file) === 'inform' ? 'note' : undefined
    return findTextDecisions(file, content).map(({ line, expression, key }) => ({
      line,
      key,
      severityOverride,
      message:
        `\`${shorten(expression)}\` decides by the wording of an error and breaks when that text changes ` +
        `— decide by \`status\` or \`code\`. If a third party returns no code, put ` +
        `\`style-rules-ignore-next-line no-text-decision -- <reason>\` in a comment on the line above`,
    }))
  },
}
