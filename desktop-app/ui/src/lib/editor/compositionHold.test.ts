import { expect, it, vi } from 'vitest'
import { EditorDocumentOwner } from './documentOwner'
import { EditorEntryReadOwner } from './entry'

type Input = NonNullable<ReturnType<EditorEntryReadOwner['attachInput']>>
type Composition = NonNullable<ReturnType<Input['beginComposition']>>

it.each([false, true])(
  'does not let an old presentation cleanup retire a newer attachment (intermediate replacement: %s)',
  replacement => {
    const owner = new EditorDocumentOwner()
    const token = Symbol('presentation')
    try {
      const oldCleanup = owner.attachPresentation(token)
      if (replacement) owner.attachPresentation(Symbol('intermediate'))
      const currentCleanup = owner.attachPresentation(token)
      oldCleanup()
      expect(owner.isCurrentPresentation(token)).toBe(true)
      currentCleanup()
      expect(owner.isCurrentPresentation(token)).toBe(false)
    } finally {
      owner.destroy()
    }
  }
)

it('publishes each close-hold acquire and exact release to owner subscribers', () => {
  const owner = new EditorDocumentOwner()
  const listener = vi.fn()
  const unsubscribe = owner.subscribe(listener)
  try {
    const hold = owner.holdCloseDecision()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(owner.getSnapshot()).toBe(1)

    hold.release()
    expect(listener).toHaveBeenCalledTimes(2)
    expect(owner.getSnapshot()).toBe(2)

    hold.release()
    expect(listener).toHaveBeenCalledTimes(2)
    expect(owner.getSnapshot()).toBe(2)
    expect(owner.hasEditorCloseInteraction()).toBe(false)
  } finally {
    unsubscribe()
    owner.destroy()
  }
})

it('allows only the sole current close hold to complete its tab interaction', () => {
  const owner = new EditorDocumentOwner()
  const first = owner.holdCloseDecision()
  const second = owner.holdCloseDecision()
  try {
    expect(owner.hasEditorCloseInteraction()).toBe(true)
    expect(owner.canCompleteCloseDecision(first.token)).toBe(false)
    expect(owner.canCompleteCloseDecision(second.token)).toBe(false)
    second.release()
    expect(owner.canCompleteCloseDecision(first.token)).toBe(true)
    first.release()
    expect(owner.canCompleteCloseDecision(first.token)).toBe(false)
  } finally {
    first.release()
    second.release()
    owner.destroy()
  }
})

async function ready() {
  const owner = new EditorEntryReadOwner({
    read: async () => ({
      kind: 'content',
      text: 'base',
      version: 1,
      bytes: new TextEncoder().encode('base'),
      codec: { bom: false, newline: 'lf' },
      resource: { resourceId: 'resource', drive: 'main', name: 'note.md' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  const input = owner.attachInput(
    () => true,
    () => 0
  ) as Input
  return { owner, input }
}

it('holds local input and save until a current composition commits exactly once', async () => {
  const { owner, input } = await ready()
  const send = vi.fn(async () => ({ kind: 'refused' as const }))
  try {
    expect(input.accept(0, 'dirty')).toBe(true)
    const composition = input.beginComposition()!
    expect(owner.hasUnresolvedText()).toBe(true)
    expect(input.accept(1, 'intermediate')).toBe(false)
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
    expect(composition.commit(1, 'final')).toBe(true)
    expect(composition.commit(1, 'duplicate')).toBe(false)
    expect(owner.view()).toMatchObject({ text: 'final', revision: 2 })
  } finally {
    owner.dispose()
  }
})

it('retains an unfinished composition even when the accepted draft is clean', async () => {
  const { owner, input } = await ready()
  try {
    expect(owner.hasUnresolvedText()).toBe(false)
    const hold = input.beginComposition()!
    expect(owner.hasUnresolvedText()).toBe(true)
    expect(hold.abandon()).toBe(true)
    expect(owner.hasUnresolvedText()).toBe(false)
    expect(owner.view()).toMatchObject({ text: 'base', revision: 0 })
  } finally {
    owner.dispose()
  }
})

it.each(['conceal', 'detach'] as const)(
  'fences old completion on %s and retains a text-free hold until exact abandonment',
  async action => {
    const { owner, input } = await ready()
    try {
      expect(input.accept(0, 'private draft')).toBe(true)
      const composition = input.beginComposition()!
      const token = owner.captureComposition()!
      owner[action]()
      expect(composition.commit(1, 'stale preedit')).toBe(false)
      expect(owner.hasUnresolvedText()).toBe(true)
      expect(composition.abandon()).toBe(false)
      if (action === 'conceal') {
        // Concealment fences the native preedit but retains a text-free
        // obligation for the explicit concealed-work resolution path.
        expect(owner.captureComposition()).toBe(token)
        expect(owner.abandonComposition(token)).toBe(true)
      } else {
        expect(owner.abandonComposition(token)).toBe(true)
      }
      expect(composition.abandon()).toBe(false)
      if (action === 'detach') owner.attach()
      owner.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      expect(owner.view()).toMatchObject({ text: 'private draft', revision: 1 })
    } finally {
      owner.dispose()
    }
  }
)

it('does not let an old abandonment answer clear a newer composition', async () => {
  const { owner, input } = await ready()
  try {
    const old = input.beginComposition()!
    expect(old.abandon()).toBe(true)
    const currentInput = owner.attachInput(
      () => true,
      () => 0
    ) as Input
    const current = currentInput.beginComposition()!
    expect(old.abandon()).toBe(false)
    expect(owner.hasUnresolvedText()).toBe(true)
    expect(current.commit(0, 'new')).toBe(true)
    expect(owner.view()).toMatchObject({ text: 'new', revision: 1 })
  } finally {
    owner.dispose()
  }
})

it('fences ordinary callbacks from an abandoned mount while a fresh mount remains usable', async () => {
  const { owner, input } = await ready()
  try {
    const hold = input.beginComposition()!
    expect(hold.abandon()).toBe(true)
    expect(input.accept(0, 'stale preedit')).toBe(false)
    expect(owner.view()).toMatchObject({ text: 'base', revision: 0 })
    const current = owner.attachInput(
      () => true,
      () => 0
    ) as Input
    expect(current.accept(0, 'fresh')).toBe(true)
    expect(owner.view()).toMatchObject({ text: 'fresh', revision: 1 })
  } finally {
    owner.dispose()
  }
})

it('does not dispatch when a composition begins during Save eligibility checking', async () => {
  const { owner, input } = await ready()
  const send = vi.fn(async () => ({ kind: 'refused' as const }))
  try {
    expect(input.accept(0, 'dirty')).toBe(true)
    let hold: Composition | null = null
    expect(
      owner.startSave({
        canSave: () => {
          hold = input.beginComposition()
          return true
        },
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send,
      })
    ).toBe('unavailable')
    expect(hold).not.toBeNull()
    expect(send).not.toHaveBeenCalled()
    expect(owner.hasUnresolvedText()).toBe(true)
  } finally {
    owner.dispose()
  }
})

it('preserves the hold but rejects its final input after mount disposal', async () => {
  const { owner, input } = await ready()
  try {
    const hold = input.beginComposition()!
    const token = owner.captureComposition()!
    input.dispose()
    expect(hold.commit(0, 'stale')).toBe(false)
    expect(owner.hasUnresolvedText()).toBe(true)
    expect(hold.abandon()).toBe(false)
    expect(owner.abandonComposition(token)).toBe(true)
    expect(owner.hasUnresolvedText()).toBe(false)
    expect(owner.view()).toMatchObject({ text: 'base', revision: 0 })
  } finally {
    owner.dispose()
  }
})

it('rejects a composition final input after an external eligibility revision', async () => {
  const { owner, input } = await ready()
  try {
    input.dispose()
    let revision = 0
    const current = owner.attachInput(
      () => true,
      () => revision
    ) as Input
    const hold = current.beginComposition()!
    const token = owner.captureComposition()!
    revision += 1
    expect(hold.commit(0, 'stale')).toBe(false)
    expect(owner.hasUnresolvedText()).toBe(true)
    expect(hold.abandon()).toBe(false)
    expect(owner.abandonComposition(token)).toBe(true)
    expect(owner.view()).toMatchObject({ text: 'base', revision: 0 })
  } finally {
    owner.dispose()
  }
})

it('retains the composition hold when an earlier in-flight Save settles', async () => {
  const { owner, input } = await ready()
  let finish!: (value: { kind: 'refused' }) => void
  const send = vi.fn(
    () =>
      new Promise<{ kind: 'refused' }>(resolve => {
        finish = resolve
      })
  )
  try {
    expect(input.accept(0, 'dirty')).toBe(true)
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
    const hold = input.beginComposition()!
    finish({ kind: 'refused' })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(owner.saveResult()).toEqual({ kind: 'refused' })
    expect(owner.captureComposition()).not.toBeNull()
    expect(hold.commit(1, 'after save')).toBe(true)
    expect(owner.view()).toMatchObject({ text: 'after save', revision: 2 })
  } finally {
    owner.dispose()
  }
})

it('records a newer observation during composition without replacing accepted input', async () => {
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
    const input = owner.attachInput(
      () => true,
      () => 0
    ) as Input
    expect(input.accept(0, 'draft')).toBe(true)
    const hold = input.beginComposition()!
    expect(owner.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(owner.view()).toMatchObject({ text: 'draft', revision: 1, verifiedFloor: 2 })
    expect(hold.commit(1, 'draft final')).toBe(true)
    expect(owner.view()).toMatchObject({ text: 'draft final', revision: 2, verifiedFloor: 2 })
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    owner.dispose()
  }
})

it('disposes a hold and rejects its callbacks when the entry is actually disposed', async () => {
  const { owner, input } = await ready()
  const hold = input.beginComposition()!
  expect(owner.captureComposition()).not.toBeNull()
  owner.dispose()
  expect(owner.captureComposition()).toBeNull()
  expect(hold.commit(0, 'stale')).toBe(false)
  expect(hold.abandon()).toBe(false)
})

it('lets the document resolve an exact concealed hold after its mount handle is lost', async () => {
  const owner = new EditorDocumentOwner()
  const service = {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  }
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member', teamId: 'team-a' },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    } as never,
    owner.capture()
  )
  const workspace = owner.getWorkspace()!
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const admitted = owner.admitReadEntry(
    workspaceId,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 1,
        bytes: new TextEncoder().encode('base'),
        codec: { bom: false, newline: 'lf' },
        resource: { resourceId, drive: 'main', name: 'note.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const entry = admitted.entry
  const reader = entry.value.reader
  try {
    reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const input = reader.attachInput(
      () => true,
      () => 0
    ) as Input
    expect(input.accept(0, 'private draft')).toBe(true)
    expect(owner.hasReadOwnerObligations()).toBe(true)
    expect(input.beginComposition()).not.toBeNull()
    const firstPresentation = Symbol('first presentation')
    owner.attachPresentation(firstPresentation)
    const priorPresentation = owner.captureEntryComposition(workspaceId, entry.id)!
    owner.attachPresentation(Symbol('replacement presentation'))
    owner.attachPresentation(firstPresentation)
    expect(owner.abandonEntryComposition(workspaceId, entry.id, priorPresentation)).toBe(false)
    const wrongEntry = owner.captureEntryComposition(workspaceId, entry.id)!
    expect(owner.abandonEntryComposition(workspaceId, 'wrong-entry', wrongEntry)).toBe(false)
    expect(owner.abandonEntryComposition(workspaceId, entry.id, wrongEntry)).toBe(false)
    const priorBinding = owner.captureEntryComposition(workspaceId, entry.id)!
    owner.publish(
      {
        authenticated: true,
        me: { id: 'member', teamId: 'team-b' },
        sessionGeneration: 2,
        sandboxUiSessionEpoch: 1,
        editorService: service,
      } as never,
      owner.capture()
    )
    expect(owner.abandonEntryComposition(workspaceId, entry.id, priorBinding)).toBe(false)
    const staleReceipt = owner.captureEntryComposition(workspaceId, entry.id)!
    input.dispose()
    expect(owner.abandonEntryComposition(workspaceId, entry.id, staleReceipt)).toBe(false)
    const beforeConcealment = owner.captureEntryComposition(workspaceId, entry.id)!
    reader.conceal()
    expect(owner.abandonEntryComposition(workspaceId, entry.id, beforeConcealment)).toBe(false)
    const receipt = owner.captureEntryComposition(workspaceId, entry.id)!
    expect(receipt).not.toBe(beforeConcealment)
    expect(owner.retireReadEntry(workspaceId, entry)).toBe(false)
    expect(owner.retireConcealedEntry(workspaceId, entry.id, () => true)).toBe(false)
    expect(owner.captureHiddenAbandonment(workspaceId, entry.id, () => 0)).toBeNull()
    expect(owner.classifyEntry(workspaceId, entry.id)).toBe('live')
    expect(reader.captureComposition()).not.toBeNull()
    expect(owner.hasReadOwnerObligations()).toBe(true)
    reader.detach()
    expect(owner.hasReadOwnerObligations()).toBe(true)
    reader.attach()
    expect(owner.abandonEntryComposition(workspaceId, entry.id, receipt)).toBe(false)
    expect(owner.captureHiddenAbandonment(workspaceId, entry.id, () => 0)).toBeNull()
    expect(owner.retireReadEntry(workspaceId, entry)).toBe(false)
    reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(reader.view()).toMatchObject({ text: 'private draft', revision: 1 })
    const currentComposition = owner.captureEntryComposition(workspaceId, entry.id)!
    expect(owner.abandonEntryComposition(workspaceId, entry.id, currentComposition)).toBe(true)
    reader.conceal()
    const canceled = owner.captureHiddenAbandonment(workspaceId, entry.id, () => 0)!
    expect(canceled.requiresRemoteRiskWarning).toBe(false)
    expect(owner.applyHiddenAbandonment(workspaceId, entry.id, canceled, false, () => false)).toBe(
      false
    )
    const noRisk = owner.captureHiddenAbandonment(workspaceId, entry.id, () => 0)!
    expect(noRisk.requiresRemoteRiskWarning).toBe(false)
    expect(owner.applyHiddenAbandonment(workspaceId, entry.id, noRisk, false, () => true)).toBe(
      true
    )
    expect(owner.classifyEntry(workspaceId, entry.id)).toBe('absent')
    expect(owner.hasReadOwnerObligations()).toBe(false)
  } finally {
    owner.destroy()
  }
})

it('does not retire a clean entry while its composition is unresolved', async () => {
  const owner = new EditorDocumentOwner()
  const service = {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  }
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    } as never,
    owner.capture()
  )
  const workspace = owner.getWorkspace()!
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const admitted = owner.admitReadEntry(
    workspaceId,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 1,
        bytes: new TextEncoder().encode('base'),
        codec: { bom: false, newline: 'lf' },
        resource: { resourceId, drive: 'main', name: 'note.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const entry = admitted.entry
  try {
    entry.value.reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const input = entry.value.reader.attachInput(
      () => true,
      () => 0
    ) as Input
    expect(owner.hasReadOwnerObligations()).toBe(false)
    expect(input.beginComposition()).not.toBeNull()
    expect(owner.hasReadOwnerObligations()).toBe(true)
    expect(owner.retireReadEntry(workspaceId, entry)).toBe(false)
    const receipt = owner.captureEntryComposition(workspaceId, entry.id)!
    expect(owner.abandonEntryComposition(workspaceId, entry.id, receipt)).toBe(true)
    expect(owner.hasReadOwnerObligations()).toBe(false)
    expect(owner.retireReadEntry(workspaceId, entry)).toBe(true)
  } finally {
    owner.destroy()
  }
})

it.each(['refused', 'unknown'] as const)(
  'does not retire a concealed entry while its Save is active, then permits a fresh resolution after %s',
  async result => {
    const owner = new EditorDocumentOwner()
    const service = {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    }
    owner.publish(
      {
        authenticated: true,
        me: { id: 'member' },
        sessionGeneration: 1,
        sandboxUiSessionEpoch: 1,
        editorService: service,
      } as never,
      owner.capture()
    )
    const workspace = owner.getWorkspace()!
    const workspaceId = workspace.workspace.identity.workspaceIncarnation
    const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const admitted = owner.admitReadEntry(
      workspaceId,
      workspace.registry.begin()!,
      { drive: 'main', resourceId },
      () => true,
      {
        read: async () => ({
          kind: 'content',
          text: 'base',
          version: 1,
          bytes: new TextEncoder().encode('base'),
          codec: { bom: false, newline: 'lf' },
          resource: { resourceId, drive: 'main', name: 'note.md' } as never,
        }),
        isCurrent: () => true,
        canRead: () => true,
        canExpose: () => true,
        accepts: () => true,
        onSessionExpired: () => {},
      }
    )
    if (admitted.kind !== 'admitted') throw new Error('expected admission')
    const entry = admitted.entry
    const reader = entry.value.reader
    let finish!: (value: { kind: 'refused' | 'unknown' }) => void
    const send = vi.fn(
      () =>
        new Promise<{ kind: 'refused' | 'unknown' }>(resolve => {
          finish = resolve
        })
    )
    try {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      const input = reader.attachInput(
        () => true,
        () => 0
      )!
      expect(input.accept(0, 'private draft')).toBe(true)
      expect(
        reader.startSave({
          canSave: () => true,
          eligibilityRevision: () => 0,
          canAttribute: () => true,
          attributionRevision: () => 0,
          budgetMs: 300_000,
          send,
        })
      ).toBe('started')
      expect(input.accept(1, 'base')).toBe(true)
      expect(owner.hasReadOwnerObligations()).toBe(true)
      reader.conceal()
      expect(owner.retireConcealedEntry(workspaceId, entry.id, () => true)).toBe(false)
      expect(owner.classifyEntry(workspaceId, entry.id)).toBe('live')
      const stale = owner.captureHiddenAbandonment(workspaceId, entry.id, () => 0)!
      expect(stale.requiresRemoteRiskWarning).toBe(true)
      finish({ kind: result })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      expect(owner.applyHiddenAbandonment(workspaceId, entry.id, stale, true, () => true)).toBe(
        false
      )
      expect(reader.mayStillChange()).toBe(result === 'unknown')
      expect(owner.hasReadOwnerObligations()).toBe(false)
      if (result === 'unknown') {
        expect(owner.retireConcealedEntry(workspaceId, entry.id, () => true)).toBe(false)
        const receipt = owner.captureHiddenAbandonment(workspaceId, entry.id, () => 0)!
        expect(receipt.requiresRemoteRiskWarning).toBe(true)
        expect(owner.applyHiddenAbandonment(workspaceId, entry.id, receipt, true, () => true)).toBe(
          true
        )
      } else expect(owner.retireConcealedEntry(workspaceId, entry.id, () => true)).toBe(true)
    } finally {
      owner.destroy()
    }
  }
)

it('allows an exact warned hidden abandonment of an active Save and fences its late result', async () => {
  const owner = new EditorDocumentOwner()
  const service = {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  }
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    } as never,
    owner.capture()
  )
  const workspace = owner.getWorkspace()!
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const admitted = owner.admitReadEntry(
    workspaceId,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 1,
        bytes: new TextEncoder().encode('base'),
        codec: { bom: false, newline: 'lf' },
        resource: { resourceId, drive: 'main', name: 'note.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const entry = admitted.entry
  const reader = entry.value.reader
  const siblingId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  const sibling = owner.admitReadEntry(
    workspaceId,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: siblingId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'sibling',
        version: 1,
        bytes: new TextEncoder().encode('sibling'),
        codec: { bom: false, newline: 'lf' },
        resource: { resourceId: siblingId, drive: 'main', name: 'other.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (sibling.kind !== 'admitted') throw new Error('expected sibling')
  let finish!: (value: { kind: 'saved'; version: number }) => void
  const send = vi.fn(
    () =>
      new Promise<{ kind: 'saved'; version: number }>(resolve => {
        finish = resolve
      })
  )
  const resolver = owner
  try {
    reader.start()
    sibling.entry.value.reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const siblingInput = sibling.entry.value.reader.attachInput(
      () => true,
      () => 0
    )!
    expect(siblingInput.beginComposition()).not.toBeNull()
    const siblingReceipt = owner.captureEntryComposition(workspaceId, sibling.entry.id)!
    expect(
      reader
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'private draft')
    ).toBe(true)
    expect(
      reader.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send,
      })
    ).toBe('started')
    reader.conceal()
    let interaction = 0
    const obsolete = resolver.captureHiddenAbandonment(workspaceId, entry.id, () => interaction)!
    interaction += 1
    expect(resolver.applyHiddenAbandonment(workspaceId, entry.id, obsolete, true, () => true)).toBe(
      false
    )
    const reentrant = resolver.captureHiddenAbandonment(workspaceId, entry.id, () => interaction)!
    expect(
      resolver.applyHiddenAbandonment(workspaceId, entry.id, reentrant, true, () => {
        interaction += 1
        return true
      })
    ).toBe(false)
    const reenteredConcealment = resolver.captureHiddenAbandonment(
      workspaceId,
      entry.id,
      () => interaction
    )!
    expect(
      resolver.applyHiddenAbandonment(workspaceId, entry.id, reenteredConcealment, true, () => {
        reader.conceal()
        return true
      })
    ).toBe(false)
    expect(owner.classifyEntry(workspaceId, entry.id)).toBe('live')
    const wrongTarget = resolver.captureHiddenAbandonment(workspaceId, entry.id, () => interaction)!
    expect(
      resolver.applyHiddenAbandonment(workspaceId, 'wrong-entry', wrongTarget, true, () => true)
    ).toBe(false)
    expect(
      resolver.applyHiddenAbandonment(workspaceId, entry.id, wrongTarget, true, () => true)
    ).toBe(false)
    const unconfirmed = resolver.captureHiddenAbandonment(workspaceId, entry.id, () => interaction)!
    expect(unconfirmed.requiresRemoteRiskWarning).toBe(true)
    expect(resolver.applyHiddenAbandonment(workspaceId, entry.id, {}, true, () => true)).toBe(false)
    expect(
      resolver.applyHiddenAbandonment(workspaceId, entry.id, unconfirmed, false, () => true)
    ).toBe(false)
    const canceled = resolver.captureHiddenAbandonment(workspaceId, entry.id, () => interaction)!
    expect(
      resolver.applyHiddenAbandonment(workspaceId, entry.id, canceled, true, () => false)
    ).toBe(false)
    expect(owner.classifyEntry(workspaceId, entry.id)).toBe('live')
    const confirmed = resolver.captureHiddenAbandonment(workspaceId, entry.id, () => interaction)!
    expect(
      resolver.applyHiddenAbandonment(workspaceId, entry.id, confirmed, true, () => true)
    ).toBe(true)
    expect(
      resolver.applyHiddenAbandonment(workspaceId, entry.id, confirmed, true, () => true)
    ).toBe(false)
    expect(owner.classifyEntry(workspaceId, entry.id)).toBe('absent')
    expect(owner.classifyEntry(workspaceId, sibling.entry.id)).toBe('live')
    expect(owner.abandonEntryComposition(workspaceId, sibling.entry.id, siblingReceipt)).toBe(true)
    expect(sibling.entry.value.reader.view()).toMatchObject({ text: 'sibling' })
    const successor = owner.admitReadEntry(
      workspaceId,
      workspace.registry.begin()!,
      { drive: 'main', resourceId },
      () => true,
      {
        read: async () => ({
          kind: 'content',
          text: 'successor',
          version: 2,
          bytes: new TextEncoder().encode('successor'),
          codec: { bom: false, newline: 'lf' },
          resource: { resourceId, drive: 'main', name: 'note.md' } as never,
        }),
        isCurrent: () => true,
        canRead: () => true,
        canExpose: () => true,
        accepts: () => true,
        onSessionExpired: () => {},
      }
    )
    if (successor.kind !== 'admitted') throw new Error('expected successor')
    successor.entry.value.reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    finish({ kind: 'saved', version: 2 })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(successor.entry.value.reader.view()).toMatchObject({ text: 'successor', revision: 0 })
    expect(send).toHaveBeenCalledOnce()
  } finally {
    owner.destroy()
  }
})

it('rejects a retained hidden decision after invalidation without disturbing a successor entry', async () => {
  const owner = new EditorDocumentOwner()
  const service = {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  }
  const session = (epoch: number, generation: number) =>
    ({
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: generation,
      sandboxUiSessionEpoch: epoch,
      editorService: service,
    }) as never
  owner.publish(session(1, 1), owner.capture())
  const first = owner.getWorkspace()!
  const firstId = first.workspace.identity.workspaceIncarnation
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const dependencies = {
    read: async () => ({
      kind: 'content' as const,
      text: 'base',
      version: 1,
      bytes: new TextEncoder().encode('base'),
      codec: { bom: false, newline: 'lf' as const },
      resource: { resourceId, drive: 'main', name: 'note.md' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  }
  const old = owner.admitReadEntry(
    firstId,
    first.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    dependencies
  )
  if (old.kind !== 'admitted') throw new Error('expected old entry')
  try {
    old.entry.value.reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(
      old.entry.value.reader
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'old draft')
    ).toBe(true)
    old.entry.value.reader.conceal()
    const receipt = owner.captureHiddenAbandonment(firstId, old.entry.id, () => 0)!
    const flush = owner.prepareInvalidation(2)
    expect(flush).not.toBeNull()
    owner.publish(session(2, 2), owner.capture())
    const successor = owner.getWorkspace()!
    const successorId = successor.workspace.identity.workspaceIncarnation
    const next = owner.admitReadEntry(
      successorId,
      successor.registry.begin()!,
      { drive: 'main', resourceId },
      () => true,
      dependencies
    )
    if (next.kind !== 'admitted') throw new Error('expected successor')
    next.entry.value.reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const decide = vi.fn(() => true)
    expect(owner.applyHiddenAbandonment(firstId, old.entry.id, receipt, false, decide)).toBe(false)
    expect(owner.applyHiddenAbandonment(successorId, next.entry.id, receipt, false, decide)).toBe(
      false
    )
    expect(decide).not.toHaveBeenCalled()
    flush!()
    expect(owner.classifyEntry(successorId, next.entry.id)).toBe('live')
    expect(next.entry.value.reader.view()).toMatchObject({ text: 'base', revision: 0 })
  } finally {
    owner.destroy()
  }
})
