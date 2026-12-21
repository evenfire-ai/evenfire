import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const crdPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../charts/clerum-crds/crds/communicationchannel.yaml'
)

type Schema = {
  type?: string
  enum?: unknown[]
  default?: unknown
  nullable?: boolean
  required?: string[]
  properties?: Record<string, Schema>
}

function accessSchema(): Schema {
  const crd = parse(readFileSync(crdPath, 'utf8')) as {
    spec: { versions: Array<{ storage?: boolean; schema: { openAPIV3Schema: Schema } }> }
  }
  const stored = crd.spec.versions.filter(version => version.storage === true)
  expect(stored).toHaveLength(1)
  const access = stored[0]!.schema.openAPIV3Schema.properties?.spec?.properties?.access
  if (!access) throw new Error('communicationchannel.yaml has no spec.access')
  return access
}

/** Whether the API server keeps `access` as sent: required fields, known fields, type and enum. */
function admits(access: Record<string, unknown>): boolean {
  const schema = accessSchema()
  if ((schema.required ?? []).some(key => !(key in access))) return false
  return Object.entries(access).every(([key, value]) => {
    const property = schema.properties?.[key]
    if (!property) return false
    if (property.type === 'array') return Array.isArray(value)
    return typeof value === property.type && (property.enum?.includes(value) ?? true)
  })
}

describe('communicationchannel.yaml access mode', () => {
  it('admits both modes and a resource without the field, and refuses another value', () => {
    const list = { users: ['user-1'], teams: ['team-1'] }
    expect(admits({ mode: 'workspace' })).toBe(true)
    expect(admits({ mode: 'workspace', ...list })).toBe(true)
    expect(admits({ mode: 'members', ...list })).toBe(true)
    expect(admits(list)).toBe(true)
    expect(admits({})).toBe(true)
    for (const mode of ['everyone', 'Workspace', '', null]) {
      expect(admits({ mode, ...list })).toBe(false)
    }
  })

  it('has no default, so an existing channel keeps no mode', () => {
    const mode = accessSchema().properties?.mode
    expect(mode?.type).toBe('string')
    expect(mode?.enum).toEqual(['workspace', 'members'])
    expect(mode).not.toHaveProperty('default')
    expect(mode).not.toHaveProperty('nullable')
    expect(accessSchema()).not.toHaveProperty('default')
  })
})
