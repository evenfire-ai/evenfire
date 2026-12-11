import { expect, it, vi } from 'vitest'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { gfsSessionScope } from '@lib/gfsSessionAuthority'
import { delegationAffordances } from '../../../../src/gfs/delegation'
import { EditorDocumentOwner } from './documentOwner'
import { subscribeEditorReadRestrictions } from './readRestrictionIngress'

it('conservatively restricts an indistinguishable same-environment query after a local service replacement', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const owner = new EditorDocumentOwner()
  const session = (route: string) =>
    ({
      authenticated: true,
      me: { id: 'member', teamId: 'team-a' },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: { environmentKey: 'dev', restRouteBase: route, configuredRpcOrigin: null },
    }) as never
  owner.publish(session('https://service-a.example.test'), owner.capture())
  owner.bindReadRestrictionIngress(client, error => {
    throw error
  })
  const oldId = owner.getWorkspace()!.workspace.identity.workspaceIncarnation
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const queryKey = desktopQueryKeys.gfsAffordances('dev:member:team-a', resourceId, 'main', 1)
  const denied = delegationAffordances(new Set(), false)
  let finish!: (value: typeof denied) => void
  const held = new Promise<typeof denied>(resolve => {
    finish = resolve
  })
  const observer = new QueryObserver(client, { queryKey, queryFn: () => held, enabled: false })
  const pending = observer.refetch()
  const query = observer.getCurrentQuery()
  try {
    owner.retire()
    owner.publish(session('https://service-b.example.test'), owner.capture())
    const workspace = owner.getWorkspace()!
    expect(workspace.workspace.identity.workspaceIncarnation).not.toBe(oldId)
    expect(workspace.workspace.identity.editorService.restRouteBase).toBe(
      'https://service-b.example.test'
    )
    const entry = owner.admitReadEntry(
      workspace.workspace.identity.workspaceIncarnation,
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
    if (entry.kind !== 'admitted') throw new Error('expected admission')
    const reader = entry.entry.value.reader
    expect(reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'new private draft')).toBe(true)
    expect(client.getQueryCache().find({ queryKey, exact: true })).toBe(query)
    finish(denied)
    await pending
    expect(reader.view()).toEqual({ kind: 'concealed' })
    expect(input.accept(1, 'stale')).toBe(false)
    expect(reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(reader.view()).toMatchObject({ text: 'new private draft', revision: 1 })
  } finally {
    owner.destroy()
    client.clear()
  }
})

it('retains one QueryClient ingress while live entries exist', async () => {
  const first = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const second = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const entry = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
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
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  const reader = entry.entry.value.reader
  const releaseFirst = owner.bindReadRestrictionIngress(first, vi.fn())
  try {
    expect(reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(reader.view().kind).toBe('visible')
    releaseFirst()
    expect(() => owner.bindReadRestrictionIngress(second, vi.fn())).toThrow(
      'editor read ingress already bound'
    )
    const key = desktopQueryKeys.gfsAffordances('dev:member:team-a', resourceId, 'main', 1)
    const observer = new QueryObserver(first, {
      queryKey: key,
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await observer.refetch()
    expect(reader.view()).toEqual({ kind: 'concealed' })
  } finally {
    releaseFirst()
    owner.destroy()
    first.clear()
    second.clear()
  }
})

it('rescans held evidence on later entry birth and scope rebind without replacing the listener', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const cache = client.getQueryCache()
  const subscribe = vi.spyOn(cache, 'subscribe')
  const owner = new EditorDocumentOwner()
  const session = (teamId: string, generation: number) =>
    ({
      authenticated: true,
      me: { id: 'member', teamId },
      sessionGeneration: generation,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    }) as never
  owner.publish(session('team-a', 1), owner.capture())
  const release = owner.bindReadRestrictionIngress(client, error => {
    throw error
  })
  const workspace = owner.getWorkspace()!
  const admit = (resourceId: string) =>
    owner.admitReadEntry(
      workspace.workspace.identity.workspaceIncarnation,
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
  const firstId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const secondId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  const key = desktopQueryKeys.gfsAffordances('dev:member:team-a', secondId, 'main', 1)
  client.setQueryData(key, delegationAffordances(new Set(['read']), false))
  try {
    const first = admit(firstId)
    if (first.kind !== 'admitted') throw new Error('first entry admission failed')
    expect(subscribe).toHaveBeenCalledTimes(1)
    const second = admit(secondId)
    if (second.kind !== 'admitted') throw new Error('second entry admission failed')
    expect(second.entry.value.reader.writeRestrictionState()).toEqual({ active: true, sequence: 1 })
    expect(second.entry.value.reader.view()).toEqual({ kind: 'concealed' })
    expect(subscribe).toHaveBeenCalledTimes(1)
    owner.publish(session('team-b', 2), owner.capture())
    expect(subscribe).toHaveBeenCalledTimes(1)
    expect(cache.getAll().length).toBe(1)
    expect(cache.getAll()[0]?.getObserversCount()).toBe(0)
  } finally {
    release()
    owner.destroy()
    client.clear()
  }
})

it('retains matching scope across presentation detach and stale cleanup', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const owner = new EditorDocumentOwner()
  const a = Symbol('presentation-a')
  const detachOldA = owner.attachPresentation(a)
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
  owner.bindReadRestrictionIngress(client, error => {
    throw error
  })
  const workspace = owner.getWorkspace()!
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const entry = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'private',
        version: 1,
        bytes: new TextEncoder().encode('private'),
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
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  const deliver = async (scope: string) => {
    const observer = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances(scope, resourceId, 'main', 1),
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await observer.refetch()
  }
  try {
    expect(entry.entry.value.reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const b = Symbol('presentation-b')
    owner.attachPresentation(b)
    const detachCurrent = owner.attachPresentation(a)
    detachOldA()
    expect(owner.isCurrentPresentation(a)).toBe(true)
    await deliver('old-env:member:team-a')
    expect(entry.entry.value.reader.view()).toMatchObject({ text: 'private' })
    await deliver(':member:team-a')
    expect(entry.entry.value.reader.view()).toEqual({ kind: 'concealed' })
    expect(entry.entry.value.reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(entry.entry.value.reader.view()).toMatchObject({ text: 'private' })
    detachCurrent()
    await deliver('dev:member:team-a')
    expect(entry.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  } finally {
    owner.destroy()
    client.clear()
  }
})

it('does not fence a held read on a repeated same-binding publication', async () => {
  const owner = new EditorDocumentOwner()
  const session = {
    authenticated: true,
    me: { id: 'member', teamId: 'team-a' },
    sessionGeneration: 1,
    sandboxUiSessionEpoch: 1,
    editorService: {
      environmentKey: 'dev',
      restRouteBase: 'https://service.example.test',
      configuredRpcOrigin: null,
    },
  } as never
  owner.publish(session, owner.capture())
  const workspace = owner.getWorkspace()!
  let finish!: (value: import('../../../../src/gfs/editorOutcome').EditorReadResult) => void
  const held = new Promise<import('../../../../src/gfs/editorOutcome').EditorReadResult>(
    resolve => {
      finish = resolve
    }
  )
  const read = vi.fn(() => held)
  const entry = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' },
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
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  try {
    expect(entry.entry.value.reader.start()).toBe('started')
    owner.publish(session, owner.capture())
    expect(entry.entry.value.reader.start()).toBe('joined')
    finish({
      kind: 'content',
      text: 'current',
      version: 1,
      bytes: new TextEncoder().encode('current'),
      codec: { bom: false, newline: 'lf' },
      resource: {
        drive: 'main',
        resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        name: 'note.md',
      } as never,
    })
    await held
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(entry.entry.value.reader.view()).toMatchObject({ text: 'current' })
    expect(read).toHaveBeenCalledTimes(1)
  } finally {
    owner.destroy()
  }
})

it('rejects a nonblank key known to name another service and accepts the current Main service key', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
  owner.bindReadRestrictionIngress(client, error => {
    throw error
  })
  const workspace = owner.getWorkspace()!
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const entry = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'private',
        version: 1,
        bytes: new TextEncoder().encode('private'),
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
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  const deliver = async (scope: string) => {
    const observer = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances(scope, resourceId, 'main', 1),
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await observer.refetch()
  }
  try {
    expect(entry.entry.value.reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await deliver('old-env:member:team-a')
    expect(entry.entry.value.reader.view()).toMatchObject({ text: 'private' })
    await deliver('dev:member:team-a')
    expect(entry.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  } finally {
    owner.destroy()
    client.clear()
  }
})

it.each(['dev', ''])(
  'applies an accepted-binding denial reentrantly before publication returns (renderer environment: %s)',
  async environment => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
    owner.publish(session('team-b', 1), owner.capture())
    const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const queryKey = desktopQueryKeys.gfsAffordances(
      `${environment}:member:team-b`,
      resourceId,
      'main',
      1
    )
    const denied = delegationAffordances(new Set(), false)
    let finish!: (value: typeof denied) => void
    const held = new Promise<typeof denied>(resolve => {
      finish = resolve
    })
    const observer = new QueryObserver(client, { queryKey, queryFn: () => held, enabled: false })
    const pending = observer.refetch()
    const query = observer.getCurrentQuery()
    owner.publish(session('team-a', 1), owner.capture())
    owner.bindReadRestrictionIngress(client, error => {
      throw error
    })
    const workspace = owner.getWorkspace()!
    const entry = owner.admitReadEntry(
      workspace.workspace.identity.workspaceIncarnation,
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
    if (entry.kind !== 'admitted') throw new Error('expected admission')
    const reader = entry.entry.value.reader
    let armed = false
    let delivered = false
    let concealedBeforeReturn = false
    let nonmanual = false
    const stopCache = client.getQueryCache().subscribe(event => {
      if (
        event.type === 'updated' &&
        event.query === query &&
        event.action.type === 'success' &&
        !event.action.manual
      )
        nonmanual = true
    })
    const stop = owner.subscribe(() => {
      if (!armed || delivered) return
      delivered = true
      query.setData(denied)
      concealedBeforeReturn = reader.view().kind === 'concealed'
    })
    try {
      expect(reader.start()).toBe('started')
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      const input = reader.attachInput(
        () => true,
        () => 0
      )!
      expect(input.accept(0, 'private draft')).toBe(true)
      armed = true
      owner.publish(session('team-b', 1), owner.capture())
      expect(delivered).toBe(true)
      expect(nonmanual).toBe(true)
      expect(client.getQueryData(queryKey)).toEqual(denied)
      expect(concealedBeforeReturn).toBe(true)
      expect(reader.view()).toEqual({ kind: 'concealed' })
      expect(input.accept(1, 'stale')).toBe(false)
      expect(reader.start()).toBe('started')
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      expect(reader.view()).toMatchObject({ text: 'private draft', revision: 1 })
    } finally {
      stop()
      stopCache()
      owner.destroy()
      finish(denied)
      await pending
      client.clear()
    }
  }
)

it('applies a reentrant nonmanual query denial during accepted authority notification', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
  owner.bindReadRestrictionIngress(client, error => {
    throw error
  })
  const workspace = owner.getWorkspace()!
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const queryKey = desktopQueryKeys.gfsAffordances('dev:member:team-b', resourceId, 'main', 2)
  const denied = delegationAffordances(new Set(), false)
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: async () => denied,
    enabled: false,
  })
  const query = observer.getCurrentQuery()
  let armed = false
  let delivered = false
  let concealedBeforeReturn = false
  let reader: import('./entry').EditorEntryReadOwner
  const entry = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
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
      onChange: () => {
        if (!armed || delivered) return
        delivered = true
        // Query's own nonmanual success action, deliberately scheduled inside this notification.
        query.setData(denied)
        concealedBeforeReturn = reader.view().kind === 'concealed'
      },
    }
  )
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  reader = entry.entry.value.reader
  let nonmanual = false
  const stop = client.getQueryCache().subscribe(event => {
    if (
      event.type === 'updated' &&
      event.query === query &&
      event.action.type === 'success' &&
      !event.action.manual
    )
      nonmanual = true
  })
  try {
    expect(reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'private draft')).toBe(true)
    armed = true
    owner.publish(session('team-b', 2), owner.capture())
    expect(delivered).toBe(true)
    expect(nonmanual).toBe(true)
    expect(concealedBeforeReturn).toBe(true)
    expect(reader.view()).toEqual({ kind: 'concealed' })
    expect(input.accept(1, 'stale')).toBe(false)
    expect(reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(reader.view()).toMatchObject({ text: 'private draft' })
  } finally {
    stop()
    owner.destroy()
    client.clear()
  }
})

it('uses the delivered denial even when a later allow is already cached, without treating write loss as read loss', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const key = desktopQueryKeys.gfsAffordances('scope', id, 'main', 4)
  const current = { scope: 'scope', generation: 4, workspaceId: 'workspace', revision: 1 }
  const restrict = vi.fn()
  const report = vi.fn()
  const stop = subscribeEditorReadRestrictions(client, () => current, restrict, report)
  const denied = delegationAffordances(new Set(), false)
  const allowed = delegationAffordances(new Set(['read']), false)
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: async () => denied,
    enabled: false,
  })
  let restored = false
  const unobserve = observer.subscribe(result => {
    if (!restored && result.data?.held.length === 0) {
      restored = true
      client.setQueryData(key, allowed)
    }
  })
  try {
    await observer.refetch()
    expect(restored).toBe(true)
    expect(client.getQueryData(key)).toEqual(allowed)
    expect(restrict).toHaveBeenCalledOnce()
    expect(restrict).toHaveBeenCalledWith(
      'workspace',
      { drive: 'main', resourceId: id },
      expect.objectContaining({
        held: [],
        event: true,
        queryKey: key,
      })
    )
    const readOnly = new QueryObserver(client, {
      queryKey: key,
      queryFn: async () => allowed,
      enabled: false,
    })
    await readOnly.refetch()
    expect(restrict).toHaveBeenCalledOnce()
    expect(report).not.toHaveBeenCalled()
  } finally {
    unobserve()
    stop()
    client.clear()
  }
})

it('rejects obsolete scope, generation and invalid keys while treating each emitted negative payload as restrictive', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const compact = 'a'.repeat(32)
  const canonical = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const active = { scope: 'scope', generation: 4, workspaceId: 'workspace', revision: 1 }
  const restrict = vi.fn()
  const stop = subscribeEditorReadRestrictions(client, () => active, restrict, vi.fn())
  const denied = delegationAffordances(new Set(), false)
  const deliver = async (scope: string, generation: number, resourceId: string) => {
    const query = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances(scope, resourceId, 'main', generation),
      queryFn: async () => denied,
      enabled: false,
    })
    await query.refetch()
  }
  try {
    await deliver('old-scope', 4, compact)
    await deliver('scope', 3, compact)
    await deliver('scope', 4, 'invalid-id')
    client.setQueryData(desktopQueryKeys.gfsAffordances('scope', compact, 'main', 4), denied)
    expect(restrict).toHaveBeenCalledOnce()
    expect(restrict).toHaveBeenCalledWith(
      'workspace',
      { drive: 'main', resourceId: canonical },
      expect.objectContaining({
        event: true,
      })
    )
    stop()
    await deliver('scope', 4, compact)
    expect(restrict).toHaveBeenCalledOnce()
  } finally {
    stop()
    client.clear()
  }
})

it('does not restrict a successor when current workspace changes during ingress', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const id = 'a'.repeat(32)
  const restrict = vi.fn()
  let calls = 0
  const current = () => ({
    scope: 'scope',
    generation: 4,
    workspaceId: ++calls === 1 ? 'old' : 'new',
    revision: 1,
  })
  const stop = subscribeEditorReadRestrictions(client, current, restrict, vi.fn())
  try {
    const observer = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances('scope', id, 'main', 4),
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await observer.refetch()
    expect(calls).toBe(2)
    expect(restrict).not.toHaveBeenCalled()
  } finally {
    stop()
    client.clear()
  }
})

it('rejects a scope ABA during ingress even when the final tuple matches', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const restrict = vi.fn()
  let revision = 0
  const stop = subscribeEditorReadRestrictions(
    client,
    () => ({
      scope: 'scope',
      generation: 4,
      workspaceId: 'workspace',
      revision: revision++ === 0 ? 0 : 2,
    }),
    restrict,
    vi.fn()
  )
  try {
    const observer = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances('scope', 'a'.repeat(32), 'main', 4),
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await observer.refetch()
    expect(revision).toBe(2)
    expect(restrict).not.toHaveBeenCalled()
  } finally {
    stop()
    client.clear()
  }
})

it('rejects a denial from a removed query after its key is recreated with allowed data', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const id = 'a'.repeat(32)
  const key = desktopQueryKeys.gfsAffordances('scope', id, 'main', 4)
  const deny = delegationAffordances(new Set(), false)
  const allow = delegationAffordances(new Set(['read']), false)
  const restrict = vi.fn()
  const stop = subscribeEditorReadRestrictions(
    client,
    () => ({ scope: 'scope', generation: 4, workspaceId: 'workspace', revision: 1 }),
    restrict,
    vi.fn()
  )
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: async () => deny,
    enabled: false,
  })
  let replaced = false
  const unsubscribe = observer.subscribe(result => {
    if (!replaced && result.data?.held.length === 0) {
      replaced = true
      client.removeQueries({ queryKey: key, exact: true })
      client.setQueryData(key, allow)
    }
  })
  try {
    await observer.refetch()
    expect(replaced).toBe(true)
    expect(client.getQueryData(key)).toEqual(allow)
    expect(restrict).not.toHaveBeenCalled()
  } finally {
    unsubscribe()
    stop()
    client.clear()
  }
})

it('M245: removing and recreating a consumed denial query neither clears nor replays its restriction', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const owner = new EditorDocumentOwner()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member', teamId: 'team-a' },
      sessionGeneration: 4,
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
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const key = desktopQueryKeys.gfsAffordances('dev:member:team-a', resourceId, 'main', 4)
  const entry = owner.admitReadEntry(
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
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  const reader = entry.entry.value.reader
  owner.bindReadRestrictionIngress(client, error => {
    throw error
  })
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: async () => delegationAffordances(new Set(['read']), false),
    enabled: false,
  })
  try {
    reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(
      reader
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'private draft')
    ).toBe(true)
    await observer.refetch()
    expect(reader.writeRestrictionState()).toEqual({ active: true, sequence: 1 })
    reader.detach()
    reader.attach()
    const rebind = owner.bindReadRestrictionIngress(client, error => {
      throw error
    })
    expect(reader.writeRestrictionState()).toEqual({ active: true, sequence: 1 })
    rebind()
    client.removeQueries({ queryKey: key, exact: true })
    expect(reader.writeRestrictionState()).toEqual({ active: true, sequence: 1 })
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'private draft', revision: 1 })
  } finally {
    observer.destroy()
    owner.destroy()
    client.clear()
  }
})

it('rejects a query replaced reentrantly while rechecking the scope', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const key = desktopQueryKeys.gfsAffordances('scope', 'a'.repeat(32), 'main', 4)
  const deny = delegationAffordances(new Set(), false)
  const allow = delegationAffordances(new Set(['read']), false)
  const restrict = vi.fn()
  let checks = 0
  const stop = subscribeEditorReadRestrictions(
    client,
    () => {
      if (++checks === 2) {
        client.removeQueries({ queryKey: key, exact: true })
        client.setQueryData(key, allow)
      }
      return { scope: 'scope', generation: 4, workspaceId: 'workspace', revision: 1 }
    },
    restrict,
    vi.fn()
  )
  try {
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: async () => deny,
      enabled: false,
    })
    await observer.refetch()
    expect(checks).toBe(4)
    expect(client.getQueryData(key)).toEqual(allow)
    expect(restrict).not.toHaveBeenCalled()
  } finally {
    stop()
    client.clear()
  }
})

it('rejects a held old-scope delivery during a different current scope, then accepts a fresh current denial', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const id = 'a'.repeat(32)
  let scope = 'scope-a'
  let revision = 1
  const restrict = vi.fn()
  const stop = subscribeEditorReadRestrictions(
    client,
    () => ({ scope, generation: 4, workspaceId: 'workspace', revision }),
    restrict,
    vi.fn()
  )
  let finish!: (value: ReturnType<typeof delegationAffordances>) => void
  const held = new Promise<ReturnType<typeof delegationAffordances>>(resolve => {
    finish = resolve
  })
  const observer = new QueryObserver(client, {
    queryKey: desktopQueryKeys.gfsAffordances('scope-a', id, 'main', 4),
    queryFn: () => held,
    enabled: false,
  })
  try {
    const request = observer.refetch()
    scope = 'scope-b'
    revision += 1
    finish(delegationAffordances(new Set(), false))
    await request
    expect(restrict).not.toHaveBeenCalled()
    scope = 'scope-a'
    revision += 1
    observer.setOptions({
      queryKey: desktopQueryKeys.gfsAffordances('scope-a', id, 'main', 4),
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await observer.refetch()
    expect(restrict).toHaveBeenCalledOnce()
  } finally {
    stop()
    client.clear()
  }
})

it('M247: contains a throwing editor restriction callback without failing shared Query success', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const key = desktopQueryKeys.gfsAffordances('scope', 'a'.repeat(32), 'main', 4)
  const error = new Error('editor restriction fixture')
  const report = vi.fn()
  const stop = subscribeEditorReadRestrictions(
    client,
    () => ({ scope: 'scope', generation: 4, workspaceId: 'workspace', revision: 1 }),
    () => {
      throw error
    },
    report,
    () => {
      throw error
    }
  )
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: async () => delegationAffordances(new Set(['read']), false),
    enabled: false,
  })
  try {
    const result = await observer.refetch()
    expect(result.status).toBe('success')
    expect(result.data?.held).toEqual(['read'])
    expect(report).toHaveBeenCalledWith(error)
  } finally {
    observer.destroy()
    stop()
    client.clear()
  }
})

it('conservatively applies a held unproven-origin denial after the same applicable scope returns', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const id = 'a'.repeat(32)
  let scope = 'scope-a'
  let revision = 1
  const restrict = vi.fn()
  const stop = subscribeEditorReadRestrictions(
    client,
    () => ({ scope, generation: 4, workspaceId: 'workspace', revision }),
    restrict,
    vi.fn()
  )
  let finish!: (value: ReturnType<typeof delegationAffordances>) => void
  const held = new Promise<ReturnType<typeof delegationAffordances>>(resolve => {
    finish = resolve
  })
  const observer = new QueryObserver(client, {
    queryKey: desktopQueryKeys.gfsAffordances('scope-a', id, 'main', 4),
    queryFn: () => held,
    enabled: false,
  })
  try {
    const request = observer.refetch()
    scope = 'scope-b'
    revision += 1
    scope = 'scope-a'
    revision += 1
    finish(delegationAffordances(new Set(), false))
    await request
    expect(restrict).toHaveBeenCalledOnce()
  } finally {
    stop()
    client.clear()
  }
})

it('fences the actual matching document entry and retains dirty text through a fresh proof', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
      sessionGeneration: 4,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    } as never,
    owner.capture()
  )
  const workspace = owner.getWorkspace()!
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const entry = owner.admitReadEntry(
    workspaceId,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 1,
        codec: { bom: false, newline: 'lf' },
        bytes: new TextEncoder().encode('base'),
        resource: { resourceId, drive: 'main', name: 'note.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  const reader = entry.entry.value.reader
  owner.bindReadRestrictionIngress(client, vi.fn())
  try {
    expect(reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'private draft')).toBe(true)
    const observer = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances('dev:member:', resourceId, 'main', 4),
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await observer.refetch()
    expect(reader.view()).toEqual({ kind: 'concealed' })
    expect(input.accept(1, 'stale')).toBe(false)
    expect(reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(reader.view()).toMatchObject({ text: 'private draft', revision: 1 })
  } finally {
    owner.destroy()
    client.clear()
  }
})

it('retains an applicable delivered denial when an observer restores an allow before cache notification', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
      sessionGeneration: 4,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    } as never,
    owner.capture()
  )
  const workspace = owner.getWorkspace()!
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const content = {
    kind: 'content' as const,
    text: 'base',
    version: 1,
    codec: { bom: false, newline: 'lf' as const },
    bytes: new TextEncoder().encode('base'),
    resource: { resourceId, drive: 'main', name: 'note.md' } as never,
  }
  let resolvePending!: (value: typeof content) => void
  const pending = new Promise<typeof content>(resolve => {
    resolvePending = resolve
  })
  const read = vi
    .fn()
    .mockResolvedValueOnce(content)
    .mockReturnValueOnce(pending)
    .mockResolvedValue(content)
  const entry = owner.admitReadEntry(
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
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  const reader = entry.entry.value.reader
  owner.bindReadRestrictionIngress(client, vi.fn())
  const key = desktopQueryKeys.gfsAffordances('dev:member:', resourceId, 'main', 4)
  const allowed = delegationAffordances(new Set(['read']), false)
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: async () => delegationAffordances(new Set(), false),
    enabled: false,
  })
  let restored = false
  const unobserve = observer.subscribe(result => {
    if (!restored && result.data?.held.length === 0) {
      restored = true
      client.setQueryData(key, allowed)
    }
  })
  try {
    expect(reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'private draft')).toBe(true)
    expect(reader.start()).toBe('started')
    await observer.refetch()
    expect(restored).toBe(true)
    expect(client.getQueryData(key)).toEqual(allowed)
    expect(reader.view()).toEqual({ kind: 'concealed' })
    expect(input.accept(1, 'stale')).toBe(false)
    resolvePending(content)
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(reader.view()).toEqual({ kind: 'concealed' })
    expect(reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'private draft', revision: 1 })
    expect(read).toHaveBeenCalledTimes(3)
  } finally {
    unobserve()
    owner.destroy()
    client.clear()
  }
})

it('fences accepted input after write denial and keeps an explicit recovery Save available', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
      sessionGeneration: 4,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    } as never,
    owner.capture()
  )
  const workspace = owner.getWorkspace()!
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const entry = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 7,
        codec: { bom: false, newline: 'lf' },
        bytes: new TextEncoder().encode('base'),
        resource: { resourceId, drive: 'main', name: 'note.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  const reader = entry.entry.value.reader
  const send = vi.fn(async (_snapshot: unknown) => ({ kind: 'refused' as const }))
  let deliveries = 0
  const stopDeliveryCount = client.getQueryCache().subscribe(event => {
    if (event.type === 'updated' && event.action.type === 'success' && !event.action.manual)
      deliveries += 1
  })
  owner.bindReadRestrictionIngress(client, vi.fn())
  try {
    expect(reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'local draft')).toBe(true)
    const observer = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances('dev:member:', resourceId, 'main', 4),
      queryFn: async () => delegationAffordances(new Set(['read']), false),
      enabled: false,
    })
    const delivered = await observer.refetch()
    expect(delivered.data?.held).toEqual(['read'])
    expect(deliveries).toBe(1)
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'local draft', revision: 1 })
    expect(send).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(reader.writeRestrictionState().active).toBe(true)
    expect(input.accept(1, 'rejected edit')).toBe(false)
    expect(
      reader.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send,
      })
    ).toBe('unavailable')
    expect(send).not.toHaveBeenCalled()
    expect(
      reader.startSave({
        intent: 'recovery',
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send,
      })
    ).toBe('started')
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]![0]).toMatchObject({ text: 'local draft', ifMatch: 7 })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(reader.saveResult()).toEqual({ kind: 'refused' })
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'local draft', revision: 1 })
  } finally {
    stopDeliveryCount()
    owner.destroy()
    client.clear()
  }
})

it('uses the synchronously accepted session publication before any App layout effect', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const owner = new EditorDocumentOwner()
  const service = {
    environmentKey: 'dev',
    restRouteBase: 'https://service.example.test',
    configuredRpcOrigin: null,
  }
  const session = (generation: number, teamId: string) =>
    ({
      authenticated: true,
      me: { id: 'member', teamId },
      sessionGeneration: generation,
      sandboxUiSessionEpoch: 1,
      editorService: service,
    }) as never
  owner.publish(session(1, 'team-a'), owner.capture())
  owner.bindReadRestrictionIngress(client, vi.fn())
  const workspace = owner.getWorkspace()!
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const entry = owner.admitReadEntry(
    workspaceId,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'private',
        version: 1,
        codec: { bom: false, newline: 'lf' },
        bytes: new TextEncoder().encode('private'),
        resource: { resourceId, drive: 'main', name: 'note.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  const deliver = async (scope: string, generation: number) => {
    const observer = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances(scope, resourceId, 'main', generation),
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await observer.refetch()
  }
  try {
    entry.entry.value.reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(entry.entry.value.reader.view()).toMatchObject({ text: 'private' })
    owner.publish(session(2, 'team-b'), owner.capture())
    await deliver('dev:member:team-a', 1)
    expect(entry.entry.value.reader.view()).toMatchObject({ text: 'private' })
    await deliver('dev:member:team-b', 2)
    expect(entry.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  } finally {
    owner.destroy()
    client.clear()
  }
})

it('applies a current renderer query denial while runtime configuration is not yet published', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const owner = new EditorDocumentOwner()
  const me = { id: 'member', teamId: 'team-a' }
  owner.publish(
    {
      authenticated: true,
      me,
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
  owner.bindReadRestrictionIngress(client, vi.fn())
  const workspace = owner.getWorkspace()!
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const entry = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'private',
        version: 1,
        codec: { bom: false, newline: 'lf' },
        bytes: new TextEncoder().encode('private'),
        resource: { resourceId, drive: 'main', name: 'note.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  try {
    entry.entry.value.reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(entry.entry.value.reader.view()).toMatchObject({ text: 'private' })
    const scope = gfsSessionScope({
      isAuthenticated: true,
      me: me as never,
      runtimeConfigState: null,
    })!
    const observer = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances(scope, resourceId, 'main', 1),
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await observer.refetch()
    expect(entry.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  } finally {
    owner.destroy()
    client.clear()
  }
})

it('does not roll the ingress scope back on an older same-generation session reply', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
  owner.bindReadRestrictionIngress(client, vi.fn())
  const workspace = owner.getWorkspace()!
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const entry = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'private',
        version: 1,
        codec: { bom: false, newline: 'lf' },
        bytes: new TextEncoder().encode('private'),
        resource: { resourceId, drive: 'main', name: 'note.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  try {
    entry.entry.value.reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const earlier = owner.capture()
    owner.publish(session('team-b'), owner.capture())
    owner.publish(session('team-a'), earlier)
    const observer = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances('dev:member:team-b', resourceId, 'main', 1),
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await observer.refetch()
    expect(entry.entry.value.reader.view()).toEqual({ kind: 'concealed' })
  } finally {
    owner.destroy()
    client.clear()
  }
})

it('rejects a prior team denial yet applies the current blank-environment query after same-generation publication', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const owner = new EditorDocumentOwner()
  const editorService = {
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
      editorService,
    }) as never
  owner.publish(session('team-a'), owner.capture())
  owner.bindReadRestrictionIngress(client, vi.fn())
  const workspace = owner.getWorkspace()!
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const entry = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'private',
        version: 1,
        bytes: new TextEncoder().encode('private'),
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
  if (entry.kind !== 'admitted') throw new Error('expected admission')
  const denied = delegationAffordances(new Set(), false)
  let finishOld!: (value: typeof denied) => void
  const oldResult = new Promise<typeof denied>(resolve => {
    finishOld = resolve
  })
  const rendererScope = (teamId: string) =>
    gfsSessionScope({
      isAuthenticated: true,
      me: { id: 'member', teamId } as never,
      runtimeConfigState: null,
    })!
  const oldTeamScope = gfsSessionScope({
    isAuthenticated: true,
    me: { id: 'member', teamId: 'team-a' } as never,
    runtimeConfigState: { envKey: 'dev' } as never,
  })!
  const old = new QueryObserver(client, {
    queryKey: desktopQueryKeys.gfsAffordances(oldTeamScope, resourceId, 'main', 1),
    queryFn: () => oldResult,
    enabled: false,
  })
  try {
    entry.entry.value.reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const input = entry.entry.value.reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'private draft')).toBe(true)
    expect(entry.entry.value.reader.restrictWrite()).toBe(true)
    const restrictionBeforeScopeChange = entry.entry.value.reader.writeRestrictionState()
    const pending = old.refetch()
    owner.publish(session('team-b'), owner.capture())
    expect(entry.entry.value.reader.writeRestrictionState()).toEqual(restrictionBeforeScopeChange)
    finishOld(denied)
    await pending
    expect(entry.entry.value.reader.view()).toEqual({ kind: 'concealed' })
    expect(entry.entry.value.reader.writeRestrictionState().active).toBe(true)
    expect(entry.entry.value.reader.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(entry.entry.value.reader.view()).toMatchObject({ text: 'private draft', revision: 1 })
    const obsoleteEnvironment = gfsSessionScope({
      isAuthenticated: true,
      me: { id: 'member', teamId: 'team-b' } as never,
      runtimeConfigState: { envKey: 'old-env' } as never,
    })!
    const oldEnvironmentQuery = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances(obsoleteEnvironment, resourceId, 'main', 1),
      queryFn: async () => denied,
      enabled: false,
    })
    await oldEnvironmentQuery.refetch()
    expect(entry.entry.value.reader.view()).toMatchObject({ text: 'private draft', revision: 1 })
    const current = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances(rendererScope('team-b'), resourceId, 'main', 1),
      queryFn: async () => denied,
      enabled: false,
    })
    await current.refetch()
    expect(entry.entry.value.reader.view()).toEqual({ kind: 'concealed' })
    expect(input.accept(1, 'obsolete input')).toBe(false)
  } finally {
    owner.destroy()
    client.clear()
  }
})

it('rejects a known old environment even when account, team and generation match', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const restrict = vi.fn()
  const stop = subscribeEditorReadRestrictions(
    client,
    () => ({ scope: 'dev:member:team-b', generation: 1, workspaceId: 'workspace', revision: 1 }),
    restrict,
    vi.fn()
  )
  const deliver = async (scope: string) => {
    const observer = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances(scope, resourceId, 'main', 1),
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await observer.refetch()
  }
  try {
    await deliver('old-env:member:team-b')
    expect(restrict).not.toHaveBeenCalled()
    await deliver('dev:member:team-b')
    expect(restrict).toHaveBeenCalledOnce()
  } finally {
    stop()
    client.clear()
  }
})

it('rejects a known prior team even when environment, account and generation match', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const resourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const restrict = vi.fn()
  const stop = subscribeEditorReadRestrictions(
    client,
    () => ({ scope: 'dev:member:team-b', generation: 1, workspaceId: 'workspace', revision: 1 }),
    restrict,
    vi.fn()
  )
  const deliver = async (scope: string) => {
    const observer = new QueryObserver(client, {
      queryKey: desktopQueryKeys.gfsAffordances(scope, resourceId, 'main', 1),
      queryFn: async () => delegationAffordances(new Set(), false),
      enabled: false,
    })
    await observer.refetch()
  }
  try {
    await deliver('dev:member:team-a')
    expect(restrict).not.toHaveBeenCalled()
    await deliver('dev:member:team-b')
    expect(restrict).toHaveBeenCalledOnce()
  } finally {
    stop()
    client.clear()
  }
})
