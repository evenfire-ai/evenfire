import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { acceptWorkspacePublication, createWorkspace, invalidateWorkspace } from './workspace'

const service = {
  environmentKey: 'dev',
  restRouteBase: 'https://service.example.test/prefix',
  configuredRpcOrigin: null,
}
const birth = {
  rendererDocumentId: 'document',
  workspaceIncarnation: 'workspace',
  sandboxUiSessionEpoch: 7,
  accountId: 'member',
  editorService: service,
  birthSessionGeneration: 20,
}
const snapshot = {
  sandboxUiSessionEpoch: 7,
  accountId: 'member',
  editorService: service,
  sessionGeneration: 20,
}

describe('editor workspace lifetime', () => {
  it.each([{}, 12, true])(
    'rejects non-string account identity %s at birth and publication',
    accountId => {
      expect(() => createWorkspace({ ...birth, accountId } as never)).toThrow()
      expect(
        acceptWorkspacePublication(createWorkspace(birth), {
          ...snapshot,
          accountId,
          sandboxUiSessionEpoch: 8,
          sessionGeneration: 21,
        } as never).kind
      ).toBe('reject')
    }
  )
  it('never decreases the publication floor across arbitrary accepted generations', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 1000 })), generations => {
        let workspace = createWorkspace(birth)
        let expected = birth.birthSessionGeneration
        for (const generation of generations) {
          const result = acceptWorkspacePublication(workspace, {
            ...snapshot,
            sessionGeneration: generation,
          })
          if (generation < expected) {
            expect(result.kind).toBe('reject')
          } else {
            expect(result.kind).toBe('retain')
            if (result.kind !== 'retain') throw new Error('expected retained workspace')
            expected = generation
            workspace = result.workspace
            expect(workspace.generationFloor).toBe(expected)
            expect(workspace.identity).toEqual(birth)
          }
        }
      })
    )
  })

  it('retains the birth on same-lifetime publications and advances the publication floor', () => {
    const workspace = createWorkspace(birth)
    const accepted = acceptWorkspacePublication(workspace, { ...snapshot, sessionGeneration: 25 })
    expect(accepted.kind).toBe('retain')
    if (accepted.kind !== 'retain') throw new Error('expected retained workspace')
    expect(accepted.workspace.identity).toEqual(birth)
    expect(accepted.workspace.generationFloor).toBe(25)
    expect(
      acceptWorkspacePublication(accepted.workspace, { ...snapshot, sessionGeneration: 24 }).kind
    ).toBe('reject')
    expect(
      acceptWorkspacePublication(accepted.workspace, { ...snapshot, sessionGeneration: 25 }).kind
    ).toBe('retain')
  })

  it('never compares epoch to generation and rejects older lifetimes or same-epoch mismatched identity', () => {
    const workspace = createWorkspace(birth)
    expect(
      acceptWorkspacePublication(workspace, {
        ...snapshot,
        sandboxUiSessionEpoch: 6,
        sessionGeneration: 999,
      }).kind
    ).toBe('reject')
    expect(
      acceptWorkspacePublication(workspace, {
        ...snapshot,
        accountId: 'other',
        sessionGeneration: 21,
      }).kind
    ).toBe('reject')
    expect(
      acceptWorkspacePublication(workspace, {
        ...snapshot,
        editorService: { ...service, restRouteBase: `${service.restRouteBase}/child` },
        sessionGeneration: 21,
      }).kind
    ).toBe('reject')
    expect(
      acceptWorkspacePublication(workspace, {
        ...snapshot,
        sandboxUiSessionEpoch: 8,
        sessionGeneration: 21,
      }).kind
    ).toBe('replace')
  })

  it('retires only for an applicable generation strictly above the birth', () => {
    const workspace = createWorkspace(birth)
    expect(invalidateWorkspace(workspace, 'document', 'workspace', 19).kind).toBe('ignore')
    expect(invalidateWorkspace(workspace, 'document', 'workspace', 20).kind).toBe('ignore')
    expect(invalidateWorkspace(workspace, 'document', 'other', 21).kind).toBe('ignore')
    const result = invalidateWorkspace(workspace, 'document', 'workspace', 21)
    expect(result.kind).toBe('retire')
    if (result.kind !== 'retire') throw new Error('expected retirement')
    expect(result.generationFloor).toBe(21)
  })

  it('rejects invalid service bindings at birth and replacement without rewriting REST', () => {
    for (const restRouteBase of [
      'not a URL',
      'https://user:password@example.test',
      'file:///tmp/file',
    ]) {
      expect(() =>
        createWorkspace({ ...birth, editorService: { ...service, restRouteBase } })
      ).toThrow()
      expect(
        acceptWorkspacePublication(createWorkspace(birth), {
          ...snapshot,
          sandboxUiSessionEpoch: 8,
          editorService: { ...service, restRouteBase },
        }).kind
      ).toBe('reject')
    }
    for (const configuredRpcOrigin of [
      'not an origin',
      'https://rpc.example.test/path',
      'https://user:password@rpc.example.test',
    ]) {
      expect(() =>
        createWorkspace({ ...birth, editorService: { ...service, configuredRpcOrigin } })
      ).toThrow()
      expect(
        acceptWorkspacePublication(createWorkspace(birth), {
          ...snapshot,
          sandboxUiSessionEpoch: 8,
          editorService: { ...service, configuredRpcOrigin },
        }).kind
      ).toBe('reject')
    }
    expect(
      createWorkspace({ ...birth, editorService: { ...service, configuredRpcOrigin: 'null' } })
        .identity.editorService.configuredRpcOrigin
    ).toBe('null')
    expect(
      createWorkspace({
        ...birth,
        editorService: { ...service, configuredRpcOrigin: 'ftp://rpc.example.test' },
      }).identity.editorService.configuredRpcOrigin
    ).toBe('ftp://rpc.example.test')
    const prefix = 'https://SERVICE.example.test:443/scope'
    const valid = createWorkspace({
      ...birth,
      editorService: {
        ...service,
        restRouteBase: prefix,
        configuredRpcOrigin: 'https://rpc.example.test',
      },
    })
    expect(valid.identity.editorService.restRouteBase).toBe(prefix)
  })

  it('rejects invalid counters and preserves exact service identity', () => {
    const workspace = createWorkspace(birth)
    expect(
      acceptWorkspacePublication(workspace, { ...snapshot, sessionGeneration: NaN }).kind
    ).toBe('reject')
    expect(
      acceptWorkspacePublication(workspace, { ...snapshot, sandboxUiSessionEpoch: -1 }).kind
    ).toBe('reject')
    expect(
      acceptWorkspacePublication(workspace, {
        ...snapshot,
        editorService: { ...service, configuredRpcOrigin: 'https://rpc.example.test' },
      }).kind
    ).toBe('reject')
    expect(invalidateWorkspace(workspace, 'document', 'workspace', -1).kind).toBe('ignore')
  })
})
