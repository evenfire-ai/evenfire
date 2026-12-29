import { afterEach, expect, it, vi } from 'vitest'
import type { EditorSaveInput } from '../gfs/editorAuthority.js'

const electron = vi.hoisted(() => ({ expose: vi.fn(), invoke: vi.fn() }))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.expose },
  ipcRenderer: { invoke: electron.invoke, on: vi.fn(), off: vi.fn(), removeListener: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
}))
afterEach(() => {
  electron.expose.mockReset()
  electron.invoke.mockReset()
  vi.resetModules()
})

it('passes one typed editor Save invocation through preload without adding mutable authority', async () => {
  await import('../preload.js')
  const exposed = electron.expose.mock.calls.find(
    ([name]) => name === 'clerum'
  )?.[1] as typeof window.clerum
  const input: EditorSaveInput = {
    workspace: {
      rendererDocumentId: 'fixture-document',
      workspaceIncarnation: 'fixture-workspace',
      sandboxUiSessionEpoch: 1,
      accountId: 'fixture-account',
      editorService: {
        environmentKey: 'fixture-env',
        restRouteBase: 'https://api.example.test',
        configuredRpcOrigin: null,
      },
      birthSessionGeneration: 1,
    },
    entryIncarnation: 'fixture-entry',
    requestId: 'fixture-request',
    drive: 'main',
    resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    remainingMs: 1000,
    wallCutoffMs: 2000,
    text: 'abc',
    codec: { bom: false, newline: 'lf' },
    ifMatch: 0,
  }
  electron.invoke.mockResolvedValue({ kind: 'saved', version: 1 })
  await expect(exposed.gfs.editorSave(input)).resolves.toEqual({ kind: 'saved', version: 1 })
  expect(electron.invoke).toHaveBeenCalledExactlyOnceWith('gfs:editorSave', input)
})

it('opts the preview resolve into evidence on the existing channel', async () => {
  await import('../preload.js')
  const exposed = electron.expose.mock.calls.find(
    ([name]) => name === 'clerum'
  )?.[1] as typeof window.clerum
  const workspace: EditorSaveInput['workspace'] = {
    rendererDocumentId: 'fixture-document',
    workspaceIncarnation: 'fixture-workspace',
    sandboxUiSessionEpoch: 1,
    accountId: 'fixture-account',
    editorService: {
      environmentKey: 'fixture-env',
      restRouteBase: 'https://api.example.test',
      configuredRpcOrigin: null,
    },
    birthSessionGeneration: 1,
  }
  electron.invoke.mockResolvedValue({
    legacy: { kind: 'error', message: 'fixture-error' },
    editorEvidence: null,
  })
  await exposed.gfs.resolveWithEditorEvidence('fixture-uri', workspace)
  expect(electron.invoke).toHaveBeenCalledExactlyOnceWith('gfs:resolve', {
    uri: 'fixture-uri',
    editorWorkspace: workspace,
  })
})
