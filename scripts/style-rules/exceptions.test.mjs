import assert from 'node:assert/strict'
import test from 'node:test'
import { EXCEPTION_MARKER, parseExceptions } from './exceptions.mjs'

const parse = lines => parseExceptions('control-ui/a.ts', lines, new Set(['rule-a', 'rule-b']))

test('reads long runs of spaces in linear time', () => {
  const spaces = ' '.repeat(300_000)
  const start = performance.now()
  const found = parse([
    `${spaces}x`,
    `// ${EXCEPTION_MARKER} rule-a${spaces}x`,
    `/* ${EXCEPTION_MARKER} rule-a -- a reason${spaces}x`,
    `// ${EXCEPTION_MARKER} rule-a -- a reason${spaces}long enough`,
  ])
  // A quadratic scan of these lines takes minutes.
  assert.ok(performance.now() - start < 2_000)
  assert.equal(found.length, 3)
  assert.equal(found[2].problem, null)
})

test('a line end that only JavaScript recognizes does not hide the code after it', () => {
  for (const end of ['\r', '\u2028', '\u2029']) {
    const [exception] = parse([`// ${EXCEPTION_MARKER} rule-a -- a long reason${end}decide()`])
    assert.match(exception.problem, /line of its own/)
  }
})

test('after other code the comment is not an exception, and in open braces it is an error', () => {
  for (const code of ['decide()', 'a ?', 'a ??', '? b :', ') ?', '}', '//', '*', "'"]) {
    assert.deepEqual(parse([`${code} // ${EXCEPTION_MARKER} rule-a -- a long reason`]), [], code)
  }
  const [inBraces] = parse([`{ // ${EXCEPTION_MARKER} rule-a -- a long reason`])
  assert.match(inBraces.problem, /line of its own/)
})

test('stacked exceptions share the line below the last one', () => {
  const found = parse([
    `// ${EXCEPTION_MARKER} rule-a -- a long reason`,
    `/* ${EXCEPTION_MARKER} rule-b -- a long reason */`,
    'code()',
  ])
  assert.deepEqual(
    found.map(({ target }) => target),
    [3, 3]
  )
})
