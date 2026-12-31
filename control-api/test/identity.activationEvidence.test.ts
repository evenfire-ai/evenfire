import { describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  type ActivationEvidence,
  digestOfEvidence,
  readEvidence,
  staleFields,
} from '../src/services/identity/activationEvidence.js'

const NOW = new Date('2026-12-30T12:00:00.000Z')
const MINUTE = 60_000
const ago = (milliseconds: number) => new Date(NOW.getTime() - milliseconds).toISOString()

function evidence(): ActivationEvidence {
  return {
    deploymentId: 'fixture-deployment',
    manifest: {
      digest: 'a'.repeat(64),
      approved: [
        { legacyAdminId: randomUUID(), userId: randomUUID(), branch: 'existing_user' },
        { legacyAdminId: randomUUID(), userId: randomUUID(), branch: 'absent_user' },
      ],
    },
    openChannelAgents: {
      agents: [
        { agentName: 'fixture-agent', channelName: 'fixture-channel', contextRef: null },
        { agentName: 'other-agent', channelName: 'fixture-channel', contextRef: 'fixture-context' },
      ],
      readAt: ago(MINUTE),
    },
    registry: {
      status: 'not_applicable',
      evidenceDigest: 'b'.repeat(64),
      approvedBy: 'Fixture Owner',
      observedAt: ago(MINUTE),
    },
    handover: { status: 'settled', reference: 'fixture ticket 42', observedAt: ago(MINUTE) },
  }
}

/** The evidence with one value replaced, or taken out when it is undefined. */
function evidenceWith(path: string, value: unknown): unknown {
  const changed = structuredClone(evidence()) as Record<string, unknown>
  const keys = path.split('.')
  const last = keys.pop()!
  const parent = keys.reduce((at, key) => at[key] as Record<string, unknown>, changed)
  if (value === undefined) delete parent[last]
  else parent[last] = value
  return changed
}

describe('the evidence of the switch', () => {
  it('is read as it is', () => {
    const given = evidence()
    expect(readEvidence(given)).toEqual({ evidence: given })
    const reviewed = { ...given, reviewedAddresses: 'c'.repeat(64) }
    expect(readEvidence(reviewed)).toEqual({ evidence: reviewed })
  })

  it.each([
    'deploymentId',
    'manifest',
    'manifest.digest',
    'manifest.approved',
    'manifest.approved.0.userId',
    'openChannelAgents',
    'openChannelAgents.agents',
    'openChannelAgents.readAt',
    'openChannelAgents.agents.0.contextRef',
    'registry',
    'registry.status',
    'registry.evidenceDigest',
    'registry.approvedBy',
    'registry.observedAt',
    'handover',
    'handover.status',
    'handover.reference',
    'handover.observedAt',
  ])('is not taken without %s', field => {
    expect(readEvidence(evidenceWith(field, undefined))).toEqual({ invalidField: field })
  })

  it.each([
    ['note', 'unknown field'],
    ['manifest.note', 'unknown field in manifest'],
    ['manifest.approved.0.email', 'unknown field in manifest.approved.0'],
    ['openChannelAgents.agents.1.note', 'unknown field in openChannelAgents.agents.1'],
    ['registry.note', 'unknown field in registry'],
    ['handover.note', 'unknown field in handover'],
  ])(
    'is not taken with the unknown field %s, whose name is not repeated',
    (field, invalidField) => {
      expect(readEvidence(evidenceWith(field, 'fixture'))).toEqual({ invalidField })
    }
  )

  it.each([
    ['deploymentId', 'fixture deployment'],
    ['manifest.digest', 'A'.repeat(64)],
    ['manifest.approved.0.legacyAdminId', 'fixture'],
    ['manifest.approved.0.branch', 'new_user'],
    ['openChannelAgents.readAt', '2026-12-30'],
    ['openChannelAgents.agents.0.agentName', 'fixture@example.test'],
    // Neither would ask whether there is still a connection to the Registry.
    ['registry.status', 'contained'],
    ['registry.status', 'accepted_window'],
    ['registry.approvedBy', 'fixture@example.test'],
    ['registry.approvedBy', ''],
    ['handover.status', 'pending'],
    ['handover.reference', 'fixture@example.test'],
    ['reviewedAddresses', 'all'],
  ])('is not taken when %s is %j', (field, value) => {
    expect(readEvidence(evidenceWith(field, value))).toEqual({ invalidField: field })
  })

  it('has one digest, whatever the order of its keys', () => {
    const given = evidence()
    const turned = Object.fromEntries(Object.entries(given).reverse()) as ActivationEvidence
    expect(digestOfEvidence(turned)).toBe(digestOfEvidence(given))
    const other = structuredClone(given)
    other.handover.reference = 'fixture ticket 43'
    expect(digestOfEvidence(other)).not.toBe(digestOfEvidence(given))
  })

  it.each(['openChannelAgents.readAt', 'registry.observedAt', 'handover.observedAt'])(
    'is old when %s is older than 15 minutes, or in the future',
    field => {
      const stale = (time: string) =>
        staleFields(evidenceWith(field, time) as ActivationEvidence, NOW)
      expect(stale(ago(0))).toEqual([])
      expect(stale(ago(15 * MINUTE))).toEqual([])
      expect(stale(ago(15 * MINUTE + 1))).toEqual([field])
      expect(stale(ago(-1))).toEqual([field])
    }
  )
})
