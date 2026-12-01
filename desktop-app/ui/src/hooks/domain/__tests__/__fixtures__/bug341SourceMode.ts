export interface Bug341SourceLines {
  state: [number, number]
  settle: number
  catalog: number
}

type SourceEnvironment = Record<string, string | undefined>

export function resolveBug341SourceLines(
  source: string,
  environment: SourceEnvironment = process.env
): Bug341SourceLines {
  const lineOf = (anchor: string, start = 0, end = source.length): number => {
    const section = source.slice(start, end)
    const index = section.indexOf(anchor)
    if (index < 0 || section.indexOf(anchor, index + anchor.length) >= 0) {
      throw new Error(`Expected one BUG-341 source anchor (${anchor})`)
    }
    return source.slice(0, start + index).split('\n').length
  }
  const readLine = (name: string, fallback: number): number => {
    const value = environment[name]
    if (value === undefined) return fallback
    const line = Number(value)
    if (!Number.isInteger(line) || line < 1 || String(line) !== value) {
      throw new Error(`Invalid BUG-341 source line override ${name}: ${value}`)
    }
    return line
  }
  const stateOverride = environment.BUG341_STATE_LINES
  const stateLines =
    stateOverride === undefined
      ? [
          lineOf('const [latestChatState, setLatestChatState] = useState'),
          lineOf('const [latestChatSessionsLoading, setLatestChatSessionsLoading] = useState'),
        ]
      : stateOverride.split(',').map(value => {
          const line = Number(value)
          if (!Number.isInteger(line) || line < 1 || String(line) !== value) {
            throw new Error(
              `Invalid BUG-341 source line override BUG341_STATE_LINES: ${stateOverride}`
            )
          }
          return line
        })
  if (stateLines.length !== 2) {
    throw new Error('BUG341_STATE_LINES must contain exactly two line numbers')
  }
  const settleStart = source.indexOf('window.asyncSettled = true')
  const settleOverride = environment.BUG341_SETTLE_LINE
  const catalogOverride = environment.BUG341_CATALOG_LINE
  const settleLine =
    settleOverride === undefined
      ? (() => {
          if (settleStart < 0) throw new Error('Missing BUG-341 settlement source anchor')
          return lineOf(
            'setLatestChatSessionsLoading(false)',
            settleStart - 200,
            Math.min(source.length, settleStart + 300)
          )
        })()
      : readLine('BUG341_SETTLE_LINE', 1)
  let catalogLine: number
  if (catalogOverride !== undefined) {
    catalogLine = readLine('BUG341_CATALOG_LINE', 1)
  } else {
    const enqueueStart = source.indexOf('const enqueueLatestPublication = useCallback(')
    if (enqueueStart < 0) throw new Error('Missing BUG-341 enqueue callback source anchor')
    const enqueueEnd = source.indexOf('  const cleanupLatestAcknowledgment', enqueueStart)
    if (enqueueEnd < 0) throw new Error('Missing BUG-341 enqueue callback boundary')
    catalogLine = lineOf('setLatestChatState(previous => {', enqueueStart, enqueueEnd)
  }
  return {
    state: [stateLines[0]!, stateLines[1]!],
    settle: settleLine,
    catalog: catalogLine,
  }
}
