import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

// Parses charts/clerum-crds/crds/host.yaml like crd.approvalModeSchema.test.ts.
// spec.subAgents is the helper sub-agents feature switch; apiextensions/v1
// prunes unknown fields, so the CRD must declare it before anything writes it.
const crdsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../charts/clerum-crds/crds')
const hostYamlPath = resolve(crdsDir, 'host.yaml')

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function specProperties(): Record<string, unknown> {
  const versions = asRecord(parse(readFileSync(hostYamlPath, 'utf8')))?.spec
  const list = asRecord(versions)?.versions
  if (!Array.isArray(list)) throw new Error('host.yaml has no spec.versions')
  const stored = list.find(version => asRecord(version)?.storage === true) ?? list[0]
  const openApi = asRecord(asRecord(asRecord(stored)?.schema)?.openAPIV3Schema)
  const props = asRecord(asRecord(asRecord(openApi?.properties)?.spec)?.properties)
  if (!props) throw new Error('host.yaml has no spec properties')
  return props
}

describe('host.yaml spec.subAgents schema', () => {
  it('defines spec.subAgents with defaults and bounds', () => {
    const s = asRecord(specProperties().subAgents)
    const props = asRecord(s?.properties)
    expect(s?.type).toBe('object')
    // Helpers are on by default. mcp-host reads an absent block as on, so the
    // block itself carries no default and stays absent in a stored Host.
    expect(s).not.toHaveProperty('default')
    expect(props?.enabled).toEqual(expect.objectContaining({ type: 'boolean', default: true }))
    expect(props?.helperApprovalCards).toEqual(
      expect.objectContaining({ type: 'boolean', default: false })
    )
    expect(props?.helperTimeoutSeconds).toEqual(
      expect.objectContaining({ type: 'integer', minimum: 30, maximum: 900, default: 900 })
    )
  })
})
