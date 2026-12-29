/**
 * Per-line exceptions:
 *
 *   // style-rules-ignore-next-line <rule-id> -- <reason>
 *
 * The comment starts its line, except that Prettier puts the `?`, `:` or `) :` of a
 * ternary before the comment of its branch. After anything else it is only a mention,
 * as in commented-out code or a string. Comments are matched line by line rather than
 * parsed, so that exceptions also work in CSS and without `typescript` installed.
 */
export const EXCEPTION_MARKER = 'style-rules-ignore-next-line'
export const EXCEPTION_RULE_ID = 'style-rules-ignore'

const MIN_REASON_LENGTH = 10
// Besides \n, these end a `//` comment in JavaScript, so code could follow it.
const OTHER_LINE_ENDS = /[\r\u2028\u2029]/

/** Plain string operations: a regex over the whole line backtracks on long runs of spaces. */
function readException(text, isCss) {
  const line = text.trim()
  const start = line.indexOf(EXCEPTION_MARKER)
  if (start === -1) return null
  const before = line.slice(0, start).trimEnd()
  const isBlock = before.endsWith('/*')
  if (!isBlock && !before.endsWith('//')) return null
  const prefix = before.slice(0, -2).trim()
  if (!(isCss ? /^\{?$/ : /^(?:\{|\?|\)?\s*:)?$/).test(prefix)) return null
  const rest = line.slice(start + EXCEPTION_MARKER.length)
  if (/^\w/.test(rest)) return null

  const end = isBlock ? rest.indexOf('*/') : rest.length
  const declaration = (end === -1 ? rest : rest.slice(0, end)).trim()
  const ruleId = declaration.split(/\s/)[0]
  const afterId = declaration.slice(ruleId.length).trimStart()
  const suffix = isBlock && end !== -1 ? rest.slice(end + 2).trim() : ''
  const isAlone = prefix === '{' ? isBlock && !isCss && suffix === '}' : suffix === ''
  const isClosed = isBlock ? end !== -1 : !isCss
  return {
    ruleId,
    reason: /^--\s/.test(afterId) ? afterId.slice(2).trim() : '',
    takesWholeLine: isClosed && isAlone && !OTHER_LINE_ENDS.test(line),
  }
}

function problemWith({ ruleId, reason, takesWholeLine }, knownRuleIds) {
  if (!takesWholeLine) {
    return 'exception that is not a comment on a line of its own — put it alone on the line above the code, closed on that same line'
  }
  if (!knownRuleIds.has(ruleId)) {
    return `exception for an unknown rule "${ruleId}" — write \`${EXCEPTION_MARKER} <rule-id> -- <reason>\``
  }
  if (reason.length < MIN_REASON_LENGTH) {
    return `exception without a reason — add one of at least ${MIN_REASON_LENGTH} characters: \`${EXCEPTION_MARKER} ${ruleId} -- <reason>\``
  }
  return null
}

/**
 * @param {string} file
 * @param {string[]} lines
 * @param {Set<string>} knownRuleIds
 * @returns {Array<{ line: number, target: number, ruleId: string, problem: string | null, used: boolean }>}
 */
export function parseExceptions(file, lines, knownRuleIds) {
  const isCss = file.endsWith('.css')
  const exceptions = []
  lines.forEach((text, i) => {
    const exception = readException(text, isCss)
    if (!exception) return
    exceptions.push({
      line: i + 1,
      target: i + 2,
      ruleId: exception.ruleId,
      problem: problemWith(exception, knownRuleIds),
      used: false,
    })
  })
  // Exceptions for several rules stack above the same line.
  for (let i = exceptions.length - 2; i >= 0; i -= 1) {
    if (exceptions[i].target === exceptions[i + 1].line) {
      exceptions[i].target = exceptions[i + 1].target
    }
  }
  return exceptions
}
