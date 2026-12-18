/**
 * The audit's copies of the Host CRD's approval schema must equal the CRD
 * fixture control-ui records
 * (control-ui/test/fixtures/wire/host-crd-approval.current.json): its two
 * enums, `defaultPolicy` (DEFAULT_POLICIES, and FIELD_ENUMS.defaultPolicy) and
 * `modeCeiling` (FIELD_ENUMS.modeCeiling), and its allowlist of audited leaves
 * (TOP_LEVEL_FIELDS, CHANNEL_TYPES and CHANNEL_FIELDS). A field the audit does
 * not list would change with no line and no summary.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  CHANNEL_FIELDS,
  CHANNEL_TYPES,
  DEFAULT_POLICIES,
  FIELD_ENUMS,
  TOP_LEVEL_FIELDS,
} from '../src/services/hostApprovalAudit.js'

const CRD = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../control-ui/test/fixtures/wire/host-crd-approval.current.json'),
    'utf8'
  )
) as {
  approvalProperties: Record<string, unknown> & {
    defaultPolicy: { enum: string[] }
    modeCeiling: { enum: string[] }
    channels: { properties: Record<string, { properties: Record<string, unknown> }> }
  }
}

describe('DEFAULT_POLICIES', () => {
  it('equals the defaultPolicy enum of the Host CRD fixture', () => {
    const crdEnum = CRD.approvalProperties.defaultPolicy.enum
    expect(crdEnum.length).toBeGreaterThanOrEqual(3)
    expect([...DEFAULT_POLICIES].sort()).toEqual([...crdEnum].sort())
  })

  it('the shortening rule keeps the same enums for defaultPolicy and modeCeiling', () => {
    expect([...(FIELD_ENUMS.defaultPolicy ?? [])].sort()).toEqual(
      [...CRD.approvalProperties.defaultPolicy.enum].sort()
    )
    expect([...(FIELD_ENUMS.modeCeiling ?? [])].sort()).toEqual(
      [...CRD.approvalProperties.modeCeiling.enum].sort()
    )
  })
})

describe('the audited leaves', () => {
  it('are every approval property of the Host CRD fixture', () => {
    // `channels` and `tools` are read as structures: the channel leaves below,
    // and the per-tool overrides as a map.
    expect(Object.keys(CRD.approvalProperties).sort()).toEqual(
      [...TOP_LEVEL_FIELDS, 'channels', 'tools'].sort()
    )
  })

  it('cover every channel of the Host CRD fixture', () => {
    expect(Object.keys(CRD.approvalProperties.channels.properties).sort()).toEqual(
      [...CHANNEL_TYPES].sort()
    )
  })

  it('cover every field of each channel, approvers as counts', () => {
    const channels = Object.entries(CRD.approvalProperties.channels.properties)
    expect(channels.length).toBeGreaterThanOrEqual(4)
    for (const [type, schema] of channels) {
      expect(Object.keys(schema.properties).sort(), type).toEqual(
        [...CHANNEL_FIELDS, 'approvers'].sort()
      )
    }
  })
})
