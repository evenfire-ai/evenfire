import { describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as YAML from 'yaml'

describe('host-context-controller-channels-runtime Role includes communicationchannels (#281)', () => {
  it('grants get/list/watch on communicationchannels.clerum.io', () => {
    const rbacPath = path.resolve(__dirname, '../../deploy/base/channels/rbac.yaml')
    const text = fs.readFileSync(rbacPath, 'utf-8')
    const docs = YAML.parseAllDocuments(text).map(d => d.toJSON())
    const role = docs.find(
      (d: any) =>
        d?.kind === 'Role' && d?.metadata?.name === 'host-context-controller-channels-runtime'
    )
    expect(role).toBeDefined()
    const rule = (
      role.rules as Array<{ apiGroups?: string[]; resources?: string[]; verbs?: string[] }>
    ).find(
      r => r.apiGroups?.includes('clerum.io') && r.resources?.includes('communicationchannels')
    )
    expect(rule).toBeDefined()
    // Strict equality — the test must catch privilege-escalation regressions
    // (e.g. adding `create`/`update`/`delete`). CC CRUD belongs to control-api,
    // not HCC.
    expect(rule!.verbs?.slice().sort()).toEqual(['get', 'list', 'watch'])
  })

  it('grants only the Secret verbs needed for per-host channel-reader runtime auth', () => {
    const rbacPath = path.resolve(__dirname, '../../deploy/base/channels/rbac.yaml')
    const text = fs.readFileSync(rbacPath, 'utf-8')
    const docs = YAML.parseAllDocuments(text).map(d => d.toJSON())
    const role = docs.find(
      (d: any) =>
        d?.kind === 'Role' && d?.metadata?.name === 'host-context-controller-channels-runtime'
    )
    expect(role).toBeDefined()
    const rule = (
      role.rules as Array<{ apiGroups?: string[]; resources?: string[]; verbs?: string[] }>
    ).find(r => r.apiGroups?.includes('') && r.resources?.includes('secrets'))
    expect(rule).toBeDefined()
    expect(rule!.verbs?.slice().sort()).toEqual([
      'create',
      'delete',
      'get',
      'list',
      'update',
      'watch',
    ])
    expect(rule!.verbs).not.toContain('patch')
  })
})

type PolicyRule = { apiGroups?: string[]; resources?: string[]; verbs?: string[] }

function loadChannelsRuntimeRole(): { rules: PolicyRule[] } {
  const rbacPath = path.resolve(__dirname, '../../deploy/base/channels/rbac.yaml')
  const text = fs.readFileSync(rbacPath, 'utf-8')
  const docs = YAML.parseAllDocuments(text).map(d => d.toJSON())
  // Liveness witness: the manifest parsed into documents and the Role exists.
  expect(docs.length).toBeGreaterThan(0)
  const role = docs.find(
    (d: any) =>
      d?.kind === 'Role' && d?.metadata?.name === 'host-context-controller-channels-runtime'
  )
  expect(role).toBeDefined()
  expect(Array.isArray(role.rules)).toBe(true)
  return role
}

function rulesFor(rules: PolicyRule[], apiGroup: string, resource: string): PolicyRule[] {
  return rules.filter(r => r.apiGroups?.includes(apiGroup) && r.resources?.includes(resource))
}

describe('host-context-controller-channels-runtime Role manages per-Host reader RBAC', () => {
  it('grants get/list/create/delete on the three kinds and update on roles and rolebindings only', () => {
    const role = loadChannelsRuntimeRole()
    for (const [apiGroup, resource, expected] of [
      // HCC never updates a ServiceAccount, so it holds no `update` on them.
      ['', 'serviceaccounts', ['create', 'delete', 'get', 'list']],
      ['rbac.authorization.k8s.io', 'roles', ['create', 'delete', 'get', 'list', 'update']],
      ['rbac.authorization.k8s.io', 'rolebindings', ['create', 'delete', 'get', 'list', 'update']],
    ] as const) {
      const matching = rulesFor(role.rules, apiGroup, resource)
      // One rule per resource, so a second rule cannot widen the verbs unseen.
      expect(matching, `${apiGroup}/${resource}`).toHaveLength(1)
      expect(matching[0].verbs?.slice().sort(), `${apiGroup}/${resource}`).toEqual(expected)
    }
  })

  it('grants no escalate or bind verb on roles or rolebindings', () => {
    const role = loadChannelsRuntimeRole()
    const rbacRules = role.rules.filter(r =>
      r.apiGroups?.some(group => group === 'rbac.authorization.k8s.io')
    )
    expect(rbacRules.length).toBeGreaterThan(0)
    for (const rule of rbacRules) {
      expect(rule.verbs).not.toContain('escalate')
      expect(rule.verbs).not.toContain('bind')
      expect(rule.verbs).not.toContain('*')
    }
  })
})

describe('host-context-controller-channels-runtime Role writes CommunicationChannel status', () => {
  it('grants exactly get and patch on communicationchannels/status', () => {
    const role = loadChannelsRuntimeRole()
    const matching = rulesFor(role.rules, 'clerum.io', 'communicationchannels/status')
    expect(matching).toHaveLength(1)
    expect(matching[0].verbs?.slice().sort()).toEqual(['get', 'patch'])
  })
})

describe('CommunicationChannel CRD declares status conditions', () => {
  it('declares status.conditions with type, status, reason, message and lastTransitionTime', () => {
    const crdPath = path.resolve(
      __dirname,
      '../../charts/clerum-crds/crds/communicationchannel.yaml'
    )
    const crd = YAML.parse(fs.readFileSync(crdPath, 'utf-8'))
    // Liveness witness: the CRD file parsed and is the CommunicationChannel CRD.
    expect(crd?.kind).toBe('CustomResourceDefinition')
    expect(crd?.spec?.names?.kind).toBe('CommunicationChannel')
    expect(crd.spec.versions).toHaveLength(1)
    const version = crd.spec.versions[0]
    expect(version.subresources?.status).toEqual({})

    const status = version.schema.openAPIV3Schema.properties.status
    expect(status?.type).toBe('object')
    const conditions = status.properties?.conditions
    expect(conditions?.type).toBe('array')
    const item = conditions.items
    expect(item.type).toBe('object')
    expect(item.required).toEqual(['type', 'status'])
    expect(Object.keys(item.properties).sort()).toEqual([
      'lastTransitionTime',
      'message',
      'reason',
      'status',
      'type',
    ])
    expect(item.properties.type.type).toBe('string')
    expect(item.properties.status).toMatchObject({
      type: 'string',
      enum: ['True', 'False', 'Unknown'],
    })
    expect(item.properties.reason.type).toBe('string')
    expect(item.properties.message.type).toBe('string')
    expect(item.properties.lastTransitionTime).toMatchObject({
      type: 'string',
      format: 'date-time',
    })
  })
})
