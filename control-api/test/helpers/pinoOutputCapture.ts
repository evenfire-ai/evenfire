import { vi } from 'vitest'
import pino from 'pino'
import { rootLogger } from '../../src/observability/logger.js'

export type PinoOutputCapture = {
  /** Every line exactly as pino serialized it, redaction applied. */
  lines: string[]
  records(): Array<Record<string, unknown>>
  restore(): void
}

/**
 * Captures what pino actually writes, instead of faking the logger: the root
 * stream's `write` is intercepted and the level raised for the duration.
 * Module loggers and `req.log` are `child()`ren built without options, which
 * inherit the root's level and stream through the prototype, so their lines
 * are captured too. The logger stays `silent` outside the capture.
 */
export function capturePinoOutput(level: pino.LevelWithSilent = 'trace'): PinoOutputCapture {
  const stream = (rootLogger as unknown as Record<symbol, { write(line: string): unknown }>)[
    pino.symbols.streamSym
  ]!
  const lines: string[] = []
  const write = vi.spyOn(stream, 'write').mockImplementation(line => {
    lines.push(String(line))
    return true
  })
  const previous = rootLogger.level
  rootLogger.level = level
  return {
    lines,
    records: () => lines.map(line => JSON.parse(line) as Record<string, unknown>),
    restore() {
      rootLogger.level = previous
      write.mockRestore()
    },
  }
}
