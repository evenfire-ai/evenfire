import { expect, it, vi } from 'vitest'
import { EditorDocumentOwner } from './documentOwner'
import { EditorEntryReadOwner } from './entry'

function captureOpenDecision(owner: EditorEntryReadOwner, revision: () => number) {
  owner.setConflictDecisionOpen(true)
  return owner.captureConflictDecision(revision)
}

it.each([false, true])(
  'uses the exact chosen remote version for one explicit Save (local edit: %s)',
  async editAfterChoice => {
    const resource = { resourceId: 'resource', drive: 'main', name: 'note.md' } as never
    const content = (text: string, version: number) => ({
      kind: 'content' as const,
      text,
      version,
      bytes: new TextEncoder().encode(text),
      codec: { bom: false, newline: 'lf' as const },
      resource,
    })
    const read = vi
      .fn()
      .mockResolvedValueOnce(content('base', 1))
      .mockResolvedValueOnce(content('remote', 2))
    const send = vi.fn(async (_snapshot: unknown) => ({ kind: 'refused' as const }))
    const owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    const choice = owner as unknown as {
      captureConflictDecision: (revision: () => number) => object | null
      continueObserved: (receipt: object, current: () => boolean) => boolean
    }
    try {
      owner.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      const input = owner.attachInput(
        () => true,
        () => 0
      )!
      owner.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      expect(owner.view()).toMatchObject({ text: 'base', revision: 0, verifiedFloor: 2 })
      expect(choice.continueObserved({}, () => true)).toBe(false)
      const canceled = captureOpenDecision(owner, () => 0)!
      expect(choice.continueObserved(canceled, () => false)).toBe(false)
      expect(choice.continueObserved(canceled, () => true)).toBe(false)
      const receipt = captureOpenDecision(owner, () => 0)
      expect(receipt).not.toBeNull()
      expect(choice.continueObserved(receipt!, () => true)).toBe(true)
      expect(owner.hasUnresolvedText()).toBe(true)
      expect(send).not.toHaveBeenCalled()
      if (editAfterChoice) expect(input.accept(0, 'local edit')).toBe(true)
      expect(
        owner.startSave({
          canSave: () => true,
          eligibilityRevision: () => 0,
          canAttribute: () => true,
          attributionRevision: () => 0,
          budgetMs: 300_000,
          send,
        })
      ).toBe('started')
      expect(send).toHaveBeenCalledOnce()
      expect(send.mock.calls[0]![0]).toMatchObject({
        ifMatch: 2,
        text: editAfterChoice ? 'local edit' : 'base',
        codec: { bom: false, newline: 'lf' },
      })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    } finally {
      owner.dispose()
    }
  }
)

it('rejects stale decisions and does not transfer a choice to a newer equal-text version', async () => {
  const resource = { resourceId: 'resource', drive: 'main', name: 'note.md' } as never
  const content = (text: string, version: number) => ({
    kind: 'content' as const,
    text,
    version,
    bytes: new TextEncoder().encode(text),
    codec: { bom: false, newline: 'lf' as const },
    resource,
  })
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('remote', 2))
    .mockResolvedValueOnce(content('remote', 3))
  const send = vi.fn(async (_snapshot: unknown) => ({ kind: 'refused' as const }))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    let interaction = 0
    const stale = captureOpenDecision(owner, () => interaction)!
    interaction += 1
    expect(owner.continueObserved(stale, () => true)).toBe(false)
    const receipt = captureOpenDecision(owner, () => interaction)!
    expect(owner.continueObserved(receipt, () => true)).toBe(true)
    owner.setConflictDecisionOpen(false)
    expect(owner.hasUnresolvedText()).toBe(true)
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(owner.view()).toMatchObject({ text: 'base', verifiedFloor: 3 })
    expect(owner.hasUnresolvedText()).toBe(false)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send,
      })
    ).toBe('unavailable')
    expect(send).not.toHaveBeenCalled()
  } finally {
    owner.dispose()
  }
})

it('preserves a choice across an identical observation and blocks reuse after a conflict', async () => {
  const resource = { resourceId: 'resource', drive: 'main', name: 'note.md' } as never
  const content = (text: string, version: number) => ({
    kind: 'content' as const,
    text,
    version,
    bytes: new TextEncoder().encode(text),
    codec: { bom: false, newline: 'lf' as const },
    resource,
  })
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValue(content('remote', 2))
  const send = vi.fn(async (_snapshot: unknown) => ({ kind: 'conflict' as const }))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const receipt = captureOpenDecision(owner, () => 0)!
    expect(owner.continueObserved(receipt, () => true)).toBe(true)
    owner.setConflictDecisionOpen(false)
    expect(owner.captureConflictDecision(() => 0)).toBeNull()
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(owner.captureConflictDecision(() => 0)).toBeNull()
    const options = {
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send,
    }
    expect(owner.startSave(options)).toBe('started')
    expect(send.mock.calls[0]![0]).toMatchObject({ ifMatch: 2, text: 'base' })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(owner.startSave(options)).toBe('unavailable')
    expect(send).toHaveBeenCalledOnce()
  } finally {
    owner.dispose()
  }
})

it('does not offer an older observation after attributable Save advances the base', async () => {
  const resource = { resourceId: 'resource', drive: 'main', name: 'note.md' } as never
  const content = (text: string, version: number) => ({
    kind: 'content' as const,
    text,
    version,
    bytes: new TextEncoder().encode(text),
    codec: { bom: false, newline: 'lf' as const },
    resource,
  })
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('remote', 2))
    .mockResolvedValueOnce(content('new remote', 4))
  const send = vi.fn(async (_snapshot: unknown) => ({ kind: 'saved' as const, version: 3 }))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const receipt = captureOpenDecision(owner, () => 0)!
    expect(owner.continueObserved(receipt, () => true)).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send,
      })
    ).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(send.mock.calls[0]![0]).toMatchObject({ ifMatch: 2, text: 'base' })
    expect(owner.view()).toMatchObject({ text: 'base', verifiedFloor: 3 })
    expect(owner.captureConflictDecision(() => 0)).toBeNull()
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(owner.view()).toMatchObject({ text: 'base', verifiedFloor: 4 })
    expect(captureOpenDecision(owner, () => 0)).not.toBeNull()
  } finally {
    owner.dispose()
  }
})

it('does not dispatch a chosen Save when authority is concealed during admission', async () => {
  const resource = { resourceId: 'resource', drive: 'main', name: 'note.md' } as never
  const content = (text: string, version: number) => ({
    kind: 'content' as const,
    text,
    version,
    bytes: new TextEncoder().encode(text),
    codec: { bom: false, newline: 'lf' as const },
    resource,
  })
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('remote', 2))
  const send = vi.fn(async (_snapshot: unknown) => ({ kind: 'refused' as const }))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(owner.continueObserved(captureOpenDecision(owner, () => 0)!, () => true)).toBe(true)
    expect(
      owner.startSave({
        canSave: () => {
          owner.conceal()
          return true
        },
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send,
      })
    ).toBe('unavailable')
    expect(owner.view()).toEqual({ kind: 'concealed' })
    expect(send).not.toHaveBeenCalled()
    expect(owner.hasUnresolvedText()).toBe(true)
  } finally {
    owner.dispose()
  }
})

it('advances an equal-byte base version without replacing a dirty draft or asking for consent', async () => {
  const resource = { resourceId: 'resource', drive: 'main', name: 'note.md' } as never
  const content = (text: string, version: number) => ({
    kind: 'content' as const,
    text,
    version,
    bytes: new TextEncoder().encode(text),
    codec: { bom: false, newline: 'lf' as const },
    resource,
  })
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('base', 2))
  const send = vi.fn(async (_snapshot: unknown) => ({ kind: 'refused' as const }))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'local draft')
    ).toBe(true)
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(owner.view()).toMatchObject({ text: 'local draft', revision: 1, verifiedFloor: 2 })
    expect(owner.captureConflictDecision(() => 0)).toBeNull()
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send,
      })
    ).toBe('started')
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]![0]).toMatchObject({ ifMatch: 2, text: 'local draft' })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  } finally {
    owner.dispose()
  }
})

it('reconsiders an equal-byte observation held during a Save after the attempt settles', async () => {
  const resource = { resourceId: 'resource', drive: 'main', name: 'note.md' } as never
  const content = (text: string, version: number) => ({
    kind: 'content' as const,
    text,
    version,
    bytes: new TextEncoder().encode(text),
    codec: { bom: false, newline: 'lf' as const },
    resource,
  })
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('base', 2))
  let finish!: (value: { kind: 'refused' }) => void
  const send = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<{ kind: 'refused' }>(resolve => {
          finish = resolve
        })
    )
    .mockResolvedValue({ kind: 'refused' })
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'local draft')
    ).toBe(true)
    const options = {
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send,
    }
    expect(owner.startSave(options)).toBe('started')
    expect(send.mock.calls[0]![0]).toMatchObject({ ifMatch: 1 })
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(owner.view()).toMatchObject({ text: 'local draft', verifiedFloor: 2 })
    finish({ kind: 'refused' })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(owner.startSave(options)).toBe('started')
    expect(send.mock.calls[1]![0]).toMatchObject({ ifMatch: 2, text: 'local draft' })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  } finally {
    owner.dispose()
  }
})

it('counts a clean draft with a current overwrite choice as document-owned unresolved work', async () => {
  const documentOwner = new EditorDocumentOwner()
  const service = {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  }
  documentOwner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    } as never,
    documentOwner.capture()
  )
  const workspace = documentOwner.getWorkspace()!
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const resource = { resourceId, drive: 'main', name: 'note.md' } as never
  const content = (text: string, version: number) => ({
    kind: 'content' as const,
    text,
    version,
    bytes: new TextEncoder().encode(text),
    codec: { bom: false, newline: 'lf' as const },
    resource,
  })
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('remote', 2))
    .mockResolvedValueOnce(content('remote', 3))
  const admitted = documentOwner.admitReadEntry(
    workspaceId,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const reader = admitted.entry.value.reader
  try {
    reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(documentOwner.hasReadOwnerObligations()).toBe(false)
    expect(reader.continueObserved(captureOpenDecision(reader, () => 0)!, () => true)).toBe(true)
    reader.setConflictDecisionOpen(false)
    expect(reader.view()).toMatchObject({ text: 'base', revision: 0 })
    expect(documentOwner.hasReadOwnerObligations()).toBe(true)
    expect(documentOwner.retireReadEntry(workspaceId, admitted.entry)).toBe(false)
    reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(reader.view()).toMatchObject({ text: 'base', revision: 0, verifiedFloor: 3 })
    expect(documentOwner.hasReadOwnerObligations()).toBe(false)
  } finally {
    documentOwner.destroy()
  }
})

it('keeps a pending decision across an identical observation but clears it on disposal', async () => {
  const resource = { resourceId: 'resource', drive: 'main', name: 'note.md' } as never
  const content = (text: string, version: number) => ({
    kind: 'content' as const,
    text,
    version,
    bytes: new TextEncoder().encode(text),
    codec: { bom: false, newline: 'lf' as const },
    resource,
  })
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValue(content('remote', 2))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const receipt = captureOpenDecision(owner, () => 0)!
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(owner.continueObserved(receipt, () => true)).toBe(true)
  } finally {
    owner.dispose()
  }

  const nextRead = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('remote', 2))
  const next = new EditorEntryReadOwner({
    read: nextRead,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  next.start()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  next.start()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  const stale = captureOpenDecision(next, () => 0)!
  next.dispose()
  const decide = vi.fn(() => true)
  expect(next.continueObserved(stale, decide)).toBe(false)
  expect(decide).not.toHaveBeenCalled()
})
