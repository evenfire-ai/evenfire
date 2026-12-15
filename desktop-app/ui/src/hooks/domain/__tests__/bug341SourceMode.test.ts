import { expect, it } from 'vitest'
import { resolveBug341SourceLines } from './__fixtures__/bug341SourceMode'

it('uses explicit source overrides when the candidate anchors are absent', () => {
  const source = 'const sourceOnly = true\n'

  expect(
    resolveBug341SourceLines(source, {
      BUG341_STATE_LINES: '41,42',
      BUG341_SETTLE_LINE: '43',
      BUG341_CATALOG_LINE: '44',
    })
  ).toEqual({ state: [41, 42], settle: 43, catalog: 44 })
})

it('rejects invalid explicit source overrides without falling back to candidate anchors', () => {
  expect(() =>
    resolveBug341SourceLines('const sourceOnly = true\n', {
      BUG341_STATE_LINES: '0,42',
      BUG341_SETTLE_LINE: '43',
      BUG341_CATALOG_LINE: '44',
    })
  ).toThrow('Invalid BUG-341 source line override BUG341_STATE_LINES')
})

it('finds the enqueue boundary after the retired acknowledgment adapter is removed', () => {
  const source = [
    'const [latestChatState, setLatestChatState] = useState({})',
    'const [latestChatSessionsLoading, setLatestChatSessionsLoading] = useState(false)',
    'const enqueueLatestPublication = useCallback(() => {',
    '  setLatestChatState(previous => {',
    '    return previous',
    '  })',
    '  const pendingRenamesRef = useRef(new Map())',
    'window.asyncSettled = true',
    'setLatestChatSessionsLoading(false)',
  ].join('\n')

  expect(resolveBug341SourceLines(source)).toEqual({ state: [1, 2], settle: 9, catalog: 4 })
})
