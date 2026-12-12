import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { communicationChannelCredentialsBadge } from '@lib/communicationChannels'

/**
 * The credentials badge is checked against the conditions that
 * `HostReconciler.writeChannelSecretConditions` writes, read from its source
 * text. A reason renamed, added or given another status there fails this file.
 * The controller is not imported: control-ui has no dependency on it.
 */
const PRODUCER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../host-context-controller/src/hostReconciler.ts'
)

function producerMethod(): string {
  const source = readFileSync(PRODUCER_PATH, 'utf8')
  const start = source.indexOf('  private async writeChannelSecretConditions(')
  const end = source.indexOf('\n  }\n', start)
  if (start === -1 || end === -1) {
    throw new Error(
      `writeChannelSecretConditions was not found in ${PRODUCER_PATH}; update this extraction if it moved`
    )
  }
  return source.slice(start, end)
}

const method = producerMethod()

/** Each distinct status and reason pair the method writes as literals. */
const producedVerdicts = [
  ...new Set(
    [...method.matchAll(/status: '(\w+)',\s+reason: '(\w+)'/g)].map(
      ([, status, reason]) => `${status}/${reason}`
    )
  ),
].sort()

const BADGE_LABELS: Record<string, string> = {
  'False/ReaderAccessNotGranted': 'Reader access failed',
  'False/SecretNotFound': 'Missing Secret',
  'True/NoSecretRef': 'No credentials Secret',
  'True/SecretFound': 'Credentials ready',
  'Unknown/ReaderNotReconciled': 'Unknown',
}

describe('channel SecretResolved producer contract', () => {
  it('reads every verdict of the producer', () => {
    expect(method).toContain("type: 'SecretResolved'")
    const verdicts = [...method.matchAll(/\bcondition: \{|: ChannelSecretCondition = \{/g)]
    const literalPairs = [...method.matchAll(/status: '(\w+)',\s+reason: '(\w+)'/g)]
    expect(literalPairs.length).toBeGreaterThan(0)
    expect(literalPairs).toHaveLength(verdicts.length)
  })

  it('has a badge label for exactly the verdicts the producer writes', () => {
    expect(producedVerdicts).toEqual(Object.keys(BADGE_LABELS).sort())
    for (const verdict of producedVerdicts) {
      const [status, reason] = verdict.split('/')
      const badge = communicationChannelCredentialsBadge([
        {
          type: 'SecretResolved',
          status: status as 'True' | 'False' | 'Unknown',
          reason,
          message: 'fixture message',
          lastTransitionTime: '2026-12-07T10:00:00Z',
        },
      ])
      expect(badge.label, verdict).toBe(BADGE_LABELS[verdict])
    }
  })
})
