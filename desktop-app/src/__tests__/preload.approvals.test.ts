import { afterEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
}))

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: { invoke: electron.invoke, off: vi.fn(), on: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
}))

afterEach(() => {
  electron.exposeInMainWorld.mockReset()
  electron.invoke.mockReset()
  vi.resetModules()
})

async function exposedApprovals() {
  await import('../preload.js')
  const exposed = electron.exposeInMainWorld.mock.calls.find(([name]) => name === 'clerum')?.[1]
  return (exposed as typeof window.clerum).approvals
}

describe('preload approvals', () => {
  it('decide sends the decision and its note as they were given', async () => {
    const approvals = await exposedApprovals()

    await approvals.decide('approval-1', 'deny', 'not this release')

    expect(electron.invoke.mock.calls).toEqual([
      [
        'approvals:decide',
        { approvalId: 'approval-1', decision: 'deny', note: 'not this release' },
      ],
    ])
  })

  it('listPending sends the requested limit', async () => {
    const approvals = await exposedApprovals()

    await approvals.listPending(7)

    expect(electron.invoke.mock.calls).toEqual([['approvals:listPending', { limit: 7 }]])
  })
})
