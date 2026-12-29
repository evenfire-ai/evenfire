import { expect, it, vi } from 'vitest'
import { EditorDocumentOwner } from './documentOwner'
import type { EditorEntryReadDependencies } from './entry'

const setup = () => {
  const owner = new EditorDocumentOwner()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  return owner
}
const deps = (): EditorEntryReadDependencies => ({
  read: async () => ({
    kind: 'content',
    text: 'retained',
    version: 1,
    bytes: new TextEncoder().encode('retained'),
    codec: { bom: false, newline: 'lf' },
    resource: { drive: 'main', resourceId: 'resource' } as never,
  }),
  isCurrent: () => true,
  canRead: () => true,
  canExpose: () => true,
  accepts: () => true,
  onSessionExpired: () => {},
})
const key = { drive: 'main', resourceId: 'resource' }
const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

it.each([
  ['team-b', 1],
  ['team-a', 2],
  ['team-b', 2],
])(
  'releases an old in-flight read on a delivered same-lifetime binding change (%s, %i)',
  async (nextTeam, nextGeneration) => {
    const owner = new EditorDocumentOwner()
    const service = {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    }
    const session = (teamId: string, sessionGeneration: number) =>
      ({
        authenticated: true,
        me: { id: 'member', teamId },
        sessionGeneration,
        sandboxUiSessionEpoch: 1,
        editorService: service,
      }) as never
    owner.publish(session('team-a', 1), owner.capture())
    const workspace = owner.getWorkspace()!
    const workspaceId = workspace.workspace.identity.workspaceIncarnation
    let finishOld!: (value: Awaited<ReturnType<EditorEntryReadDependencies['read']>>) => void
    const old = new Promise<Awaited<ReturnType<EditorEntryReadDependencies['read']>>>(resolve => {
      finishOld = resolve
    })
    const base = deps()
    const read = vi
      .fn(base.read)
      .mockReturnValueOnce(base.read({ remainingMs: 300_000, wallCutoffMs: Date.now() + 300_000 }))
      .mockReturnValueOnce(old)
    const admitted = owner.admitReadEntry(
      workspaceId,
      workspace.registry.begin()!,
      key,
      () => true,
      { ...base, read }
    )
    if (admitted.kind !== 'admitted') throw new Error('expected admission')
    try {
      const reader = admitted.entry.value.reader
      expect(reader.start()).toBe('started')
      await flush()
      const input = reader.attachInput(
        () => true,
        () => 0
      )!
      expect(input.accept(0, 'private draft')).toBe(true)
      expect(reader.start()).toBe('started')
      expect(reader.status()).toBe('loading')
      owner.publish(session(nextTeam, nextGeneration), owner.capture())
      expect(owner.getWorkspace()?.workspace.identity.workspaceIncarnation).toBe(workspaceId)
      expect(reader.start()).toBe('started')
      await flush()
      expect(reader.view()).toMatchObject({
        kind: 'visible',
        text: 'private draft',
        verifiedFloor: 1,
      })
      finishOld({
        kind: 'content',
        text: 'obsolete',
        version: 2,
        bytes: new TextEncoder().encode('obsolete'),
        codec: { bom: false, newline: 'lf' },
        resource: { drive: 'main', resourceId: 'resource' } as never,
      })
      await old
      await flush()
      expect(reader.view()).toMatchObject({
        kind: 'visible',
        text: 'private draft',
        verifiedFloor: 1,
      })
      expect(read).toHaveBeenCalledTimes(3)
    } finally {
      owner.destroy()
    }
  }
)

it('does not fence a current read for an unchanged binding or an older same-generation reply', async () => {
  const owner = new EditorDocumentOwner()
  const service = {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  }
  const session = (teamId: string) =>
    ({
      authenticated: true,
      me: { id: 'member', teamId },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    }) as never
  owner.publish(session('team-a'), owner.capture())
  const older = owner.capture()
  owner.publish(session('team-b'), owner.capture())
  const workspace = owner.getWorkspace()!
  let finish!: (value: Awaited<ReturnType<EditorEntryReadDependencies['read']>>) => void
  const held = new Promise<Awaited<ReturnType<EditorEntryReadDependencies['read']>>>(resolve => {
    finish = resolve
  })
  const base = deps()
  const read = vi.fn(() => held)
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    key,
    () => true,
    { ...base, read }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  try {
    const reader = admitted.entry.value.reader
    expect(reader.start()).toBe('started')
    owner.publish(session('team-b'), owner.capture())
    owner.publish(session('team-a'), older)
    expect(reader.start()).toBe('joined')
    finish(await base.read({ remainingMs: 300_000, wallCutoffMs: Date.now() + 300_000 }))
    await held
    await flush()
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'retained' })
    expect(read).toHaveBeenCalledTimes(1)
  } finally {
    owner.destroy()
  }
})

it('joins one live editor watch delivery to an in-flight observation and performs one later pass', async () => {
  const owner = setup()
  const workspace = owner.getWorkspace()!
  type Result = Awaited<ReturnType<EditorEntryReadDependencies['read']>>
  const releases: Array<(value: Result) => void> = []
  const base = deps()
  const read = vi.fn(
    () =>
      new Promise<Result>(resolve => {
        releases.push(resolve)
      })
  )
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    key,
    () => true,
    { ...base, read }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const entry = admitted.entry
  const workspaceId = entry.workspaceId
  const resource = { ...entry.key }
  try {
    expect(entry.value.reader.start()).toBe('started')
    expect(owner.deliverWatch(workspaceId, entry.id, resource, 1)).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
    releases.shift()!(await base.read({ remainingMs: 300_000, wallCutoffMs: Date.now() + 300_000 }))
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    releases.shift()!(await base.read({ remainingMs: 300_000, wallCutoffMs: Date.now() + 300_000 }))
    await flush()
    expect(entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'retained' })
    expect(
      owner.deliverWatch(workspaceId, entry.id, { drive: 'other', resourceId: key.resourceId }, 2)
    ).toBe(false)
  } finally {
    owner.destroy()
  }
})

it('fences each held read across accepted same-generation A to B to A publications', async () => {
  const owner = new EditorDocumentOwner()
  const service = {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  }
  const session = (teamId: string) =>
    ({
      authenticated: true,
      me: { id: 'member', teamId },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    }) as never
  owner.publish(session('team-a'), owner.capture())
  const workspace = owner.getWorkspace()!
  type Result = Awaited<ReturnType<EditorEntryReadDependencies['read']>>
  const releases: Array<(value: Result) => void> = []
  const base = deps()
  const read = vi
    .fn(base.read)
    .mockReturnValueOnce(base.read({ remainingMs: 300_000, wallCutoffMs: Date.now() + 300_000 }))
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releases.push(resolve)
        })
    )
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releases.push(resolve)
        })
    )
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    key,
    () => true,
    { ...base, read }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  try {
    const reader = admitted.entry.value.reader
    expect(reader.start()).toBe('started')
    await flush()
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'private draft')).toBe(true)
    expect(reader.start()).toBe('started')
    owner.publish(session('team-b'), owner.capture())
    expect(reader.start()).toBe('started')
    owner.publish(session('team-a'), owner.capture())
    expect(reader.start()).toBe('started')
    await flush()
    expect(releases).toHaveLength(2)
    const stale = (text: string, version: number): Result => ({
      kind: 'content',
      text,
      version,
      bytes: new TextEncoder().encode(text),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource' } as never,
    })
    releases[1]!(stale('old-b', 3))
    releases[0]!(stale('old-a', 2))
    await flush()
    expect(reader.view()).toMatchObject({ text: 'private draft', revision: 1, verifiedFloor: 1 })
    expect(read).toHaveBeenCalledTimes(4)
  } finally {
    owner.destroy()
  }
})

it('preserves an attributable in-flight Save across a delivered team change', async () => {
  const owner = new EditorDocumentOwner()
  const service = {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  }
  const session = (teamId: string, generation: number) =>
    ({
      authenticated: true,
      me: { id: 'member', teamId },
      sessionGeneration: generation,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    }) as never
  owner.publish(session('team-a', 1), owner.capture())
  const workspace = owner.getWorkspace()!
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    key,
    () => true,
    deps()
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  let finish!: (value: { kind: 'saved'; version: number }) => void
  const result = new Promise<{ kind: 'saved'; version: number }>(resolve => {
    finish = resolve
  })
  const send = vi.fn(() => result)
  try {
    const reader = admitted.entry.value.reader
    expect(reader.start()).toBe('started')
    await flush()
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'saved draft')).toBe(true)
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
    expect(send).toHaveBeenCalledTimes(1)
    owner.publish(session('team-b', 2), owner.capture())
    finish({ kind: 'saved', version: 2 })
    await result
    await flush()
    expect(reader.saveResult()).toEqual({ kind: 'saved', version: 2 })
    expect(reader.view()).toMatchObject({ text: 'saved draft', verifiedFloor: 2 })
    expect(reader.hasUnresolvedText()).toBe(false)
  } finally {
    owner.destroy()
  }
})

it('does not offer a new conflict decision from an observation made before a delivered team change', async () => {
  const owner = new EditorDocumentOwner()
  const service = {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  }
  const session = (teamId: string, generation: number) =>
    ({
      authenticated: true,
      me: { id: 'member', teamId },
      sessionGeneration: generation,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    }) as never
  owner.publish(session('team-a', 1), owner.capture())
  const workspace = owner.getWorkspace()!
  const base = deps()
  const remote = {
    kind: 'content' as const,
    text: 'remote',
    version: 2,
    bytes: new TextEncoder().encode('remote'),
    codec: { bom: false, newline: 'lf' as const },
    resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
  }
  const read = vi
    .fn(base.read)
    .mockReturnValueOnce(base.read({ remainingMs: 300_000, wallCutoffMs: Date.now() + 300_000 }))
    .mockResolvedValue(remote)
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    key,
    () => true,
    { ...base, read }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  try {
    const reader = admitted.entry.value.reader
    expect(reader.start()).toBe('started')
    await flush()
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'private draft')).toBe(true)
    expect(reader.start()).toBe('started')
    await flush()
    reader.setConflictDecisionOpen(true)
    expect(reader.captureConflictDecision(() => 0)).not.toBeNull()
    owner.publish(session('team-b', 2), owner.capture())
    expect(reader.view()).toMatchObject({ text: 'private draft' })
    reader.setConflictDecisionOpen(false)
    expect(reader.captureConflictDecision(() => 0)).toBeNull()
    expect(reader.start()).toBe('started')
    await flush()
    reader.setConflictDecisionOpen(true)
    expect(reader.captureConflictDecision(() => 0)).not.toBeNull()
    expect(read).toHaveBeenCalledTimes(3)
  } finally {
    owner.destroy()
  }
})

it.each(['resource', 'workspace'] as const)(
  'applies a reentrant %s read restriction during delivered authority notification',
  async kind => {
    const owner = new EditorDocumentOwner()
    const service = {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    }
    const session = (teamId: string, generation: number) =>
      ({
        authenticated: true,
        me: { id: 'member', teamId },
        sessionGeneration: generation,
        sandboxUiSessionEpoch: 1,
        editorService: service,
      }) as never
    owner.publish(session('team-a', 1), owner.capture())
    const workspace = owner.getWorkspace()!
    const workspaceId = workspace.workspace.identity.workspaceIncarnation
    let armed = false
    let notified = false
    let applied = false
    let concealedDuringDelivery = false
    let reader: import('./entry').EditorEntryReadOwner
    const admitted = owner.admitReadEntry(
      workspaceId,
      workspace.registry.begin()!,
      key,
      () => true,
      {
        ...deps(),
        onChange: () => {
          if (!armed || notified) return
          notified = true
          applied =
            kind === 'resource'
              ? owner.restrictReadResource(workspaceId, key)
              : owner.purgeReadEntries(workspaceId)
          concealedDuringDelivery = reader.view().kind === 'concealed'
        },
      }
    )
    if (admitted.kind !== 'admitted') throw new Error('expected admission')
    reader = admitted.entry.value.reader
    try {
      expect(reader.start()).toBe('started')
      await flush()
      const input = reader.attachInput(
        () => true,
        () => 0
      )!
      expect(input.accept(0, 'private draft')).toBe(true)
      armed = true
      owner.publish(session('team-b', 2), owner.capture())
      expect(notified).toBe(true)
      expect(applied).toBe(true)
      expect(concealedDuringDelivery).toBe(true)
      expect(reader.view()).toEqual({ kind: 'concealed' })
      expect(input.accept(1, 'stale')).toBe(false)
      expect(reader.start()).toBe('started')
      await flush()
      expect(reader.view()).toMatchObject({ text: 'private draft' })
    } finally {
      owner.destroy()
    }
  }
)

it('restricts only the current matching resource and retains its accepted draft for a fresh read', async () => {
  const owner = setup()
  try {
    const slot = owner.getWorkspace()!
    const workspaceId = slot.workspace.identity.workspaceIncarnation
    const first = owner.admitReadEntry(workspaceId, slot.registry.begin()!, key, () => true, deps())
    const otherKey = { drive: 'main', resourceId: 'other' }
    const second = owner.admitReadEntry(
      workspaceId,
      slot.registry.begin()!,
      otherKey,
      () => true,
      deps()
    )
    if (first.kind !== 'admitted' || second.kind !== 'admitted')
      throw new Error('expected admissions')
    first.entry.value.reader.start()
    second.entry.value.reader.start()
    await flush()
    const input = first.entry.value.reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'private edit')).toBe(true)
    expect(owner.restrictReadResource('obsolete-workspace', key)).toBe(false)
    expect(owner.restrictReadResource(workspaceId, { ...key, drive: 'other' })).toBe(false)
    expect(first.entry.value.reader.view()).toMatchObject({ text: 'private edit' })
    expect(owner.restrictReadResource(workspaceId, key)).toBe(true)
    expect(first.entry.value.reader.view()).toEqual({ kind: 'concealed' })
    expect(input.accept(1, 'stale input')).toBe(false)
    expect(second.entry.value.reader.view()).toMatchObject({ text: 'retained' })
    expect(first.entry.value.reader.start()).toBe('started')
    await flush()
    expect(first.entry.value.reader.view()).toMatchObject({ text: 'private edit' })
  } finally {
    owner.destroy()
  }
})

it('does not repeatedly invoke a self-resubscribed document listener during retirement', () => {
  const owner = setup()
  let calls = 0
  let unsubscribe = () => {}
  const listener = () => {
    calls += 1
    unsubscribe()
    if (calls < 3) unsubscribe = owner.subscribe(listener)
  }
  unsubscribe = owner.subscribe(listener)
  owner.retire()
  expect(calls).toBe(1)
  expect(owner.getWorkspace()).toBeNull()
  unsubscribe()
  const afterFirstReset = owner.capture()
  owner.retire()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    afterFirstReset
  )
  expect(owner.getWorkspace()).toBeNull()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()).not.toBeNull()
})

it('fences pending publication without recursively notifying an already retired owner', () => {
  const owner = setup()
  let calls = 0
  const unsubscribe = owner.subscribe(() => {
    calls += 1
    if (calls < 3) owner.retire()
  })
  const receipt = owner.capture()
  owner.retire()
  expect(calls).toBe(1)
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    receipt
  )
  expect(owner.getWorkspace()).toBeNull()
  unsubscribe()
})

it('does not accept a different account in a retained epoch after local reset', () => {
  const owner = setup()
  owner.retire()
  const publication = {
    authenticated: true,
    me: { id: 'other' },
    sessionGeneration: 2,
    sandboxUiSessionEpoch: 1,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  owner.publish(publication as never, owner.capture())
  expect(owner.getWorkspace()).toBeNull()
  owner.publish({ ...publication, me: { id: 'member' } } as never, owner.capture())
  expect(owner.getWorkspace()?.workspace.identity.accountId).toBe('member')
})

it('does not resurrect an invalidated epoch after a local reset', () => {
  const owner = setup()
  owner.retire()
  owner.invalidate(2)
  const publication = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 2,
    sandboxUiSessionEpoch: 1,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  owner.publish(publication as never, owner.capture())
  expect(owner.getWorkspace()).toBeNull()
  owner.publish({ ...publication, sandboxUiSessionEpoch: 2 } as never, owner.capture())
  expect(owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(2)
})

it('conceals without disposing a draft for an authenticated snapshot missing its principal', async () => {
  const owner = setup()
  const workspace = owner.getWorkspace()!
  const result = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    key,
    () => true,
    deps()
  )
  if (result.kind !== 'admitted') throw new Error('expected admission')
  const reader = result.entry.value.reader
  expect(reader.start()).toBe('started')
  await flush()
  expect(
    reader
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'private draft')
  ).toBe(true)
  owner.publish(
    { authenticated: true, me: null, sessionGeneration: 2, sandboxUiSessionEpoch: 1 } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()).toBeNull()
  expect(reader.view()).toEqual({ kind: 'concealed' })
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()).not.toBeNull()
  expect(reader.start()).toBe('started')
  await flush()
  expect(reader.view()).toMatchObject({ kind: 'visible', text: 'private draft' })
})

it('retires the old draft on a newer authenticated lifetime even if editor service is unavailable', async () => {
  const owner = setup()
  const workspace = owner.getWorkspace()!
  const result = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    key,
    () => true,
    deps()
  )
  if (result.kind !== 'admitted') throw new Error('expected admission')
  const reader = result.entry.value.reader
  reader.start()
  await flush()
  expect(
    reader
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'private draft')
  ).toBe(true)
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 2,
      editorService: null,
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()).toBeNull()
  expect(reader.view()).toEqual({ kind: 'concealed' })
  expect(reader.hasUnresolvedText()).toBe(false)
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 2,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(2)
})

it('does not let an older malformed publication fence a newer accepted same-owner publication', () => {
  const owner = setup()
  const oldReceipt = owner.capture()
  const publication = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 2,
    sandboxUiSessionEpoch: 1,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  owner.publish(publication as never, owner.capture())
  const current = owner.getWorkspace()
  expect(current).not.toBeNull()
  owner.publish({ ...publication, sessionGeneration: 3, editorService: null } as never, oldReceipt)
  expect(owner.getWorkspace()).toEqual(current)
})

it('ignores a malformed obsolete-owner reply but conceals on a current malformed reply', () => {
  const owner = setup()
  const oldReceipt = owner.capture()
  const next = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 3,
    sandboxUiSessionEpoch: 2,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  owner.publish(next as never, owner.capture())
  const current = owner.getWorkspace()
  expect(current).not.toBeNull()
  const malformed = { ...next, sessionGeneration: NaN, editorService: null }
  owner.publish(malformed as never, oldReceipt)
  expect(owner.getWorkspace()).toEqual(current)
  owner.publish(malformed as never, owner.capture())
  expect(owner.getWorkspace()).toBeNull()
})

it('does not let an older signed-out reply dispose work after a newer binding fence', async () => {
  const owner = setup()
  const workspace = owner.getWorkspace()!
  const result = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    key,
    () => true,
    deps()
  )
  if (result.kind !== 'admitted') throw new Error('expected admission')
  const reader = result.entry.value.reader
  reader.start()
  await flush()
  expect(
    reader
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'private draft')
  ).toBe(true)
  const oldReceipt = owner.capture()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: null,
    } as never,
    owner.capture()
  )
  expect(reader.view()).toEqual({ kind: 'concealed' })
  owner.publish({ authenticated: false, me: null, sessionGeneration: 1 } as never, oldReceipt)
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()).not.toBeNull()
  expect(reader.start()).toBe('started')
  await flush()
  expect(reader.view()).toMatchObject({ kind: 'visible', text: 'private draft' })
})

it('rejects below-floor signed-out results while accepting a current one', () => {
  const owner = setup()
  const valid = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 10,
    sandboxUiSessionEpoch: 1,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  owner.publish(valid as never, owner.capture())
  const current = owner.getWorkspace()
  expect(current).not.toBeNull()
  owner.publish({ authenticated: false, me: null, sessionGeneration: 5 } as never, owner.capture())
  expect(owner.getWorkspace()).toEqual(current)
  owner.publish({ authenticated: false, me: null, sessionGeneration: 10 } as never, owner.capture())
  expect(owner.getWorkspace()).toBeNull()
})

it.each([undefined, NaN, -1, 1.5])(
  'does not dispose a draft on signed-out metadata with invalid generation %s',
  async generation => {
    const owner = setup()
    const workspace = owner.getWorkspace()!
    const result = owner.admitReadEntry(
      workspace.workspace.identity.workspaceIncarnation,
      workspace.registry.begin()!,
      key,
      () => true,
      deps()
    )
    if (result.kind !== 'admitted') throw new Error('expected admission')
    const reader = result.entry.value.reader
    reader.start()
    await flush()
    expect(
      reader
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'private draft')
    ).toBe(true)
    owner.publish(
      { authenticated: false, me: null, sessionGeneration: generation } as never,
      owner.capture()
    )
    expect(reader.hasUnresolvedText()).toBe(true)
    expect(reader.view()).toEqual({ kind: 'concealed' })
    owner.publish(
      {
        authenticated: true,
        me: { id: 'member' },
        sessionGeneration: 2,
        sandboxUiSessionEpoch: 1,
        editorService: {
          environmentKey: 'dev',
          restRouteBase: 'https://service.example.test',
          configuredRpcOrigin: null,
        },
      } as never,
      owner.capture()
    )
    expect(reader.start()).toBe('started')
    await flush()
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'private draft' })
  }
)

it('does not let a retired-incarnation receipt republish into its successor', () => {
  const owner = setup()
  const oldReceipt = owner.capture()
  const successor = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 3,
    sandboxUiSessionEpoch: 2,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  owner.publish(successor as never, owner.capture())
  const current = owner.getWorkspace()
  const notified = vi.fn()
  const unsubscribe = owner.subscribe(notified)
  owner.publish(successor as never, oldReceipt)
  expect(owner.getWorkspace()).toEqual(current)
  expect(notified).not.toHaveBeenCalled()
  owner.publish(successor as never, owner.capture())
  expect(owner.getWorkspace()).toEqual(current)
  expect(notified).toHaveBeenCalledOnce()
  unsubscribe()
})

it('does not retain an obsolete workspace if successor identity creation fails', async () => {
  const owner = setup()
  const workspace = owner.getWorkspace()!
  const result = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    key,
    () => true,
    deps()
  )
  if (result.kind !== 'admitted') throw new Error('expected admission')
  const reader = result.entry.value.reader
  reader.start()
  await flush()
  expect(
    reader
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'private draft')
  ).toBe(true)
  const random = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
    throw new Error('fixture identity failure')
  })
  try {
    expect(() =>
      owner.publish(
        {
          authenticated: true,
          me: { id: 'member' },
          sessionGeneration: 2,
          sandboxUiSessionEpoch: 4,
          editorService: {
            environmentKey: 'dev',
            restRouteBase: 'https://service.example.test',
            configuredRpcOrigin: null,
          },
        } as never,
        owner.capture()
      )
    ).toThrow('fixture identity failure')
    expect(owner.getWorkspace()).toBeNull()
    expect(reader.view()).toEqual({ kind: 'concealed' })
    expect(reader.hasUnresolvedText()).toBe(false)
  } finally {
    random.mockRestore()
  }
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 3,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()).toBeNull()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'other' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 4,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()).toBeNull()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 4,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
})

it('surfaces identity generation failure without creating a first workspace', () => {
  const owner = new EditorDocumentOwner()
  const random = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
    throw new Error('fixture identity failure')
  })
  const publication = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 1,
    sandboxUiSessionEpoch: 1,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  try {
    expect(() => owner.publish(publication as never, owner.capture())).toThrow(
      'fixture identity failure'
    )
    expect(owner.getWorkspace()).toBeNull()
  } finally {
    random.mockRestore()
  }
  owner.publish(publication as never, owner.capture())
  expect(owner.getWorkspace()).not.toBeNull()
})

it('retains a validated initial epoch and account when local identity creation fails', () => {
  const owner = new EditorDocumentOwner()
  const random = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
    throw new Error('fixture identity failure')
  })
  const publication = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 6,
    sandboxUiSessionEpoch: 4,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  try {
    expect(() => owner.publish(publication as never, owner.capture())).toThrow(
      'fixture identity failure'
    )
  } finally {
    random.mockRestore()
  }
  owner.publish({ ...publication, sandboxUiSessionEpoch: 3 } as never, owner.capture())
  expect(owner.getWorkspace()).toBeNull()
  owner.publish({ ...publication, me: { id: 'other' } } as never, owner.capture())
  expect(owner.getWorkspace()).toBeNull()
  owner.publish(publication as never, owner.capture())
  expect(owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
})

it('requires a current receipt to create a slot after a newer unusable service publication', () => {
  const owner = new EditorDocumentOwner()
  const currentReceipt = owner.capture()
  const oldReceipt = owner.capture()
  const session = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 6,
    sandboxUiSessionEpoch: 4,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  owner.publish({ ...session, editorService: null } as never, currentReceipt)
  expect(owner.getWorkspace()).toBeNull()
  owner.publish(session as never, oldReceipt)
  expect(owner.getWorkspace()).toBeNull()
  owner.publish(session as never, owner.capture())
  expect(owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
})

it('fences earlier same-epoch no-slot receipts after a later unusable service publication', () => {
  const owner = new EditorDocumentOwner()
  const session = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 6,
    sandboxUiSessionEpoch: 4,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  owner.publish({ ...session, editorService: null } as never, owner.capture())
  const earlier = owner.capture()
  const later = owner.capture()
  owner.publish({ ...session, sessionGeneration: 7, editorService: null } as never, later)
  owner.publish(session as never, earlier)
  expect(owner.getWorkspace()).toBeNull()
  owner.publish({ ...session, sessionGeneration: 7 } as never, owner.capture())
  expect(owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
})

it('fences an older recovery receipt after a repeated current unusable service publication', () => {
  const owner = setup()
  const session = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 2,
    sandboxUiSessionEpoch: 1,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  owner.publish({ ...session, editorService: null } as never, owner.capture())
  expect(owner.getWorkspace()).toBeNull()
  const earlier = owner.capture()
  owner.publish({ ...session, sessionGeneration: 3, editorService: null } as never, owner.capture())
  owner.publish(session as never, earlier)
  expect(owner.getWorkspace()).toBeNull()
  owner.publish({ ...session, sessionGeneration: 3 } as never, owner.capture())
  expect(owner.getWorkspace()).not.toBeNull()
})

it.each([
  { authenticated: true, me: null },
  { authenticated: true, me: { id: 'member' }, sessionGeneration: 1, sandboxUiSessionEpoch: NaN },
  { authenticated: true, me: { id: 'member' }, sessionGeneration: -1, sandboxUiSessionEpoch: 1 },
  { authenticated: true, me: { id: {} }, sessionGeneration: 1, sandboxUiSessionEpoch: 1 },
])(
  'fences an older no-slot receipt after a current unclassifiable projection without inventing a lifetime',
  malformed => {
    const owner = new EditorDocumentOwner()
    const older = owner.capture()
    const current = owner.capture()
    owner.publish(malformed as never, current)
    const valid = {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    }
    owner.publish(valid as never, older)
    expect(owner.getWorkspace()).toBeNull()
    owner.publish(valid as never, owner.capture())
    expect(owner.getWorkspace()).not.toBeNull()
  }
)

it('rejects below-floor recovery after a current same-lifetime invalid service projection', () => {
  const owner = setup()
  const valid = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 2,
    sandboxUiSessionEpoch: 1,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  owner.publish({ ...valid, sessionGeneration: 9, editorService: null } as never, owner.capture())
  expect(owner.getWorkspace()).toBeNull()
  owner.publish(valid as never, owner.capture())
  expect(owner.getWorkspace()).toBeNull()
  owner.publish({ ...valid, sessionGeneration: 9 } as never, owner.capture())
  expect(owner.getWorkspace()).not.toBeNull()
})

it('does not let a demonstrably older incomplete projection fence a current no-slot retry', () => {
  const owner = new EditorDocumentOwner()
  const valid = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 6,
    sandboxUiSessionEpoch: 4,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  }
  owner.publish({ ...valid, editorService: null } as never, owner.capture())
  const pending = owner.capture()
  owner.publish(
    { authenticated: true, me: null, sessionGeneration: 5, sandboxUiSessionEpoch: 3 } as never,
    owner.capture()
  )
  owner.publish(valid as never, pending)
  expect(owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
})

it.each([true, false])(
  'orders no-slot invalidation after a verified failed successor (applicable=%s)',
  applicable => {
    const owner = setup()
    const random = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
      throw new Error('fixture identity failure')
    })
    const successor = {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 6,
      sandboxUiSessionEpoch: 4,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    }
    try {
      expect(() => owner.publish(successor as never, owner.capture())).toThrow(
        'fixture identity failure'
      )
    } finally {
      random.mockRestore()
    }
    owner.invalidate(applicable ? 7 : 6)
    owner.publish({ ...successor, sessionGeneration: applicable ? 7 : 6 } as never, owner.capture())
    if (applicable) {
      expect(owner.getWorkspace()).toBeNull()
      owner.publish(
        { ...successor, sessionGeneration: 7, sandboxUiSessionEpoch: 5 } as never,
        owner.capture()
      )
      expect(owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(5)
    } else {
      expect(owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(4)
    }
  }
)

it('retains work on expiry but disposes it on a separately current signed-out result', async () => {
  const owner = setup()
  const workspace = owner.getWorkspace()!
  const result = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    key,
    () => true,
    deps()
  )
  if (result.kind !== 'admitted') throw new Error('expected admission')
  const reader = result.entry.value.reader
  reader.start()
  await flush()
  expect(
    reader
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'private draft')
  ).toBe(true)
  const receipt = owner.capture()
  expect(owner.purgeReadEntries(workspace.workspace.identity.workspaceIncarnation)).toBe(true)
  expect(reader.view()).toEqual({ kind: 'concealed' })
  expect(reader.hasUnresolvedText()).toBe(true)
  owner.publish({ authenticated: false, me: null, sessionGeneration: 2 } as never, receipt)
  expect(owner.getWorkspace()).toBeNull()
  expect(reader.hasUnresolvedText()).toBe(false)
  expect(reader.start()).toBe('unavailable')
})

it('admits aliases to the exact same reader and keeps detached drafts through purge', async () => {
  const owner = setup()
  const current = owner.getWorkspace()!
  const id = current.workspace.identity.workspaceIncarnation
  const first = owner.admitReadEntry(id, current.registry.begin()!, key, () => true, deps())
  if (first.kind !== 'admitted') throw new Error('expected admission')
  const alias = owner.admitReadEntry(id, current.registry.begin()!, { ...key }, () => true, deps())
  expect(alias.kind).toBe('admitted')
  if (alias.kind !== 'admitted') throw new Error('expected alias')
  expect(alias.entry).toBe(first.entry)
  expect(alias.created).toBe(false)
  first.entry.value.reader.start()
  await flush()
  expect(first.entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'retained' })
  first.entry.value.reader.detach()
  expect(owner.purgeReadEntries(id)).toBe(true)
  expect(first.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  first.entry.value.reader.attach()
  expect(first.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  first.entry.value.reader.start()
  await flush()
  expect(first.entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'retained' })
  owner.destroy()
})

it('rejects foreign, forged and retired entry identities without affecting a live reader', async () => {
  const owner = setup()
  const other = setup()
  const current = owner.getWorkspace()!
  const foreign = other.getWorkspace()!
  const id = current.workspace.identity.workspaceIncarnation
  const local = owner.admitReadEntry(id, current.registry.begin()!, key, () => true, deps())
  const otherEntry = other.admitReadEntry(
    foreign.workspace.identity.workspaceIncarnation,
    foreign.registry.begin()!,
    key,
    () => true,
    deps()
  )
  if (local.kind !== 'admitted' || otherEntry.kind !== 'admitted')
    throw new Error('expected admissions')
  local.entry.value.reader.start()
  await flush()
  expect(owner.retireReadEntry(id, otherEntry.entry)).toBe(false)
  expect(owner.retireReadEntry(id, { ...local.entry })).toBe(false)
  expect(local.entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'retained' })
  const held = current.registry.begin()!
  expect(owner.retireReadEntry(id, local.entry)).toBe(true)
  expect(local.entry.value.reader.start()).toBe('unavailable')
  expect(owner.admitReadEntry(id, held, key, () => true, deps()).kind).toBe('obsolete')
  expect(owner.retireReadEntry(id, local.entry)).toBe(false)
  const fresh = owner.admitReadEntry(id, current.registry.begin()!, key, () => true, deps())
  expect(fresh.kind).toBe('admitted')
  if (fresh.kind !== 'admitted') throw new Error('expected fresh admission')
  expect(fresh.entry.id).not.toBe(local.entry.id)
  expect(owner.retireReadEntry('stale-workspace', fresh.entry)).toBe(false)
  owner.destroy()
  other.destroy()
})

it('rejects admission after reentrant loss of document currentness', () => {
  const owner = setup()
  const current = owner.getWorkspace()!
  const result = owner.admitReadEntry(
    current.workspace.identity.workspaceIncarnation,
    current.registry.begin()!,
    key,
    () => {
      owner.retire()
      return true
    },
    deps()
  )
  expect(result.kind).toBe('obsolete')
  expect(current.registry.get(key)).toBeUndefined()
  owner.destroy()
})

it('hides an existing reader on a mismatched current binding even if its caller predicate stays true', async () => {
  const owner = setup()
  const current = owner.getWorkspace()!
  const admitted = owner.admitReadEntry(
    current.workspace.identity.workspaceIncarnation,
    current.registry.begin()!,
    key,
    () => true,
    deps()
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  admitted.entry.value.reader.start()
  await flush()
  expect(admitted.entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'retained' })
  owner.publish(
    {
      authenticated: true,
      me: { id: 'other' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()).toBeNull()
  expect(admitted.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  expect(admitted.entry.value.reader.start()).toBe('unavailable')
  owner.destroy()
})

it('fences retained registry capabilities and old candidates after a same-epoch binding mismatch', async () => {
  const owner = setup()
  const initial = owner.getWorkspace()!
  const id = initial.workspace.identity.workspaceIncarnation
  const held = initial.registry.begin()!
  owner.publish(
    {
      authenticated: true,
      me: { id: 'other' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()).toBeNull()
  expect(initial.registry.begin()).toBeNull()
  expect(initial.registry.resolveCandidate(held, key)).toBe(false)
  expect(owner.admitReadEntry(id, held, key, () => true, deps()).kind).toBe('obsolete')
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()?.registry).toBe(initial.registry)
  expect(initial.registry.resolveCandidate(held, key)).toBe(false)
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 3,
      sandboxUiSessionEpoch: 2,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  const replacement = owner.getWorkspace()!
  expect(replacement.workspace.identity.workspaceIncarnation).not.toBe(id)
  expect(replacement.registry.resolveCandidate(held, key)).toBe(false)
  expect(initial.registry.resolveCandidate(held, key)).toBe(false)
  owner.destroy()
})

it('fences a held read and kept delivery immediately when the binding is lost', async () => {
  const owner = setup()
  const current = owner.getWorkspace()!
  let resolve!: (value: Awaited<ReturnType<EditorEntryReadDependencies['read']>>) => void
  const read = vi.fn(
    () =>
      new Promise<Awaited<ReturnType<EditorEntryReadDependencies['read']>>>(r => {
        resolve = r
      })
  )
  const admitted = owner.admitReadEntry(
    current.workspace.identity.workspaceIncarnation,
    current.registry.begin()!,
    key,
    () => true,
    { ...deps(), read }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected entry')
  const reader = admitted.entry.value.reader
  reader.start()
  reader.deliver(1)
  owner.publish(
    {
      authenticated: true,
      me: { id: 'other' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(reader.status()).toBe('restricted')
  resolve({
    kind: 'content',
    text: 'stale',
    version: 1,
    bytes: new TextEncoder().encode('stale'),
    codec: { bom: false, newline: 'lf' },
    resource: { drive: 'main', resourceId: 'resource' } as never,
  })
  await flush()
  expect(reader.view()).toEqual({ kind: 'concealed' })
  expect(read).toHaveBeenCalledTimes(1)
  owner.destroy()
})

it('cancels retry interest on binding loss while preserving the entry', async () => {
  vi.useFakeTimers()
  try {
    const owner = setup()
    const current = owner.getWorkspace()!
    const read = vi.fn(async () => ({ kind: 'failure' as const, reason: 'retryable' as const }))
    const admitted = owner.admitReadEntry(
      current.workspace.identity.workspaceIncarnation,
      current.registry.begin()!,
      key,
      () => true,
      { ...deps(), read }
    )
    if (admitted.kind !== 'admitted') throw new Error('expected entry')
    admitted.entry.value.reader.start()
    await flush()
    expect(admitted.entry.value.reader.status()).toBe('retryable')
    owner.publish(
      {
        authenticated: true,
        me: { id: 'other' },
        sessionGeneration: 2,
        sandboxUiSessionEpoch: 1,
        editorService: {
          environmentKey: 'dev',
          restRouteBase: 'https://service.example.test',
          configuredRpcOrigin: null,
        },
      } as never,
      owner.capture()
    )
    expect(admitted.entry.value.reader.status()).toBe('restricted')
    await vi.advanceTimersByTimeAsync(10000)
    expect(read).toHaveBeenCalledTimes(1)
    expect(current.registry.isLive(admitted.entry)).toBe(true)
    expect(
      current.registry.getById(current.workspace.identity.workspaceIncarnation, admitted.entry.id)
    ).toBeUndefined()
    owner.destroy()
  } finally {
    vi.useRealTimers()
  }
})

it('allows exact concealed recovery without exposing entries on matching publication, and fences repeated expiry', async () => {
  const owner = setup()
  const initial = owner.getWorkspace()!
  const workspaceId = initial.workspace.identity.workspaceIncarnation
  const waiting: Array<(result: Awaited<ReturnType<EditorEntryReadDependencies['read']>>) => void> =
    []
  let canExposeA = true
  const readA = vi
    .fn()
    .mockResolvedValueOnce(
      await deps().read({ remainingMs: 1000, wallCutoffMs: Date.now() + 1000 })
    )
    .mockImplementation(() => new Promise(resolve => waiting.push(resolve)))
  const a = owner.admitReadEntry(workspaceId, initial.registry.begin()!, key, () => true, {
    ...deps(),
    read: readA,
    canExpose: () => canExposeA,
  })
  const b = owner.admitReadEntry(
    workspaceId,
    initial.registry.begin()!,
    { drive: 'main', resourceId: 'other' },
    () => true,
    deps()
  )
  if (a.kind !== 'admitted' || b.kind !== 'admitted') throw new Error('expected admissions')
  a.entry.value.reader.start()
  b.entry.value.reader.start()
  await flush()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'other-member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()?.registry.getById(workspaceId, a.entry.id)).toBeUndefined()
  expect(owner.getWorkspace()?.registry.getById(workspaceId, b.entry.id)).toBeUndefined()
  expect(a.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  expect(b.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  expect(owner.requestConcealedProof(workspaceId, 'wrong-entry')).toBe('unavailable')
  expect(owner.requestConcealedProof(workspaceId, a.entry.id)).toBe('started')
  expect(owner.purgeReadEntries(workspaceId)).toBe(true)
  waiting.shift()!({
    kind: 'content',
    text: 'old proof',
    version: 2,
    bytes: new TextEncoder().encode('old proof'),
    codec: { bom: false, newline: 'lf' },
    resource: { drive: 'main', resourceId: 'resource' } as never,
  })
  await flush()
  expect(a.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  expect(owner.requestConcealedProof(workspaceId, a.entry.id)).toBe('started')
  waiting.shift()!({
    kind: 'content',
    text: 'fresh proof',
    version: 3,
    bytes: new TextEncoder().encode('fresh proof'),
    codec: { bom: false, newline: 'lf' },
    resource: { drive: 'main', resourceId: 'resource' } as never,
  })
  await flush()
  expect(a.entry.value.reader.view()).toMatchObject({
    kind: 'visible',
    text: 'retained',
    verifiedFloor: 3,
  })
  expect(b.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  const visibleDecision = vi.fn(() => true)
  expect(owner.retireConcealedEntry(workspaceId, a.entry.id, visibleDecision)).toBe(false)
  expect(visibleDecision).not.toHaveBeenCalled()
  canExposeA = false
  const staleDecision = vi.fn(() => {
    canExposeA = true
    return true
  })
  expect(owner.retireConcealedEntry(workspaceId, a.entry.id, staleDecision)).toBe(false)
  expect(staleDecision).not.toHaveBeenCalled()
  canExposeA = true
  expect(a.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  expect(owner.retireConcealedEntry(workspaceId, b.entry.id, () => true)).toBe(true)
  expect(owner.getWorkspace()?.registry.getById(workspaceId, b.entry.id)).toBeUndefined()
  owner.destroy()
})

it('only retires an exact concealed incarnation after a current deliberate text-free decision', async () => {
  const owner = setup()
  const current = owner.getWorkspace()!
  const workspaceId = current.workspace.identity.workspaceIncarnation
  const a = owner.admitReadEntry(workspaceId, current.registry.begin()!, key, () => true, deps())
  if (a.kind !== 'admitted') throw new Error('expected admission')
  a.entry.value.reader.start()
  await flush()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'other' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.requestConcealedProof(workspaceId, a.entry.id)).toBe('unavailable')
  expect(owner.retireConcealedEntry(workspaceId, a.entry.id, () => false)).toBe(false)
  expect(owner.retireConcealedEntry('wrong', a.entry.id, () => true)).toBe(false)
  expect(owner.retireConcealedEntry(workspaceId, 'wrong', () => true)).toBe(false)
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(
    owner.retireConcealedEntry(workspaceId, a.entry.id, () => {
      owner.purgeReadEntries(workspaceId)
      return true
    })
  ).toBe(false)
  expect(owner.retireConcealedEntry(workspaceId, a.entry.id, () => true)).toBe(true)
  expect(a.entry.value.reader.start()).toBe('unavailable')
  expect(owner.retireConcealedEntry(workspaceId, a.entry.id, () => true)).toBe(false)
  owner.destroy()
})

it('retires a loaded concealed-clean entry after its exact committed removal', async () => {
  const owner = setup()
  const current = owner.getWorkspace()!
  const workspaceId = current.workspace.identity.workspaceIncarnation
  const admitted = owner.admitReadEntry(
    workspaceId,
    current.registry.begin()!,
    key,
    () => true,
    deps()
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  admitted.entry.value.reader.start()
  await flush()
  expect(admitted.entry.value.reader.view().kind).toBe('visible')
  expect(admitted.entry.value.reader.hasUnresolvedText()).toBe(false)

  owner.purgeReadEntries(workspaceId)

  expect(admitted.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  expect(admitted.entry.value.reader.hasUnresolvedText()).toBe(false)
  expect(owner.retireReadEntry(workspaceId, admitted.entry)).toBe(true)
  expect(current.registry.isLive(admitted.entry)).toBe(false)
  owner.destroy()
})

it('does not accept a matching publication captured before a later binding loss as recovery authority', async () => {
  const owner = setup()
  const current = owner.getWorkspace()!
  const id = current.workspace.identity.workspaceIncarnation
  const entry = owner.admitReadEntry(id, current.registry.begin()!, key, () => true, deps())
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  entry.entry.value.reader.start()
  await flush()
  const heldBeforeLoss = owner.capture()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'other' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  const matching = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 2,
    sandboxUiSessionEpoch: 1,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  } as never
  owner.publish(matching, heldBeforeLoss)
  expect(owner.requestConcealedProof(id, entry.entry.id)).toBe('unavailable')
  owner.publish(matching, owner.capture())
  expect(owner.requestConcealedProof(id, entry.entry.id)).toBe('started')
  await flush()
  expect(entry.entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'retained' })
  owner.destroy()
})

it('permits a fresh explicit edit after matching binding recovery without exposing a concealed alias', async () => {
  const owner = setup()
  const original = owner.getWorkspace()!
  const id = original.workspace.identity.workspaceIncarnation
  const retained = owner.admitReadEntry(id, original.registry.begin()!, key, () => true, deps())
  if (retained.kind !== 'admitted') throw new Error('expected admission')
  retained.entry.value.reader.start()
  await flush()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'other' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  const recovered = owner.getWorkspace()
  expect(recovered).not.toBeNull()
  if (!recovered) throw new Error('expected current binding')
  expect(recovered.registry.getById(id, retained.entry.id)).toBeUndefined()
  const newEntry = owner.admitReadEntry(
    id,
    recovered.registry.begin()!,
    { drive: 'main', resourceId: 'new' },
    () => true,
    deps()
  )
  expect(newEntry.kind).toBe('admitted')
  const alias = owner.admitReadEntry(id, recovered.registry.begin()!, key, () => true, deps())
  expect(alias.kind).toBe('admitted')
  if (alias.kind !== 'admitted') throw new Error('expected alias')
  expect(alias.entry).toBe(retained.entry)
  expect(alias.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  expect(recovered.registry.getById(id, retained.entry.id)).toBeUndefined()
  owner.destroy()
})

it.each(['denied', 'session_expired'] as const)(
  'permits exact concealed recovery and exit after current %s without exposing drafts',
  async reason => {
    const owner = setup()
    const current = owner.getWorkspace()!
    const workspaceId = current.workspace.identity.workspaceIncarnation
    const read = vi.fn(deps().read)
    const first = owner.admitReadEntry(workspaceId, current.registry.begin()!, key, () => true, {
      ...deps(),
      read,
      onSessionExpired: () => {
        owner.purgeReadEntries(workspaceId)
      },
    })
    const second = owner.admitReadEntry(
      workspaceId,
      current.registry.begin()!,
      { drive: 'main', resourceId: 'other' },
      () => true,
      deps()
    )
    if (first.kind !== 'admitted' || second.kind !== 'admitted') throw new Error('admission')
    first.entry.value.reader.start()
    second.entry.value.reader.start()
    await flush()
    expect(owner.retireConcealedEntry(workspaceId, first.entry.id, () => true)).toBe(false)
    read.mockResolvedValueOnce({ kind: 'failure', reason })
    expect(first.entry.value.reader.start()).toBe('started')
    await flush()
    expect(first.entry.value.reader.view()).toEqual({ kind: 'concealed' })
    expect(current.registry.getById(workspaceId, first.entry.id)).toBeUndefined()
    expect(owner.requestConcealedProof(workspaceId, first.entry.id)).toBe('started')
    expect(first.entry.value.reader.view()).toEqual({ kind: 'concealed' })
    await flush()
    expect(first.entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'retained' })
    expect(owner.retireConcealedEntry(workspaceId, first.entry.id, () => true)).toBe(false)
    if (reason === 'session_expired') {
      expect(second.entry.value.reader.view()).toEqual({ kind: 'concealed' })
      expect(owner.retireConcealedEntry(workspaceId, second.entry.id, () => true)).toBe(true)
    } else {
      expect(second.entry.value.reader.view()).toMatchObject({ kind: 'visible' })
    }
    owner.destroy()
  }
)

it('permits committed clean retirement only for the exact visible recovered entry', async () => {
  const owner = setup()
  const current = owner.getWorkspace()!
  const workspaceId = current.workspace.identity.workspaceIncarnation
  const a = owner.admitReadEntry(workspaceId, current.registry.begin()!, key, () => true, deps())
  const b = owner.admitReadEntry(
    workspaceId,
    current.registry.begin()!,
    { drive: 'main', resourceId: 'other' },
    () => true,
    deps()
  )
  if (a.kind !== 'admitted' || b.kind !== 'admitted') throw new Error('admission')
  a.entry.value.reader.start()
  b.entry.value.reader.start()
  await flush()
  const state = (member: string) =>
    ({
      authenticated: true,
      me: { id: member },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    }) as never
  owner.publish(state('other'), owner.capture())
  owner.publish(state('member'), owner.capture())
  expect(owner.retireReadEntry(workspaceId, b.entry)).toBe(false)
  expect(owner.requestConcealedProof(workspaceId, a.entry.id)).toBe('started')
  await flush()
  expect(a.entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'retained' })
  expect(owner.retireReadEntry('stale-workspace', a.entry)).toBe(false)
  expect(owner.retireReadEntry(workspaceId, { ...a.entry })).toBe(false)
  // The caller invokes this seam only after committing a clean removal.
  expect(owner.retireReadEntry(workspaceId, a.entry)).toBe(true)
  expect(owner.retireReadEntry(workspaceId, a.entry)).toBe(false)
  expect(b.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  owner.destroy()
})

it.each(['held', 'inconclusive'] as const)(
  'allows committed clean retirement of an initial %s read without retained work',
  async outcome => {
    const owner = setup()
    const current = owner.getWorkspace()!
    const id = current.workspace.identity.workspaceIncarnation
    let complete!: (result: Awaited<ReturnType<EditorEntryReadDependencies['read']>>) => void
    const read = vi.fn(() =>
      outcome === 'held'
        ? new Promise<Awaited<ReturnType<EditorEntryReadDependencies['read']>>>(resolve => {
            complete = resolve
          })
        : Promise.resolve({ kind: 'failure' as const, reason: 'inconclusive' as const })
    )
    const admitted = owner.admitReadEntry(id, current.registry.begin()!, key, () => true, {
      ...deps(),
      read,
    })
    if (admitted.kind !== 'admitted') throw new Error('admission')
    expect(admitted.entry.value.reader.start()).toBe('started')
    await flush()
    expect(admitted.entry.value.reader.status()).toBe(
      outcome === 'held' ? 'loading' : 'inconclusive'
    )
    expect(admitted.entry.value.reader.view()).toEqual({ kind: 'concealed' })
    // Caller has committed removal and no draft or save obligation exists.
    expect(owner.retireReadEntry(id, admitted.entry)).toBe(true)
    if (outcome === 'held') {
      complete(await deps().read({ remainingMs: 1000, wallCutoffMs: Date.now() + 1000 }))
      await flush()
    }
    expect(admitted.entry.value.reader.start()).toBe('unavailable')
    expect(current.registry.isLive(admitted.entry)).toBe(false)
    owner.destroy()
  }
)

it('retires only the close hold bound to the exact clean entry incarnation', async () => {
  const owner = setup()
  const workspace = owner.getWorkspace()!
  const id = workspace.workspace.identity.workspaceIncarnation
  const admitted = owner.admitReadEntry(id, workspace.registry.begin()!, key, () => true, deps())
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  admitted.entry.value.reader.start()
  await flush()
  const retiredHold = owner.holdCloseDecision(id, admitted.entry.id)
  const successorHold = owner.holdCloseDecision(id, 'successor-entry')
  try {
    expect(owner.retireReadEntry(id, admitted.entry)).toBe(true)
    expect(owner.canCompleteCloseDecision(retiredHold.token)).toBe(false)
    expect(owner.canCompleteCloseDecision(successorHold.token)).toBe(true)
  } finally {
    retiredHold.release()
    successorHold.release()
    owner.destroy()
  }
})

it('retires an exact committed no-work entry after binding loss and fences its held read', async () => {
  const owner = setup()
  const current = owner.getWorkspace()!
  const id = current.workspace.identity.workspaceIncarnation
  let complete!: (result: Awaited<ReturnType<EditorEntryReadDependencies['read']>>) => void
  const read = vi.fn(
    () =>
      new Promise<Awaited<ReturnType<EditorEntryReadDependencies['read']>>>(resolve => {
        complete = resolve
      })
  )
  const empty = owner.admitReadEntry(id, current.registry.begin()!, key, () => true, {
    ...deps(),
    read,
  })
  const retained = owner.admitReadEntry(
    id,
    current.registry.begin()!,
    { drive: 'main', resourceId: 'other' },
    () => true,
    deps()
  )
  if (empty.kind !== 'admitted' || retained.kind !== 'admitted') throw new Error('admission')
  empty.entry.value.reader.start()
  retained.entry.value.reader.start()
  await flush()
  expect(retained.entry.value.reader.view()).toMatchObject({ kind: 'visible' })
  owner.publish(
    {
      authenticated: true,
      me: { id: 'other' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(owner.getWorkspace()).toBeNull()
  expect(owner.retireReadEntry(id, retained.entry)).toBe(false)
  expect(owner.retireReadEntry('wrong', empty.entry)).toBe(false)
  expect(owner.retireReadEntry(id, { ...empty.entry })).toBe(false)
  // Caller has committed removal; the entry has no draft or save obligation.
  expect(owner.retireReadEntry(id, empty.entry)).toBe(true)
  complete(await deps().read({ remainingMs: 1000, wallCutoffMs: Date.now() + 1000 }))
  await flush()
  expect(empty.entry.value.reader.start()).toBe('unavailable')
  expect(retained.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  owner.destroy()
})

it('fences ordinary retirement when access checking reentrantly loses the binding', async () => {
  const owner = setup()
  const current = owner.getWorkspace()!
  const id = current.workspace.identity.workspaceIncarnation
  let loseOnExpose = false
  const entry = owner.admitReadEntry(id, current.registry.begin()!, key, () => true, {
    ...deps(),
    canExpose: () => {
      if (loseOnExpose) {
        loseOnExpose = false
        owner.publish(
          {
            authenticated: true,
            me: { id: 'other' },
            sessionGeneration: 2,
            sandboxUiSessionEpoch: 1,
            editorService: {
              environmentKey: 'dev',
              restRouteBase: 'https://service.example.test',
              configuredRpcOrigin: null,
            },
          } as never,
          owner.capture()
        )
      }
      return true
    },
  })
  if (entry.kind !== 'admitted') throw new Error('admission')
  entry.entry.value.reader.start()
  await flush()
  expect(entry.entry.value.reader.view()).toMatchObject({ kind: 'visible' })
  loseOnExpose = true
  expect(owner.retireReadEntry(id, entry.entry)).toBe(false)
  expect(current.registry.isLive(entry.entry)).toBe(true)
  expect(entry.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  owner.destroy()
})

it('does not overwrite or orphan a reentrant workspace created during replacement notification', async () => {
  const owner = setup()
  const original = owner.getWorkspace()!
  const publication = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 2,
    sandboxUiSessionEpoch: 2,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  } as never
  let nestedWorkspace: ReturnType<typeof owner.getWorkspace> = null
  let nestedEntry: ReturnType<typeof owner.admitReadEntry> | null = null
  let armed = true
  const unsubscribe = owner.subscribe(() => {
    if (!armed || owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch !== 2) return
    armed = false
    owner.publish(
      { ...(publication as object), sessionGeneration: 3, sandboxUiSessionEpoch: 3 } as never,
      owner.capture()
    )
    nestedWorkspace = owner.getWorkspace()
    if (!nestedWorkspace) throw new Error('missing nested workspace')
    nestedEntry = owner.admitReadEntry(
      nestedWorkspace.workspace.identity.workspaceIncarnation,
      nestedWorkspace.registry.begin()!,
      key,
      () => true,
      deps()
    )
  })
  owner.publish(publication, owner.capture())
  if (
    !nestedWorkspace ||
    !nestedEntry ||
    (nestedEntry as ReturnType<typeof owner.admitReadEntry>).kind !== 'admitted'
  )
    throw new Error('nested admission missing')
  const nested = nestedEntry as Extract<
    ReturnType<typeof owner.admitReadEntry>,
    { kind: 'admitted' }
  >
  expect(owner.getWorkspace()?.workspace.identity.workspaceIncarnation).toBe(
    (nestedWorkspace as NonNullable<ReturnType<typeof owner.getWorkspace>>).workspace.identity
      .workspaceIncarnation
  )
  expect(original.registry.begin()).toBeNull()
  expect(
    (nestedWorkspace as NonNullable<ReturnType<typeof owner.getWorkspace>>).registry.isLive(
      nested.entry
    )
  ).toBe(true)
  expect(nested.entry.value.reader.start()).toBe('started')
  await flush()
  expect(nested.entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'retained' })
  unsubscribe()
  owner.destroy()
})

it('notifies all workspace subscribers and surfaces a failure after committing a valid birth', () => {
  const owner = new EditorDocumentOwner()
  const failure = new Error('subscriber failure')
  const later = vi.fn(() => expect(owner.getWorkspace()).not.toBeNull())
  const removeThrower = owner.subscribe(() => {
    throw failure
  })
  const removeLater = owner.subscribe(later)
  const publication = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 1,
    sandboxUiSessionEpoch: 1,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  } as never
  expect(() => owner.publish(publication, owner.capture())).toThrow(failure)
  expect(later).toHaveBeenCalledTimes(1)
  expect(owner.getWorkspace()?.workspace.identity.accountId).toBe('member')
  removeThrower()
  removeLater()
  owner.destroy()
})

it('fences an old epoch during reentrant replacement while admitting the newer publication', () => {
  const owner = setup()
  const old = {
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration: 1,
    sandboxUiSessionEpoch: 1,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  } as never
  const newer = { ...(old as object), sessionGeneration: 2, sandboxUiSessionEpoch: 2 } as never
  let armed = true
  const nestedBirth = vi.fn()
  const unsubscribe = owner.subscribe(() => {
    if (!armed || owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch !== 2) return
    armed = false
    owner.publish(old, owner.capture())
    nestedBirth(owner.getWorkspace())
  })
  owner.publish(newer, owner.capture())
  expect(nestedBirth).toHaveBeenCalledWith(
    expect.objectContaining({
      workspace: expect.objectContaining({
        identity: expect.objectContaining({ sandboxUiSessionEpoch: 2 }),
      }),
    })
  )
  expect(owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(2)
  unsubscribe()
  owner.destroy()
})

it.each(['account', 'service'] as const)(
  'installs validated successor before reentrant mismatched %s publication',
  mismatch => {
    const owner = setup()
    const service = {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    }
    const successor = {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 2,
      editorService: service,
    } as never
    let armed = true
    let observedAccount: string | undefined
    const unsubscribe = owner.subscribe(() => {
      if (!armed) return
      armed = false
      const slot = owner.capture().slot
      observedAccount = slot?.workspace.identity.accountId
      owner.publish(
        {
          ...(successor as object),
          me: { id: mismatch === 'account' ? 'other' : 'member' },
          editorService: mismatch === 'service' ? { ...service, environmentKey: 'other' } : service,
        } as never,
        owner.capture()
      )
    })
    owner.publish(successor, owner.capture())
    expect(observedAccount).toBe('member')
    expect(owner.capture().slot?.workspace.identity.accountId).toBe('member')
    expect(owner.capture().slot?.workspace.identity.editorService).toEqual(service)
    unsubscribe()
    owner.destroy()
  }
)

it('commits the validated replacement before surfacing a subscriber error', () => {
  const owner = setup()
  const failure = new Error('replacement listener failed')
  const later = vi.fn()
  const removeThrower = owner.subscribe(() => {
    throw failure
  })
  const removeLater = owner.subscribe(later)
  expect(() =>
    owner.publish(
      {
        authenticated: true,
        me: { id: 'member' },
        sessionGeneration: 2,
        sandboxUiSessionEpoch: 2,
        editorService: {
          environmentKey: 'dev',
          restRouteBase: 'https://service.example.test',
          configuredRpcOrigin: null,
        },
      } as never,
      owner.capture()
    )
  ).toThrow(failure)
  expect(later).toHaveBeenCalledTimes(1)
  expect(owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch).toBe(2)
  removeThrower()
  removeLater()
  owner.destroy()
})

it('does not resurrect a successor synchronously retired by its replacement subscriber', () => {
  const owner = setup()
  const original = owner.getWorkspace()!
  let observedSuccessor = false
  let armed = true
  const unsubscribe = owner.subscribe(() => {
    if (!armed) return
    armed = false
    observedSuccessor = owner.getWorkspace()?.workspace.identity.sandboxUiSessionEpoch === 2
    owner.retire()
  })
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 2,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  expect(observedSuccessor).toBe(true)
  expect(owner.getWorkspace()).toBeNull()
  expect(original.registry.begin()).toBeNull()
  unsubscribe()
  owner.destroy()
})

it('refuses ordinary retirement of a visibly dirty entry until work is resolved', async () => {
  const owner = setup()
  const workspace = owner.getWorkspace()!
  const id = workspace.workspace.identity.workspaceIncarnation
  const admitted = owner.admitReadEntry(id, workspace.registry.begin()!, key, () => true, deps())
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  admitted.entry.value.reader.start()
  await flush()
  const input = admitted.entry.value.reader.attachInput(
    () => true,
    () => 0
  )!
  expect(input.accept(0, 'dirty work')).toBe(true)
  expect(owner.retireReadEntry(id, admitted.entry)).toBe(false)
  expect(owner.getWorkspace()?.registry.isLive(admitted.entry)).toBe(true)
  expect(admitted.entry.value.reader.view()).toMatchObject({ text: 'dirty work' })
  expect(input.accept(1, 'retained')).toBe(true)
  expect(owner.retireReadEntry(id, admitted.entry)).toBe(true)
  owner.destroy()
})

it('projects the accepted revision only with current authorized presentation', async () => {
  const owner = setup()
  const workspace = owner.getWorkspace()!
  const id = workspace.workspace.identity.workspaceIncarnation
  const base = deps()
  const admitted = owner.admitReadEntry(id, workspace.registry.begin()!, key, () => true, {
    ...base,
    read: async () => ({
      kind: 'content',
      text: 'retained',
      version: 1,
      bytes: new TextEncoder().encode('retained'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }),
  })
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  admitted.entry.value.reader.start()
  await flush()
  const project = () => owner.projectEntry(id, admitted.entry.id)
  expect(project()).toMatchObject({
    kind: 'visible',
    name: 'note.md',
    text: 'retained',
    revision: 0,
  })
  const input = admitted.entry.value.reader.attachInput(
    () => true,
    () => 0
  )!
  expect(input.accept(0, 'dirty')).toBe(true)
  expect(project()).toMatchObject({ kind: 'visible', text: 'dirty', revision: 1 })
  owner.purgeReadEntries(id)
  expect(project()).toEqual({ kind: 'unavailable' })
  owner.destroy()
})

it('does not project protected text if display authority changes during its own check', async () => {
  const owner = setup()
  const workspace = owner.getWorkspace()!
  const id = workspace.workspace.identity.workspaceIncarnation
  let allowed = true
  let trigger = false
  const base = deps()
  const admitted = owner.admitReadEntry(id, workspace.registry.begin()!, key, () => true, {
    ...base,
    canExpose: () => {
      const snapshot = allowed
      if (trigger) allowed = false
      return snapshot
    },
    read: async () => ({
      kind: 'content',
      text: 'private',
      version: 1,
      bytes: new TextEncoder().encode('private'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }),
  })
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  admitted.entry.value.reader.start()
  await flush()
  expect(owner.projectEntry(id, admitted.entry.id)).toMatchObject({
    kind: 'visible',
    text: 'private',
  })
  trigger = true
  expect(owner.projectEntry(id, admitted.entry.id)).toEqual({ kind: 'unavailable' })
  expect(allowed).toBe(false)
  owner.destroy()
})

it('does not project a snapshot when its display check reentrantly publishes a different team binding', async () => {
  const owner = new EditorDocumentOwner()
  const service = {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  }
  const session = (teamId: string, generation: number) =>
    ({
      authenticated: true,
      me: { id: 'member', teamId },
      sessionGeneration: generation,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    }) as never
  owner.publish(session('team-a', 1), owner.capture())
  const workspace = owner.getWorkspace()!
  const id = workspace.workspace.identity.workspaceIncarnation
  let trigger = false
  const base = deps()
  const admitted = owner.admitReadEntry(id, workspace.registry.begin()!, key, () => true, {
    ...base,
    canExpose: () => {
      if (trigger) {
        trigger = false
        owner.publish(session('team-b', 2), owner.capture())
      }
      return true
    },
    read: async () => ({
      kind: 'content',
      text: 'private',
      version: 1,
      bytes: new TextEncoder().encode('private'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }),
  })
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  try {
    expect(admitted.entry.value.reader.start()).toBe('started')
    await flush()
    expect(owner.projectEntry(id, admitted.entry.id)).toMatchObject({
      kind: 'visible',
      text: 'private',
    })
    trigger = true
    expect(owner.projectEntry(id, admitted.entry.id)).toEqual({ kind: 'unavailable' })
    expect(trigger).toBe(false)
    expect(owner.getWorkspace()?.workspace.generationFloor).toBe(2)
  } finally {
    owner.destroy()
  }
})

it('does not project a snapshot when display-fence cleanup publishes a different team binding', async () => {
  const owner = new EditorDocumentOwner()
  const service = {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  }
  const session = (teamId: string, generation: number) =>
    ({
      authenticated: true,
      me: { id: 'member', teamId },
      sessionGeneration: generation,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    }) as never
  owner.publish(session('team-a', 1), owner.capture())
  const workspace = owner.getWorkspace()!
  const id = workspace.workspace.identity.workspaceIncarnation
  let trigger = false
  const admitted = owner.admitReadEntry(id, workspace.registry.begin()!, key, () => true, {
    ...deps(),
    captureDisplayFence: () => ({
      current: () => true,
      release: () => {
        if (trigger) {
          trigger = false
          owner.publish(session('team-b', 2), owner.capture())
        }
      },
    }),
    read: async () => ({
      kind: 'content',
      text: 'private',
      version: 1,
      bytes: new TextEncoder().encode('private'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }),
  })
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  try {
    expect(admitted.entry.value.reader.start()).toBe('started')
    await flush()
    expect(owner.projectEntry(id, admitted.entry.id)).toMatchObject({
      kind: 'visible',
      text: 'private',
    })
    trigger = true
    expect(owner.projectEntry(id, admitted.entry.id)).toEqual({ kind: 'unavailable' })
    expect(trigger).toBe(false)
    expect(owner.getWorkspace()?.workspace.generationFloor).toBe(2)
  } finally {
    owner.destroy()
  }
})

it('does not treat a released external display fence as a changed owner binding', async () => {
  const owner = new EditorDocumentOwner()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member', teamId: 'team-a' },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  const workspace = owner.getWorkspace()!
  const id = workspace.workspace.identity.workspaceIncarnation
  const admitted = owner.admitReadEntry(id, workspace.registry.begin()!, key, () => true, {
    ...deps(),
    captureDisplayFence: () => {
      let active = true
      return {
        current: () => active,
        release: () => {
          active = false
        },
      }
    },
    read: async () => ({
      kind: 'content',
      text: 'private',
      version: 1,
      bytes: new TextEncoder().encode('private'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }),
  })
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  try {
    expect(admitted.entry.value.reader.start()).toBe('started')
    await flush()
    expect(owner.projectEntry(id, admitted.entry.id)).toMatchObject({
      kind: 'visible',
      text: 'private',
    })
  } finally {
    owner.destroy()
  }
})

it('releases an external display fence when its current check throws', async () => {
  const owner = setup()
  const workspace = owner.getWorkspace()!
  const id = workspace.workspace.identity.workspaceIncarnation
  let failCurrent = false
  let released = false
  const failure = new Error('fence current failed')
  const admitted = owner.admitReadEntry(id, workspace.registry.begin()!, key, () => true, {
    ...deps(),
    read: async () => ({
      kind: 'content',
      text: 'private',
      version: 1,
      bytes: new TextEncoder().encode('private'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }),
    captureDisplayFence: () => ({
      current: () => {
        if (failCurrent) throw failure
        return true
      },
      release: () => {
        released = true
      },
    }),
  })
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  try {
    admitted.entry.value.reader.start()
    await flush()
    expect(owner.projectEntry(id, admitted.entry.id)).toMatchObject({ kind: 'visible' })
    failCurrent = true
    expect(() => owner.projectEntry(id, admitted.entry.id)).toThrow(failure)
    expect(released).toBe(true)
  } finally {
    owner.destroy()
  }
})

const editorService = {
  environmentKey: 'dev',
  restRouteBase: 'https://service.example.test',
  configuredRpcOrigin: null,
}
const memberSession = (sessionGeneration: number, sandboxUiSessionEpoch = 1) =>
  ({
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration,
    sandboxUiSessionEpoch,
    editorService,
  }) as never
// Both reversible publication fences: the slot becomes ineligible but stays recoverable.
const reversibleFences = [
  [
    'an authenticated publication without its principal',
    { authenticated: true, me: null, sessionGeneration: 2, sandboxUiSessionEpoch: 1 },
  ],
  [
    'a same-lifetime rejected publication',
    {
      authenticated: true,
      me: { id: 'other-member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService,
    },
  ],
] as const
const admitDirtyEntry = async (
  owner: EditorDocumentOwner,
  resource = key,
  draft = 'private draft'
) => {
  const workspace = owner.getWorkspace()!
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    resource,
    () => true,
    deps()
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  expect(admitted.entry.value.reader.start()).toBe('started')
  await flush()
  const input = admitted.entry.value.reader.attachInput(
    () => true,
    () => 0
  )!
  expect(input.accept(0, draft)).toBe(true)
  return { entry: admitted.entry, input }
}

it.each(reversibleFences)(
  'keeps the displayed close hold across %s and its matching restoration',
  async (_event, fence) => {
    const owner = setup()
    const workspaceId = owner.getWorkspace()!.workspace.identity.workspaceIncarnation
    const { entry } = await admitDirtyEntry(owner)
    const reader = entry.value.reader
    const hold = owner.holdCloseDecision(workspaceId, entry.id)
    try {
      expect(owner.canCompleteCloseDecision(hold.token)).toBe(true)
      owner.publish(fence as never, owner.capture())
      // The publication fenced the slot: no eligible workspace, concealed reader.
      expect(owner.getWorkspace()).toBeNull()
      expect(reader.view()).toEqual({ kind: 'concealed' })
      expect(owner.classifyEntry(workspaceId, entry.id)).toBe('live')
      expect(owner.hasCloseDecisionHold()).toBe(true)
      expect(owner.hasEditorCloseInteraction()).toBe(true)
      expect(owner.canCompleteCloseDecision(hold.token)).toBe(true)

      owner.publish(memberSession(2), owner.capture())
      expect(owner.getWorkspace()?.workspace.identity.workspaceIncarnation).toBe(workspaceId)
      expect(reader.start()).toBe('started')
      await flush()
      expect(reader.view()).toMatchObject({ kind: 'visible', text: 'private draft' })
      expect(reader.hasUnresolvedText()).toBe(true)
      expect(owner.classifyEntry(workspaceId, entry.id)).toBe('live')
      expect(owner.hasEditorCloseInteraction()).toBe(true)
      expect(owner.canCompleteCloseDecision(hold.token)).toBe(true)
    } finally {
      hold.release()
      owner.destroy()
    }
  }
)

it.each(reversibleFences)(
  'completes the exact held close after %s and restoration, releasing only that entry hold',
  async (_event, fence) => {
    const owner = setup()
    const workspaceId = owner.getWorkspace()!.workspace.identity.workspaceIncarnation
    const closing = await admitDirtyEntry(owner)
    const sibling = await admitDirtyEntry(owner, { drive: 'main', resourceId: 'sibling' })
    const closingHold = owner.holdCloseDecision(workspaceId, closing.entry.id)
    const siblingHold = owner.holdCloseDecision(workspaceId, sibling.entry.id)
    try {
      owner.publish(fence as never, owner.capture())
      expect(closing.entry.value.reader.view()).toEqual({ kind: 'concealed' })
      owner.publish(memberSession(2), owner.capture())
      expect(closing.entry.value.reader.start()).toBe('started')
      await flush()
      expect(closing.entry.value.reader.view()).toMatchObject({
        kind: 'visible',
        text: 'private draft',
      })
      // The user's Cancel on the sibling releases exactly its token.
      siblingHold.release()
      expect(owner.canCompleteCloseDecision(closingHold.token)).toBe(true)
      // Abandon: discard the draft, then the exact committed removal closes the entry.
      expect(closing.entry.value.reader.discardVisibleDraft()).toBe(true)
      expect(closing.entry.value.reader.hasUnresolvedText()).toBe(false)
      expect(owner.canCompleteCloseDecision(closingHold.token)).toBe(true)
      const laterSiblingHold = owner.holdCloseDecision(workspaceId, sibling.entry.id)
      expect(owner.retireReadEntry(workspaceId, closing.entry)).toBe(true)
      expect(owner.classifyEntry(workspaceId, closing.entry.id)).toBe('absent')
      expect(owner.canCompleteCloseDecision(closingHold.token)).toBe(false)
      expect(owner.classifyEntry(workspaceId, sibling.entry.id)).toBe('live')
      expect(owner.canCompleteCloseDecision(laterSiblingHold.token)).toBe(true)
      laterSiblingHold.release()
      expect(owner.hasCloseDecisionHold()).toBe(false)
    } finally {
      closingHold.release()
      siblingHold.release()
      owner.destroy()
    }
  }
)

it.each(reversibleFences)(
  'keeps a pending conflict decision deferred behind the close hold across %s',
  async (_event, fence) => {
    const owner = setup()
    const workspaceId = owner.getWorkspace()!.workspace.identity.workspaceIncarnation
    const { entry } = await admitDirtyEntry(owner)
    const reader = entry.value.reader
    const hold = owner.holdCloseDecision(workspaceId, entry.id)
    // The page presents a conflict decision only while no close hold exists.
    const conflictPresented = () => !owner.hasCloseDecisionHold()
    try {
      expect(conflictPresented()).toBe(false)
      owner.publish(fence as never, owner.capture())
      expect(reader.view()).toEqual({ kind: 'concealed' })
      expect(conflictPresented()).toBe(false)
      expect(owner.hasEditorCloseInteraction()).toBe(true)
      owner.publish(memberSession(2), owner.capture())
      expect(reader.start()).toBe('started')
      await flush()
      expect(reader.view()).toMatchObject({ kind: 'visible', text: 'private draft' })
      expect(conflictPresented()).toBe(false)
      expect(owner.hasEditorCloseInteraction()).toBe(true)
      hold.release()
      expect(conflictPresented()).toBe(true)
      expect(owner.hasEditorCloseInteraction()).toBe(false)
    } finally {
      hold.release()
      owner.destroy()
    }
  }
)

it.each([
  [
    'a signed-out publication',
    (owner: EditorDocumentOwner) =>
      owner.publish(
        { authenticated: false, me: null, sessionGeneration: 2 } as never,
        owner.capture()
      ),
  ],
  [
    'a newer-lifetime rejected publication',
    (owner: EditorDocumentOwner) =>
      owner.publish(
        {
          authenticated: true,
          me: { id: 'member' },
          sessionGeneration: 2,
          sandboxUiSessionEpoch: 2,
        } as never,
        owner.capture()
      ),
  ],
  ['owner destruction', (owner: EditorDocumentOwner) => owner.destroy()],
])('releases every close hold on terminal retirement by %s', async (_event, terminate) => {
  const owner = setup()
  const workspaceId = owner.getWorkspace()!.workspace.identity.workspaceIncarnation
  const { entry } = await admitDirtyEntry(owner)
  const entryHold = owner.holdCloseDecision(workspaceId, entry.id)
  const documentHold = owner.holdCloseDecision()
  try {
    expect(owner.classifyEntry(workspaceId, entry.id)).toBe('live')
    expect(owner.hasCloseDecisionHold()).toBe(true)
    terminate(owner)
    expect(owner.getWorkspace()).toBeNull()
    expect(owner.classifyEntry(workspaceId, entry.id)).toBe('absent')
    expect(entry.value.reader.view()).not.toMatchObject({ text: 'private draft' })
    expect(owner.hasCloseDecisionHold()).toBe(false)
    expect(owner.canCompleteCloseDecision(entryHold.token)).toBe(false)
    expect(owner.canCompleteCloseDecision(documentHold.token)).toBe(false)
  } finally {
    entryHold.release()
    documentHold.release()
    owner.destroy()
  }
})

it('releases only the replaced workspace holds on successor replacement', async () => {
  const owner = setup()
  const oldWorkspaceId = owner.getWorkspace()!.workspace.identity.workspaceIncarnation
  const { entry } = await admitDirtyEntry(owner)
  const oldHold = owner.holdCloseDecision(oldWorkspaceId, entry.id)
  const successorHolds: Array<ReturnType<EditorDocumentOwner['holdCloseDecision']>> = []
  let displayed = false
  // A subscriber reacting to the successor's birth displays a decision for it.
  const unsubscribe = owner.subscribe(() => {
    const successor = owner.getWorkspace()?.workspace.identity.workspaceIncarnation
    if (displayed || !successor || successor === oldWorkspaceId) return
    displayed = true
    successorHolds.push(owner.holdCloseDecision(successor, 'successor-entry'))
  })
  try {
    owner.publish(memberSession(2, 2), owner.capture())
    const successorId = owner.getWorkspace()!.workspace.identity.workspaceIncarnation
    expect(successorId).not.toBe(oldWorkspaceId)
    expect(owner.classifyEntry(oldWorkspaceId, entry.id)).toBe('absent')
    expect(owner.canCompleteCloseDecision(oldHold.token)).toBe(false)
    expect(successorHolds).toHaveLength(1)
    expect(owner.hasCloseDecisionHold()).toBe(true)
    expect(owner.canCompleteCloseDecision(successorHolds[0]!.token)).toBe(true)
  } finally {
    unsubscribe()
    oldHold.release()
    for (const hold of successorHolds) hold.release()
    owner.destroy()
  }
})
