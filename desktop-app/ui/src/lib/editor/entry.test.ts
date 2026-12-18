import { describe, expect, it, vi } from 'vitest'
import type { EditorReadResult } from '../../../../src/gfs/editorOutcome'
import { EditorDocumentOwner } from './documentOwner'
import { type EditorEntryReadDependencies, EditorEntryReadOwner } from './entry'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}
const content = (text: string, version: number): EditorReadResult => ({
  kind: 'content',
  text,
  version,
  codec: { bom: false, newline: 'lf' },
  bytes: new TextEncoder().encode(text),
  resource: { resourceId: 'resource', drive: 'main', name: 'note.md' } as never,
})
function admitReader(
  documentOwner: EditorDocumentOwner,
  resourceId: string,
  temporary: EditorEntryReadOwner
) {
  const current = documentOwner.getWorkspace()!
  const candidate = current.registry.begin()!
  const deps = (temporary as unknown as { deps: EditorEntryReadDependencies }).deps
  const result = documentOwner.admitReadEntry(
    current.workspace.identity.workspaceIncarnation,
    candidate,
    { drive: 'main', resourceId },
    () => true,
    deps
  )
  temporary.dispose()
  if (result.kind !== 'admitted') throw new Error('expected model admission')
  return result.entry
}
const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function captureOpenConflictDecision(
  owner: EditorEntryReadOwner,
  interactionRevision: () => number
) {
  owner.setConflictDecisionOpen(true)
  return owner.captureConflictDecision(interactionRevision)
}

describe('entry read ownership', () => {
  it('keeps a delivery received during a held read and starts a strictly later follow-on', async () => {
    const first = deferred<EditorReadResult>()
    const second = deferred<EditorReadResult>()
    const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    expect(owner.start()).toBe('started')
    expect(owner.deliver(1)).toBe(true)
    expect(owner.start()).toBe('joined')
    expect(read).toHaveBeenCalledTimes(1)
    first.resolve(content('one', 1))
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    second.resolve(content('two', 2))
    await flush()
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'one',
      verifiedFloor: 2,
    })
  })

  it('a repeated expiry fences an in-flight recovery proof and a later fresh proof can reveal', async () => {
    const recovery = deferred<EditorReadResult>()
    const fresh = deferred<EditorReadResult>()
    const read = vi
      .fn()
      .mockResolvedValueOnce(content('private', 1))
      .mockReturnValueOnce(recovery.promise)
      .mockReturnValueOnce(fresh.promise)
    const owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    expect(owner.startReload()).toBe('started')
    await flush()
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'private' })
    owner.conceal()
    expect(owner.view()).toEqual({ kind: 'concealed' })
    owner.start()
    owner.conceal()
    recovery.resolve(content('private', 2))
    await flush()
    expect(owner.view()).toEqual({ kind: 'concealed' })
    owner.start()
    fresh.resolve(content('private', 3))
    await flush()
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'private',
      verifiedFloor: 3,
    })
  })

  it('a stale old owner cannot clear or publish into a newer read', async () => {
    const old = deferred<EditorReadResult>()
    const newer = deferred<EditorReadResult>()
    const read = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(newer.promise)
    const owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    owner.conceal()
    owner.start()
    old.resolve(content('old', 1))
    await flush()
    expect(owner.start()).toBe('joined')
    expect(owner.view()).toEqual({ kind: 'concealed' })
    newer.resolve(content('new', 2))
    await flush()
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'new' })
  })

  it('detachment discards kept demand without canceling a current bounded read', async () => {
    const pending = deferred<EditorReadResult>()
    const read = vi.fn().mockReturnValue(pending.promise)
    const owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    owner.deliver(1)
    owner.detach()
    pending.resolve(content('offscreen', 1))
    await flush()
    expect(read).toHaveBeenCalledTimes(1)
    expect(owner.start()).toBe('unavailable')
    owner.attach()
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'offscreen' })
  })
})

it('does not start transport if a synchronous listener conceals at admission', () => {
  const read = vi.fn()
  // Use a one-shot notification so the conceal notification itself is not recursive.
  let once = true
  const stable = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    onChange: () => {
      if (once) {
        once = false
        stable.conceal()
      }
    },
  })
  stable.start()
  expect(read).not.toHaveBeenCalled()
  expect(stable.view()).toEqual({ kind: 'concealed' })
})

it('only retries current transient failures with the approved first delay', async () => {
  vi.useFakeTimers()
  try {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'failure', reason: 'retryable' })
      .mockResolvedValueOnce(content('fresh', 1))
    const owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    await flush()
    expect(owner.status()).toBe('retryable')
    await vi.advanceTimersByTimeAsync(4999)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'fresh' })
    owner.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it('expires an ignored IPC promise on the original local deadline and fences its late bytes', async () => {
  vi.useFakeTimers()
  try {
    const pending = deferred<EditorReadResult>()
    const read = vi.fn().mockReturnValue(pending.promise)
    const owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    expect(read.mock.calls[0]?.[0]?.remainingMs).toBeGreaterThan(0)
    await vi.advanceTimersByTimeAsync(300000)
    expect(owner.status()).toBe('retryable')
    pending.resolve(content('late', 1))
    await flush()
    expect(owner.view()).toEqual({ kind: 'concealed' })
    owner.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it('does not publish a response after the original deadline even when its timer has not run', async () => {
  const pending = deferred<EditorReadResult>()
  let now = 1000
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  try {
    const read = vi.fn().mockReturnValue(pending.promise)
    const owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    now += 300001
    pending.resolve(content('too late', 1))
    await flush()
    expect(owner.view()).toEqual({ kind: 'concealed' })
    expect(owner.status()).toBe('retryable')
    owner.dispose()
  } finally {
    clock.mockRestore()
  }
})

it('does not publish when an applicability callback conceals reentrantly', async () => {
  const pending = deferred<EditorReadResult>()
  let owner!: EditorEntryReadOwner
  owner = new EditorEntryReadOwner({
    read: () => pending.promise,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => {
      owner.conceal()
      return true
    },
    onSessionExpired: () => {},
  })
  owner.start()
  pending.resolve(content('private', 1))
  await flush()
  expect(owner.view()).toEqual({ kind: 'concealed' })
  owner.dispose()
})

it('does not publish when the access callback conceals reentrantly', async () => {
  const pending = deferred<EditorReadResult>()
  let owner!: EditorEntryReadOwner
  let once = true
  owner = new EditorEntryReadOwner({
    read: () => pending.promise,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => {
      if (once) {
        once = false
        owner.conceal()
      }
      return true
    },
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  pending.resolve(content('private', 1))
  await flush()
  expect(owner.view()).toEqual({ kind: 'concealed' })
  owner.dispose()
})

it('does not expose cached text if a selector access check conceals synchronously', async () => {
  let owner!: EditorEntryReadOwner
  let concealOnCheck = false
  owner = new EditorEntryReadOwner({
    read: async () => content('private', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => {
      if (concealOnCheck) owner.conceal()
      return true
    },
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'private' })
  concealOnCheck = true
  expect(owner.view()).toEqual({ kind: 'concealed' })
  owner.dispose()
})

it('does not dispatch if a launch-time access check conceals synchronously', () => {
  const read = vi.fn()
  let calls = 0
  let owner!: EditorEntryReadOwner
  owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => {
      if (++calls === 2) owner.conceal()
      return true
    },
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  expect(read).not.toHaveBeenCalled()
  owner.dispose()
})

it('does not admit when an eligibility check disposes synchronously', () => {
  const read = vi.fn()
  let owner!: EditorEntryReadOwner
  owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => {
      owner.dispose()
      return true
    },
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  expect(owner.start()).toBe('unavailable')
  expect(read).not.toHaveBeenCalled()
})

it('an obsolete failure cannot conceal a replacement started by an authority predicate', async () => {
  const old = deferred<EditorReadResult>()
  const fresh = deferred<EditorReadResult>()
  const read = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  let owner!: EditorEntryReadOwner
  let replace = false
  owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => {
      if (replace) {
        replace = false
        owner.conceal()
        owner.start()
      }
      return true
    },
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  replace = true
  old.resolve({ kind: 'failure', reason: 'session_expired' })
  await flush()
  fresh.resolve(content('current', 2))
  await flush()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'current' })
  owner.dispose()
})

it('does not schedule retry after eligibility synchronously conceals during settlement', async () => {
  vi.useFakeTimers()
  try {
    const read = vi.fn().mockResolvedValue({ kind: 'failure', reason: 'retryable' })
    let owner!: EditorEntryReadOwner
    let calls = 0
    owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => true,
      canRead: () => {
        if (++calls === 4) owner.conceal()
        return true
      },
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    await flush()
    await vi.advanceTimersByTimeAsync(6000)
    expect(read).toHaveBeenCalledTimes(1)
    owner.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it.each(['false', 'throw'] as const)(
  'does not let an obsolete applicability callback that returns %s clobber a replacement',
  async outcome => {
    const old = deferred<EditorReadResult>()
    const fresh = deferred<EditorReadResult>()
    const read = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    let owner!: EditorEntryReadOwner
    let replace = true
    owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => {
        if (replace) {
          replace = false
          owner.conceal()
          owner.start()
          if (outcome === 'throw') throw new Error('fixture applicability error')
          return false
        }
        return true
      },
      onSessionExpired: () => {},
    })
    owner.start()
    old.resolve(content('old', 1))
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.status()).toBe('loading')
    expect(owner.view()).toEqual({ kind: 'concealed' })
    fresh.resolve(content('fresh', 2))
    await flush()
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'fresh' })
    owner.dispose()
  }
)

it('delivers current expiry before a conceal notification can replace the workspace', async () => {
  const pending = deferred<EditorReadResult>()
  const events: string[] = []
  let current = true
  let owner!: EditorEntryReadOwner
  owner = new EditorEntryReadOwner({
    read: () => pending.promise,
    isCurrent: () => current,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {
      events.push('purge')
    },
    onChange: () => {
      if (owner.status() === 'restricted') {
        events.push('replace')
        current = false
      }
    },
  })
  owner.start()
  pending.resolve({ kind: 'failure', reason: 'session_expired' })
  await flush()
  expect(events).toEqual(['purge', 'replace'])
  expect(owner.view()).toEqual({ kind: 'concealed' })
  owner.dispose()
})

it('atomically fences every registered entry before notification or reentrant recovery', async () => {
  const documentOwner = new EditorDocumentOwner()
  documentOwner.publish(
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
    documentOwner.capture()
  )
  const workspaceId = documentOwner.getWorkspace()!.workspace.identity.workspaceIncarnation
  const old = deferred<EditorReadResult>()
  const recovery = deferred<EditorReadResult>()
  const events: string[] = []
  let ownerA!: EditorEntryReadOwner
  let ownerB!: EditorEntryReadOwner
  let count = 0
  let reenter = true
  ownerB = new EditorEntryReadOwner({
    read: async () => content('private-b', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    onChange: () => {
      if (ownerB.status() === 'restricted') events.push('b-fenced')
    },
  })
  ownerA = new EditorEntryReadOwner({
    read: () => {
      count += 1
      if (count === 1) return old.promise
      events.push('recovery')
      return recovery.promise
    },
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {
      events.push('purge-begin')
      expect(documentOwner.purgeReadEntries(workspaceId)).toBe(true)
      events.push('purge-end')
    },
    onChange: () => {
      if (reenter && ownerA.status() === 'restricted') {
        reenter = false
        expect(ownerB.view()).toEqual({ kind: 'concealed' })
        expect(ownerA.start()).toBe('unavailable')
        events.push('a-fenced')
      }
    },
  })
  ownerA = admitReader(documentOwner, 'a', ownerA).value.reader
  ownerB = admitReader(documentOwner, 'b', ownerB).value.reader
  try {
    ownerB.start()
    await flush()
    expect(ownerB.view()).toMatchObject({ kind: 'visible', text: 'private-b' })
    ownerA.start()
    old.resolve({ kind: 'failure', reason: 'session_expired' })
    await flush()
    expect(events).toEqual(['purge-begin', 'a-fenced', 'b-fenced', 'purge-end'])
    expect(ownerB.view()).toEqual({ kind: 'concealed' })
    expect(ownerA.start()).toBe('started')
    expect(events.at(-1)).toBe('recovery')
  } finally {
    documentOwner.destroy()
  }
})

it('rejects a stale workspace purge and disposes registered readers on reset', async () => {
  const documentOwner = new EditorDocumentOwner()
  documentOwner.publish(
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
    documentOwner.capture()
  )
  const workspaceId = documentOwner.getWorkspace()!.workspace.identity.workspaceIncarnation
  const read = vi.fn(async () => content('private', 1))
  let entry = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  entry = admitReader(documentOwner, 'entry', entry).value.reader
  entry.start()
  await flush()
  expect(entry.view()).toMatchObject({ kind: 'visible', text: 'private' })
  expect(documentOwner.purgeReadEntries('stale-workspace')).toBe(false)
  expect(entry.view()).toMatchObject({ kind: 'visible', text: 'private' })
  documentOwner.retire()
  expect(entry.view()).toEqual({ kind: 'concealed' })
  expect(entry.start()).toBe('unavailable')
  expect(read).toHaveBeenCalledTimes(1)
  documentOwner.destroy()
})

it('invalidates pending candidate admission during purge and permits fresh post-purge edit', () => {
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
  const current = owner.getWorkspace()!
  const registry = current.registry
  const old = registry.begin()!
  const key = { drive: 'main', resourceId: 'resource' }
  const temporary = new EditorEntryReadOwner({
    read: async () => content('x', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    onChange: () => {
      expect(registry.begin()).toBeNull()
      expect(
        owner.admitReadEntry(
          current.workspace.identity.workspaceIncarnation,
          old,
          key,
          () => true,
          (temporary as unknown as { deps: EditorEntryReadDependencies }).deps
        ).kind
      ).toBe('obsolete')
    },
  })
  admitReader(owner, 'existing', temporary)
  expect(owner.purgeReadEntries(current.workspace.identity.workspaceIncarnation)).toBe(true)
  expect(
    owner.admitReadEntry(
      current.workspace.identity.workspaceIncarnation,
      old,
      key,
      () => true,
      (temporary as unknown as { deps: EditorEntryReadDependencies }).deps
    ).kind
  ).toBe('obsolete')
  const fresh = registry.begin()!
  expect(
    owner.admitReadEntry(
      current.workspace.identity.workspaceIncarnation,
      fresh,
      key,
      () => true,
      (temporary as unknown as { deps: EditorEntryReadDependencies }).deps
    ).kind
  ).toBe('admitted')
  owner.destroy()
})

it('unregistering a reader during purge disposes it before its gate can be removed', async () => {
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
  const id = owner.getWorkspace()!.workspace.identity.workspaceIncarnation
  const readB = vi.fn(async () => content('b', 1))
  let b = new EditorEntryReadOwner({
    read: readB,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  let releaseB = () => {}
  let a = new EditorEntryReadOwner({
    read: async () => content('a', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    onChange: () => {
      if (a.status() === 'restricted') {
        releaseB()
        expect(b.start()).toBe('unavailable')
      }
    },
  })
  a = admitReader(owner, 'a', a).value.reader
  const admittedB = admitReader(owner, 'b', b)
  b = admittedB.value.reader
  releaseB = () => {
    expect(owner.retireReadEntry(id, admittedB)).toBe(false)
  }
  expect(owner.purgeReadEntries(id)).toBe(true)
  expect(readB).not.toHaveBeenCalled()
  owner.destroy()
})

it('notifies every fenced reader even when one notification throws and surfaces the error', async () => {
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
  const id = owner.getWorkspace()!.workspace.identity.workspaceIncarnation
  const notified = vi.fn()
  let a = new EditorEntryReadOwner({
    read: async () => content('a', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    onChange: () => {
      if (a.status() === 'restricted') throw new Error('fixture notify error')
    },
  })
  let b = new EditorEntryReadOwner({
    read: async () => content('b', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    onChange: () => {
      if (b.status() === 'restricted') notified()
    },
  })
  a = admitReader(owner, 'a', a).value.reader
  b = admitReader(owner, 'b', b).value.reader
  expect(() => owner.purgeReadEntries(id)).toThrow('fixture notify error')
  expect(notified).toHaveBeenCalledOnce()
  expect(a.view()).toEqual({ kind: 'concealed' })
  expect(b.view()).toEqual({ kind: 'concealed' })
  owner.destroy()
})

it('keeps a detached draft private through purge and requires fresh proof on reattachment', async () => {
  const documentOwner = new EditorDocumentOwner()
  documentOwner.publish(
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
    documentOwner.capture()
  )
  const workspaceId = documentOwner.getWorkspace()!.workspace.identity.workspaceIncarnation
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('private draft', 1))
    .mockResolvedValueOnce(content('different remote', 2))
  let entry = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  entry = admitReader(documentOwner, 'entry', entry).value.reader
  entry.start()
  await flush()
  expect(entry.view()).toMatchObject({
    kind: 'visible',
    text: 'private draft',
  })
  entry.detach()
  expect(documentOwner.purgeReadEntries(workspaceId)).toBe(true)
  expect(entry.view()).toEqual({ kind: 'concealed' })
  expect(entry.start()).toBe('unavailable')
  entry.attach()
  expect(entry.view()).toEqual({ kind: 'concealed' })
  entry.start()
  await flush()
  expect(entry.view()).toMatchObject({
    kind: 'visible',
    text: 'private draft',
    verifiedFloor: 2,
  })
  expect(read).toHaveBeenCalledTimes(2)
  documentOwner.destroy()
})

it('retains accepted dirty input privately across expiry and requires a fresh read to reveal', async () => {
  const recovery = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(recovery.promise)
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  const input = owner.attachInput(
    () => true,
    () => 0
  )
  expect(input).not.toBeNull()
  expect(input!.accept(0, 'accepted work')).toBe(true)
  expect(owner.view()).toMatchObject({
    kind: 'visible',
    text: 'accepted work',
  })
  owner.conceal()
  expect(owner.view()).toEqual({ kind: 'concealed' })
  expect(input!.accept(1, 'obsolete input')).toBe(false)
  owner.start()
  expect(owner.view()).toEqual({ kind: 'concealed' })
  recovery.resolve(content('base', 2))
  await flush()
  expect(owner.view()).toMatchObject({
    kind: 'visible',
    text: 'accepted work',
    verifiedFloor: 2,
  })
})

it('blocks ordinary editing and Save after write denial, then clears only on current attributed recovery success', async () => {
  const send = vi.fn(async (_snapshot: unknown) => ({
    kind: 'saved' as const,
    version: 2,
    authorityTupleCurrent: true,
  }))
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    expect(owner.start()).toBe('started')
    await flush()
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'accepted draft')).toBe(true)
    expect(owner.restrictWrite()).toBe(true)
    expect(owner.writeRestrictionState()).toEqual({
      active: true,
      sequence: 1,
    })
    expect(input.accept(1, 'rejected replacement')).toBe(false)
    const options = {
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send,
    }
    expect(owner.startSave(options)).toBe('unavailable')
    expect(send).not.toHaveBeenCalled()
    expect(owner.startSave({ ...options, intent: 'recovery' })).toBe('started')
    expect(send).toHaveBeenCalledOnce()
    await flush()
    expect(owner.writeRestrictionState()).toEqual({
      active: false,
      sequence: 1,
    })
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'accepted draft',
      verifiedFloor: 2,
    })
    expect(owner.startSave({ ...options, intent: 'recovery' })).toBe('unavailable')
    expect(send).toHaveBeenCalledOnce()
    const recoveredInput = owner.attachInput(
      () => true,
      () => 0
    )
    expect(recoveredInput).not.toBeNull()
    expect(recoveredInput!.accept(1, 'after recovery')).toBe(true)
    expect(owner.startSave({ ...options, intent: 'recovery' })).toBe('started')
    expect(send).toHaveBeenCalledTimes(2)
  } finally {
    owner.dispose()
  }
})

it('keeps an ordinary Save admitted before a later write restriction as one attempt', async () => {
  const send = vi.fn(async () => ({
    kind: 'saved' as const,
    version: 2,
    authorityTupleCurrent: true,
  }))
  let owner!: EditorEntryReadOwner
  let delivered = false
  let armed = false
  owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    onChange: () => {
      if (armed && !delivered) {
        delivered = true
        expect(owner.restrictWrite()).toBe(true)
      }
    },
  })
  try {
    owner.start()
    await flush()
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'accepted draft')).toBe(true)
    armed = true
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 5000,
        send,
      })
    ).toBe('started')
    expect(delivered).toBe(true)
    expect(send).toHaveBeenCalledOnce()
    await flush()
    expect(owner.writeRestrictionState()).toEqual({
      active: true,
      sequence: 1,
    })
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'accepted draft',
      verifiedFloor: 2,
    })
  } finally {
    owner.dispose()
  }
})

it('requires the current risk acknowledgement to discard an active Save and fences its late result', async () => {
  const result = deferred<{
    kind: 'saved'
    version: number
    authorityTupleCurrent: true
  }>()
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'accepted draft')).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 5000,
        send: () => result.promise,
      })
    ).toBe('started')
    await flush()
    const risk = owner.captureSaveRisk()
    expect(risk.requiresWarning).toBe(true)
    expect(
      owner.discardVisibleDraft({
        riskRevision: risk.revision,
        warningAcknowledged: false,
      })
    ).toBe(false)
    expect(
      owner.discardVisibleDraft({
        riskRevision: risk.revision,
        warningAcknowledged: true,
      })
    ).toBe(true)
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'base',
      verifiedFloor: 1,
    })
    expect(owner.hasActiveSave()).toBe(false)
    expect(owner.mayStillChange()).toBe(true)
    result.resolve({ kind: 'saved', version: 2, authorityTupleCurrent: true })
    await flush()
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'base',
      verifiedFloor: 1,
    })
    expect(owner.saveResult()).toEqual({ kind: 'unknown' })
  } finally {
    owner.dispose()
  }
})

it('rejects a close-risk acknowledgement after an uncertain result advances its revision', async () => {
  const result = deferred<{ kind: 'unknown' }>()
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'accepted draft')).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 5000,
        send: () => result.promise,
      })
    ).toBe('started')
    await flush()
    const stale = owner.captureSaveRisk()
    result.resolve({ kind: 'unknown' })
    await flush()
    expect(owner.captureSaveRisk().revision).toBeGreaterThan(stale.revision)
    expect(
      owner.discardVisibleDraft({
        riskRevision: stale.revision,
        warningAcknowledged: true,
      })
    ).toBe(false)
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'accepted draft',
    })
  } finally {
    owner.dispose()
  }
})

it.each([
  [{ kind: 'saved', version: 2, authorityTupleCurrent: false } as const, 'superseded authority'],
  [{ kind: 'conflict' } as const, 'CAS conflict'],
  [{ kind: 'unknown' } as const, 'uncertain outcome'],
])('does not clear a write restriction after %s', async (result, _description) => {
  const send = vi.fn(async (_snapshot: unknown) => result)
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    expect(owner.restrictWrite()).toBe(true)
    expect(
      owner.startSave({
        intent: 'recovery',
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send,
      })
    ).toBe('started')
    await flush()
    expect(owner.writeRestrictionState()).toEqual({
      active: true,
      sequence: 1,
    })
  } finally {
    owner.dispose()
  }
})

it('retains an oversized local draft, blocks its Save, and allows a corrected snapshot', async () => {
  const send = vi.fn(async (_snapshot: unknown) => ({
    kind: 'saved' as const,
    version: 2,
  }))
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    const oversized = 'x'.repeat(2 * 1024 * 1024 + 1)
    expect(input.accept(0, oversized)).toBe(true)
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: oversized,
      revision: 1,
    })
    expect(owner.draftDiagnosis()).toEqual({
      revision: 1,
      kind: 'content_too_large',
    })
    expect(owner.hasUnresolvedText()).toBe(true)
    const options = {
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send,
    }
    expect(owner.startSave(options)).toBe('unavailable')
    expect(send).not.toHaveBeenCalled()
    owner.conceal()
    expect(owner.view()).toEqual({ kind: 'concealed' })
    expect(owner.draftDiagnosis()).toBeNull()
    expect(input.accept(1, 'old callback')).toBe(false)
    owner.start()
    await flush()
    expect(owner.view()).toMatchObject({ text: oversized, revision: 1 })
    const recoveredInput = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(recoveredInput.accept(1, 'corrected')).toBe(true)
    expect(owner.draftDiagnosis()).toEqual({ revision: 2, kind: 'valid' })
    expect(owner.startSave(options)).toBe('started')
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]![0]).toMatchObject({
      text: 'corrected',
      ifMatch: 1,
    })
    await flush()
  } finally {
    owner.dispose()
  }
})

it.each([
  {
    text: 'é'.repeat(1024 * 1024 + 1),
    codec: { bom: false, newline: 'lf' as const },
  },
  {
    text: '\n'.repeat(1024 * 1024),
    codec: { bom: true, newline: 'crlf' as const },
  },
  { text: 'incomplete\ud800', codec: { bom: false, newline: 'lf' as const } },
])('retains an unencodable local snapshot and never sends it', async ({ text, codec }) => {
  const initial = content('base', 1)
  if (initial.kind !== 'content') throw new Error('expected content fixture')
  const send = vi.fn(async (_snapshot: unknown) => ({
    kind: 'unknown' as const,
  }))
  const owner = new EditorEntryReadOwner({
    read: async () => ({ ...initial, codec }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, text)).toBe(true)
    expect(owner.view()).toMatchObject({ text, revision: 1 })
    expect(owner.draftDiagnosis()).toEqual({
      revision: 1,
      kind: text.includes('\ud800') ? 'invalid_text' : 'content_too_large',
    })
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

it('permits an exactly two MiB encoded snapshot including BOM and CRLF expansion', async () => {
  const initial = content('base', 1)
  if (initial.kind !== 'content') throw new Error('expected content fixture')
  const send = vi.fn(async (_snapshot: unknown) => ({
    kind: 'unknown' as const,
  }))
  const owner = new EditorEntryReadOwner({
    read: async () => ({ ...initial, codec: { bom: true, newline: 'crlf' } }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    const text = '\n'.repeat(1024 * 1024 - 2) + 'a'
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, text)
    ).toBe(true)
    expect(owner.draftDiagnosis()).toEqual({ revision: 1, kind: 'valid' })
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
      text,
      codec: { bom: true, newline: 'crlf' },
      ifMatch: 1,
    })
    await flush()
  } finally {
    owner.dispose()
  }
})

it('uses the codec size-first diagnosis for a too-long draft that also has an unpaired surrogate', async () => {
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'x'.repeat(2 * 1024 * 1024) + '\ud800')
    ).toBe(true)
    expect(owner.draftDiagnosis()).toEqual({
      revision: 1,
      kind: 'content_too_large',
    })
  } finally {
    owner.dispose()
  }
})

it('does not let a reentrant input mount replace the later mount', async () => {
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  let newer: ReturnType<typeof owner.attachInput> = null
  const stale = owner.attachInput(
    () => {
      newer = owner.attachInput(
        () => true,
        () => 0
      )
      return true
    },
    () => 0
  )
  expect(stale).toBeNull()
  expect(newer).not.toBeNull()
  expect(newer!.accept(0, 'new mount')).toBe(true)
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'new mount' })
})

it('rejects an input mount invalidated by a reentrant detach', async () => {
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner.attachInput(
      () => {
        owner.detach()
        return true
      },
      () => 0
    )
  ).toBeNull()
  expect(owner.view()).toMatchObject({ text: 'base' })
})

it('rejects an input proposal when its authority changes during the mount check', async () => {
  let current = true
  let invalidate = false
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => current,
    canRead: () => true,
    canExpose: () => current,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  const input = owner.attachInput(
    () => {
      if (invalidate) current = false
      return true
    },
    () => 0
  )!
  invalidate = true
  expect(input.accept(0, 'obsolete edit')).toBe(false)
  current = true
  owner.start()
  await flush()
  expect(owner.view()).toMatchObject({ text: 'base' })
})

it('surfaces a notification error after committing accepted input', async () => {
  let shouldThrow = false
  const { EditorTextError } = await import('../../../../src/gfs/editorTextCodec')
  const error = new EditorTextError('invalid_text')
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    onChange: () => {
      if (shouldThrow) throw error
    },
  })
  owner.start()
  await flush()
  const input = owner.attachInput(
    () => true,
    () => 0
  )!
  shouldThrow = true
  expect(() => input.accept(0, 'accepted')).toThrow(error)
  expect(owner.view()).toMatchObject({ text: 'accepted' })
})

it.each(['denial', 'display loss'] as const)(
  'fences the old input mount after %s and recovery',
  async loss => {
    let expose = true
    const read = vi
      .fn()
      .mockResolvedValueOnce(content('base', 1))
      .mockResolvedValueOnce(
        loss === 'denial' ? { kind: 'failure', reason: 'denied' } : content('base', 2)
      )
      .mockResolvedValueOnce(content('base', 3))
    const owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => expose,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    await flush()
    const oldInput = owner.attachInput(
      () => true,
      () => 0
    )!
    if (loss === 'display loss') expose = false
    owner.start()
    await flush()
    expect(owner.view()).toEqual({ kind: 'concealed' })
    expose = true
    owner.start()
    await flush()
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'base' })
    expect(oldInput.accept(0, 'late input')).toBe(false)
    const currentInput = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(currentInput.accept(0, 'current input')).toBe(true)
  }
)

it('accepts only a current revision and normalized text from the current input mount', async () => {
  let writable = true
  let eligibilityRevision = 0
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  const first = owner.attachInput(
    () => writable,
    () => eligibilityRevision
  )!
  expect(first.accept(0, 'changed')).toBe(true)
  expect(owner.view()).toMatchObject({ text: 'changed', revision: 1 })
  expect(first.accept(0, 'stale revision')).toBe(false)
  expect(first.accept(1, 'unnormalized\rtext')).toBe(false)
  writable = false
  eligibilityRevision += 1
  expect(first.accept(1, 'not writable')).toBe(false)
  writable = true
  eligibilityRevision += 1
  expect(first.accept(1, 'stale after permission cycle')).toBe(false)
  const second = owner.attachInput(
    () => true,
    () => eligibilityRevision
  )!
  expect(first.accept(1, 'old mount')).toBe(false)
  expect(second.accept(1, 'new mount')).toBe(true)
  second.dispose()
  expect(second.accept(2, 'disposed mount')).toBe(false)
  expect(owner.view()).toMatchObject({ text: 'new mount', revision: 2 })
})

it('rejects input when a display check reentrantly revokes write eligibility', async () => {
  let writable = true
  let eligibilityRevision = 0
  let checks = 0
  let race = false
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => {
      if (race && ++checks === 2) {
        writable = false
        eligibilityRevision += 1
      }
      return true
    },
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  const input = owner.attachInput(
    () => writable,
    () => eligibilityRevision
  )!
  race = true
  expect(input.accept(0, 'obsolete edit')).toBe(false)
  expect(owner.view()).toMatchObject({ text: 'base' })
})

it('rejects an input mount when eligibility changes during display checks, including an ABA return', async () => {
  let revision = 0
  let writable = true
  let checks = 0
  let race = false
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => {
      if (race && ++checks === 2) {
        writable = false
        revision += 1
        writable = true
        revision += 1
      }
      return true
    },
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  race = true
  expect(
    owner.attachInput(
      () => writable,
      () => revision
    )
  ).toBeNull()
  race = false
  const current = owner.attachInput(
    () => writable,
    () => revision
  )!
  expect(current.accept(0, 'current')).toBe(true)
})

it.each([NaN, -1, Number.POSITIVE_INFINITY, 1.5])(
  'fails closed for invalid eligibility revision %s',
  async invalid => {
    const owner = new EditorEntryReadOwner({
      read: async () => content('base', 1),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    await flush()
    expect(
      owner.attachInput(
        () => true,
        () => invalid
      )
    ).toBeNull()
    expect(owner.view()).toMatchObject({ text: 'base', revision: 0 })
  }
)

it('owns one conditional Save and retains later input after an attributable success', async () => {
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const send = vi.fn((_snapshot: { text: string; ifMatch: number }) => pending.promise)
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 0),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  const input = owner.attachInput(
    () => true,
    () => 0
  )!
  expect(input.accept(0, 'sent')).toBe(true)
  const options = {
    canSave: () => true,
    eligibilityRevision: () => 0,
    canAttribute: () => true,
    attributionRevision: () => 0,
    budgetMs: 300_000,
    send,
  }
  expect(owner.startSave(options)).toBe('started')
  expect(owner.startSave(options)).toBe('busy')
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[0]![0]).toMatchObject({ text: 'sent', ifMatch: 0 })
  expect(input.accept(1, 'later')).toBe(true)
  pending.resolve({ kind: 'saved', version: 1 })
  await flush()
  expect(owner.view()).toMatchObject({
    kind: 'visible',
    text: 'later',
    revision: 2,
    verifiedFloor: 1,
  })
  expect(owner.hasUnresolvedText()).toBe(true)
  expect(owner.startSave(options)).toBe('started')
  expect(send.mock.calls[1]![0]).toMatchObject({ text: 'later', ifMatch: 1 })
  owner.dispose()
})

it('keeps an unverified successful Save owned until one post-response verification settles', async () => {
  const verification = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(verification.promise)
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    expect(owner.start()).toBe('started')
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    const options = {
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: vi.fn(async () => ({ kind: 'success_unverified' as const })),
    }
    expect(owner.startSave(options)).toBe('started')
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.saveResult()).toBe('saving')
    expect(owner.startSave(options)).toBe('busy')
    verification.resolve(content('sent', 2))
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.hasUnresolvedText()).toBe(false)
    expect(owner.view()).toMatchObject({ text: 'sent', verifiedFloor: 2 })
  } finally {
    owner.dispose()
  }
})

it('does not use a pre-success read as verification and keeps one later observation', async () => {
  const prior = deferred<EditorReadResult>()
  const verification = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(prior.promise)
    .mockReturnValueOnce(verification.promise)
  const save = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: () => save.promise,
      })
    ).toBe('started')
    expect(owner.start()).toBe('started')
    save.resolve({ kind: 'success_unverified' })
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.saveResult()).toBe('saving')
    prior.resolve(content('sent', 2))
    await flush()
    expect(read).toHaveBeenCalledTimes(3)
    expect(owner.saveResult()).toBe('saving')
    verification.resolve(content('sent', 2))
    await flush()
    expect(owner.hasUnresolvedText()).toBe(false)
  } finally {
    owner.dispose()
  }
})

it('joins a qualifying read started reentrantly after a pre-success read settles', async () => {
  const prior = deferred<EditorReadResult>()
  const later = deferred<EditorReadResult>()
  const save = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(prior.promise)
    .mockReturnValueOnce(later.promise)
  let reenter = false
  let reentrantStart: ReturnType<EditorEntryReadOwner['start']> | null = null
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    onChange: () => {
      if (reenter) {
        reenter = false
        reentrantStart = owner.start()
      }
    },
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: () => save.promise,
      })
    ).toBe('started')
    expect(owner.start()).toBe('started')
    save.resolve({ kind: 'success_unverified' })
    await flush()
    reenter = true
    prior.resolve(content('base', 1))
    await flush()
    expect(reentrantStart).toBe('started')
    expect(read).toHaveBeenCalledTimes(3)
    expect(owner.saveResult()).toBe('saving')
    later.resolve(content('sent', 2))
    await flush()
    expect(read).toHaveBeenCalledTimes(3)
    expect(owner.hasUnresolvedText()).toBe(false)
  } finally {
    owner.dispose()
  }
})

it('joins an independently started read admitted during success eligibility checking', async () => {
  const postSuccess = deferred<EditorReadResult>()
  const save = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(postSuccess.promise)
  let reenter = false
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => {
      if (reenter) {
        reenter = false
        expect(owner.start()).toBe('started')
      }
      return true
    },
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: () => save.promise,
      })
    ).toBe('started')
    reenter = true
    save.resolve({ kind: 'success_unverified' })
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.saveResult()).toBe('saving')
    postSuccess.resolve(content('sent', 2))
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.hasUnresolvedText()).toBe(false)
  } finally {
    owner.dispose()
  }
})

it.each(['not_found', 'deleted', 'denied'] as const)(
  'ends verification promptly on %s',
  async reason => {
    const verification = deferred<EditorReadResult>()
    const read = vi
      .fn()
      .mockResolvedValueOnce(content('base', 1))
      .mockReturnValueOnce(verification.promise)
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
      await flush()
      expect(
        owner
          .attachInput(
            () => true,
            () => 0
          )!
          .accept(0, 'sent')
      ).toBe(true)
      expect(
        owner.startSave({
          canSave: () => true,
          eligibilityRevision: () => 0,
          canAttribute: () => true,
          attributionRevision: () => 0,
          budgetMs: 300_000,
          send: async () => ({ kind: 'success_unverified' }),
        })
      ).toBe('started')
      await flush()
      expect(read).toHaveBeenCalledTimes(2)
      expect(owner.saveResult()).toBe('saving')
      verification.resolve({ kind: 'failure', reason })
      await flush()
      expect(owner.view()).toEqual({ kind: 'concealed' })
      expect((owner as unknown as { activeSave: unknown }).activeSave).toBeNull()
      expect(owner.hasUnresolvedText()).toBe(true)
      expect(read).toHaveBeenCalledTimes(2)
    } finally {
      owner.dispose()
    }
  }
)

it('ends unstarted dependent verification on detach without canceling the owned read', async () => {
  const prior = deferred<EditorReadResult>()
  const save = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const read = vi.fn().mockResolvedValueOnce(content('base', 1)).mockReturnValueOnce(prior.promise)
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: () => save.promise,
      })
    ).toBe('started')
    expect(owner.start()).toBe('started')
    save.resolve({ kind: 'success_unverified' })
    await flush()
    expect(owner.saveResult()).toBe('saving')
    owner.detach()
    expect(owner.saveResult()).toEqual({ kind: 'success_unverified' })
    prior.resolve(content('remote', 2))
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.view()).toMatchObject({ text: 'sent', verifiedFloor: 2 })
  } finally {
    owner.dispose()
  }
})

it('does not reconcile verification if attribution checking revokes read authority', async () => {
  const verification = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(verification.promise)
  let readable = true
  let revoke = false
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => readable,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => {
          if (revoke) readable = false
          return true
        },
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: async () => ({ kind: 'success_unverified' }),
      })
    ).toBe('started')
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    revoke = true
    verification.resolve(content('sent', 2))
    await flush()
    expect(owner.hasUnresolvedText()).toBe(true)
    expect(owner.saveResult()).toEqual({ kind: 'success_unverified' })
  } finally {
    owner.dispose()
  }
})

it('does not reconcile if the final attribution check revokes current read authority', async () => {
  const verification = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(verification.promise)
  let readable = true
  let armed = false
  let checks = 0
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => readable,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => {
          if (armed && ++checks === 2) readable = false
          return true
        },
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: async () => ({ kind: 'success_unverified' }),
      })
    ).toBe('started')
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    armed = true
    verification.resolve(content('sent', 2))
    await flush()
    expect(checks).toBeGreaterThanOrEqual(2)
    expect(owner.hasUnresolvedText()).toBe(true)
    expect(owner.saveResult()).toEqual({ kind: 'success_unverified' })
  } finally {
    owner.dispose()
  }
})

it('does not reconcile when display-fence release replaces the Save attribution owner', async () => {
  const verification = deferred<EditorReadResult>()
  let reads = 0
  let attributionRevision = 0
  let replaceAttributionOnRelease = false
  const owner = new EditorEntryReadOwner({
    read: () => (++reads === 1 ? Promise.resolve(content('base', 1)) : verification.promise),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    captureDisplayFence: () => ({
      current: () => true,
      release: () => {
        if (replaceAttributionOnRelease) {
          replaceAttributionOnRelease = false
          attributionRevision += 1
        }
      },
    }),
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => attributionRevision,
        budgetMs: 300_000,
        send: async () => ({ kind: 'success_unverified' }),
      })
    ).toBe('started')
    await flush()
    expect(reads).toBe(2)
    replaceAttributionOnRelease = true
    verification.resolve(content('sent', 2))
    await flush()
    expect(attributionRevision).toBe(1)
    expect(owner.hasUnresolvedText()).toBe(true)
    expect(owner.saveResult()).toBeNull()
  } finally {
    owner.dispose()
  }
})

it('does not publish a stale Save outcome when failed display-fence release replaces attribution', async () => {
  const verification = deferred<EditorReadResult>()
  let reads = 0
  let releaseCalls = 0
  let attributionRevision = 0
  let replaceAttributionOnRelease = false
  let releasesAtVerification = 0
  const owner = new EditorEntryReadOwner({
    read: () => {
      reads += 1
      if (reads === 1) return Promise.resolve(content('base', 1))
      if (reads === 2) return verification.promise
      return Promise.resolve(content('sent', 2))
    },
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    captureDisplayFence: () => ({
      current: () => true,
      release: () => {
        releaseCalls += 1
        if (replaceAttributionOnRelease && releaseCalls === releasesAtVerification + 2) {
          replaceAttributionOnRelease = false
          attributionRevision += 1
          return false
        }
        return true
      },
    }),
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => attributionRevision,
        budgetMs: 300_000,
        send: async () => ({ kind: 'success_unverified' }),
      })
    ).toBe('started')
    await flush()
    expect(reads).toBe(2)
    releasesAtVerification = releaseCalls
    replaceAttributionOnRelease = true
    verification.resolve(content('sent', 2))
    await flush()
    expect(attributionRevision).toBe(1)
    expect(owner.hasUnresolvedText()).toBe(true)
    expect(owner.saveResult()).toBeNull()
    expect(owner.start()).toBe('started')
    await flush()
    expect(reads).toBe(3)
    expect(owner.saveResult()).toBeNull()
  } finally {
    owner.dispose()
  }
})

it('rechecks read authority after the final attribution callback releases its display fence', async () => {
  const verification = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(verification.promise)
  let readable = true
  let releaseCalls = 0
  let observeVerificationFence = false
  let releasesAtVerification = 0
  let finalFenceReleased = false
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => readable,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    captureDisplayFence: () => ({
      current: () => true,
      release: () => {
        releaseCalls += 1
        if (observeVerificationFence && releaseCalls === releasesAtVerification + 2)
          finalFenceReleased = true
        return true
      },
    }),
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => {
          if (finalFenceReleased) readable = false
          return true
        },
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: async () => ({ kind: 'success_unverified' }),
      })
    ).toBe('started')
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    releasesAtVerification = releaseCalls
    observeVerificationFence = true
    verification.resolve(content('sent', 2))
    await flush()
    expect(finalFenceReleased).toBe(true)
    expect(owner.hasUnresolvedText()).toBe(true)
    expect(owner.presentation()).toEqual({ kind: 'concealed' })
  } finally {
    owner.dispose()
  }
})

it('retains independent recovery when an explicit read joins verification-only work', async () => {
  vi.useFakeTimers()
  const verification = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(verification.promise)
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 100,
        send: async () => ({ kind: 'success_unverified' }),
      })
    ).toBe('started')
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.start()).toBe('joined')
    await vi.advanceTimersByTimeAsync(100)
    expect(owner.saveResult()).toEqual({ kind: 'success_unverified' })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(read).toHaveBeenCalledTimes(3)
    await flush()
    expect(owner.view()).toMatchObject({ text: 'sent', verifiedFloor: 2 })
  } finally {
    owner.dispose()
    vi.useRealTimers()
  }
})

it('does not revive a detached join’s retry after reattachment', async () => {
  vi.useFakeTimers()
  const verification = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(verification.promise)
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: async () => ({ kind: 'success_unverified' }),
      })
    ).toBe('started')
    await flush()
    expect(owner.start()).toBe('joined')
    owner.detach()
    owner.attach()
    verification.resolve({ kind: 'failure', reason: 'retryable' })
    await flush()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.start()).toBe('started')
    await flush()
    expect(read).toHaveBeenCalledTimes(3)
  } finally {
    owner.dispose()
    vi.useRealTimers()
  }
})

it.each([
  ['same version', 'sent', 1],
  ['newer different bytes', 'remote', 2],
] as const)('keeps acknowledged success unverified for %s', async (_label, text, version) => {
  const verification = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(verification.promise)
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: async () => ({ kind: 'success_unverified' }),
      })
    ).toBe('started')
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    verification.resolve(content(text, version))
    await flush()
    expect(owner.saveResult()).toEqual({ kind: 'success_unverified' })
    expect(owner.hasUnresolvedText()).toBe(true)
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    owner.dispose()
  }
})

it('does not schedule a retry solely for an inconclusive verification read', async () => {
  vi.useFakeTimers()
  const verification = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(verification.promise)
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: async () => ({ kind: 'success_unverified' }),
      })
    ).toBe('started')
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    verification.resolve({ kind: 'failure', reason: 'retryable' })
    await flush()
    expect(owner.saveResult()).toEqual({ kind: 'success_unverified' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.start()).toBe('started')
    expect(read).toHaveBeenCalledTimes(3)
  } finally {
    owner.dispose()
    vi.useRealTimers()
  }
})

it('keeps a watch delivery received during verification for one later read', async () => {
  const verification = deferred<EditorReadResult>()
  const followUp = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(verification.promise)
    .mockReturnValueOnce(followUp.promise)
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: async () => ({ kind: 'success_unverified' }),
      })
    ).toBe('started')
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.deliver(1)).toBe(true)
    expect(owner.deliver(1)).toBe(false)
    verification.resolve(content('sent', 2))
    await flush()
    expect(read).toHaveBeenCalledTimes(3)
    followUp.resolve(content('remote', 3))
    await flush()
    expect(read).toHaveBeenCalledTimes(3)
    expect(owner.view()).toMatchObject({ text: 'sent', verifiedFloor: 3 })
  } finally {
    owner.dispose()
  }
})

it('does not initiate verification for an unknown Save outcome', async () => {
  const read = vi.fn().mockResolvedValue(content('base', 1))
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: async () => ({ kind: 'unknown' }),
      })
    ).toBe('started')
    await flush()
    expect(owner.saveResult()).toEqual({ kind: 'unknown' })
    expect(read).toHaveBeenCalledTimes(1)
    expect(owner.hasUnresolvedText()).toBe(true)
  } finally {
    owner.dispose()
  }
})

it('retains acknowledged success when its original verification budget expires', async () => {
  vi.useFakeTimers()
  const verification = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(verification.promise)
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 100,
        send: async () => ({ kind: 'success_unverified' }),
      })
    ).toBe('started')
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    expect(owner.saveResult()).toBe('saving')
    await vi.advanceTimersByTimeAsync(100)
    expect(owner.saveResult()).toEqual({ kind: 'success_unverified' })
    expect(owner.hasUnresolvedText()).toBe(true)
    verification.resolve(content('sent', 2))
    await flush()
    expect(owner.saveResult()).toEqual({ kind: 'success_unverified' })
    expect(owner.hasUnresolvedText()).toBe(true)
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    owner.dispose()
    vi.useRealTimers()
  }
})

it('does not cancel an independent watch follow-up when verification expires', async () => {
  vi.useFakeTimers()
  const prior = deferred<EditorReadResult>()
  const watch = deferred<EditorReadResult>()
  const save = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(prior.promise)
    .mockReturnValueOnce(watch.promise)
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 100,
        send: () => save.promise,
      })
    ).toBe('started')
    expect(owner.start()).toBe('started')
    expect(owner.deliver(1)).toBe(true)
    save.resolve({ kind: 'success_unverified' })
    await flush()
    expect(owner.saveResult()).toBe('saving')
    await vi.advanceTimersByTimeAsync(100)
    expect(owner.saveResult()).toEqual({ kind: 'success_unverified' })
    prior.resolve(content('base', 1))
    await flush()
    expect(read).toHaveBeenCalledTimes(3)
    watch.resolve(content('remote', 2))
    await flush()
    expect(owner.view()).toMatchObject({ text: 'sent', verifiedFloor: 2 })
  } finally {
    owner.dispose()
    vi.useRealTimers()
  }
})

it('ends acknowledged verification without starting a read when current read authority is absent', async () => {
  const save = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const read = vi.fn().mockResolvedValue(content('base', 1))
  let readable = true
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => readable,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: () => save.promise,
      })
    ).toBe('started')
    readable = false
    save.resolve({ kind: 'success_unverified' })
    await flush()
    expect(read).toHaveBeenCalledTimes(1)
    expect(owner.saveResult()).toEqual({ kind: 'success_unverified' })
    expect(owner.hasUnresolvedText()).toBe(true)
  } finally {
    owner.dispose()
  }
})

it('retains an acknowledged outcome when checking verification eligibility throws', async () => {
  const save = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const error = new Error('fixture read eligibility')
  const report = vi.fn()
  vi.stubGlobal('reportError', report)
  let broken = false
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => {
      if (broken) throw error
      return true
    },
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: () => save.promise,
      })
    ).toBe('started')
    broken = true
    save.resolve({ kind: 'success_unverified' })
    await flush()
    expect(report).toHaveBeenCalledWith(error)
    expect(owner.saveResult()).toEqual({ kind: 'success_unverified' })
    expect(owner.hasUnresolvedText()).toBe(true)
  } finally {
    owner.dispose()
    vi.unstubAllGlobals()
  }
})

it('does not publish acknowledged status if verification eligibility changes attribution', async () => {
  const save = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  let attribution = 0
  let invalidate = false
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => {
      if (invalidate) {
        attribution += 1
        return false
      }
      return true
    },
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'sent')
  ).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => attribution,
      budgetMs: 300_000,
      send: () => save.promise,
    })
  ).toBe('started')
  invalidate = true
  save.resolve({ kind: 'success_unverified' })
  await flush()
  expect(owner.saveResult()).toBeNull()
  owner.dispose()
})

it('does not flag a known successful response as an uncertain future write after attribution changes', async () => {
  const save = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  let attribution = 0
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => attribution,
        budgetMs: 300_000,
        send: () => save.promise,
      })
    ).toBe('started')
    attribution += 1
    save.resolve({ kind: 'success_unverified' })
    await flush()
    expect(owner.saveResult()).toBeNull()
    expect(owner.mayStillChange()).toBe(false)
    expect(owner.hasUnresolvedText()).toBe(true)
  } finally {
    owner.dispose()
  }
})

it('ends acknowledged verification if eligibility exhausts the original budget', async () => {
  const save = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  let now = 0
  let advance = false
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  const read = vi.fn().mockResolvedValue(content('base', 1))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => {
      if (advance) now = 101
      return true
    },
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'sent')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 100,
        send: () => save.promise,
      })
    ).toBe('started')
    advance = true
    save.resolve({ kind: 'success_unverified' })
    await flush()
    expect(owner.saveResult()).toEqual({ kind: 'success_unverified' })
    expect(read).toHaveBeenCalledTimes(1)
    expect(owner.mayStillChange()).toBe(false)
  } finally {
    owner.dispose()
    clock.mockRestore()
  }
})

it('does not strand a Save reservation when an admission predicate throws', async () => {
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  const options = {
    canSave: () => {
      throw new Error('fixture eligibility')
    },
    eligibilityRevision: () => 0,
    canAttribute: () => true,
    attributionRevision: () => 0,
    budgetMs: 300_000,
    send: () => pending.promise,
  }
  expect(() => owner.startSave(options)).toThrow('fixture eligibility')
  expect(owner.saveResult()).not.toBe('saving')
  expect(owner.startSave({ ...options, canSave: () => true })).toBe('started')
  owner.dispose()
})

it('does not blindly reuse a rejected conditional basis after a conflict', async () => {
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  const send = vi.fn(async () => ({ kind: 'conflict' as const }))
  const options = {
    canSave: () => true,
    eligibilityRevision: () => 0,
    canAttribute: () => true,
    attributionRevision: () => 0,
    budgetMs: 300_000,
    send,
  }
  expect(owner.startSave(options)).toBe('started')
  await flush()
  expect(owner.saveResult()).toEqual({ kind: 'conflict' })
  expect(owner.startSave(options)).toBe('unavailable')
  expect(send).toHaveBeenCalledTimes(1)
  owner.dispose()
})

it('does not attribute a saved basis that contradicts a coherent observation', async () => {
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 0))
    .mockResolvedValueOnce(content('other', 1))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'mine')
  ).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: () => pending.promise,
    })
  ).toBe('started')
  owner.start()
  await flush()
  pending.resolve({ kind: 'saved', version: 1 })
  await flush()
  expect(owner.saveResult()).toEqual({ kind: 'unknown' })
  expect(owner.view()).toMatchObject({ text: 'mine' })
  owner.dispose()
})

it('does not attribute Save success after its deadline expires inside the authority check', async () => {
  let now = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 0),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  let attributionChecks = 0
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => {
        if (++attributionChecks > 1) now = 300_001
        return true
      },
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: () => pending.promise,
    })
  ).toBe('started')
  pending.resolve({ kind: 'saved', version: 1 })
  await flush()
  expect(owner.saveResult()).toEqual({ kind: 'unknown' })
  expect(owner.hasUnresolvedText()).toBe(true)
  owner.dispose()
  clock.mockRestore()
})

it('releases the Save reservation and reports an attribution predicate failure', async () => {
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const error = new Error('fixture attribution check')
  const report = vi.fn()
  vi.stubGlobal('reportError', report)
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 0),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  let attributionChecks = 0
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => {
        if (++attributionChecks > 1) throw error
        return true
      },
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: () => pending.promise,
    })
  ).toBe('started')
  pending.resolve({ kind: 'saved', version: 1 })
  await flush()
  expect(owner.saveResult()).not.toBe('saving')
  expect(owner.hasUnresolvedText()).toBe(true)
  expect(report).toHaveBeenCalledWith(error)
  owner.dispose()
  vi.unstubAllGlobals()
})

it('does not publish Save attribution across an exact-owner revision change', async () => {
  let ownerRevision = 0
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 0),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  let attributionChecks = 0
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => {
        if (++attributionChecks > 1) ownerRevision += 1
        return true
      },
      attributionRevision: () => ownerRevision,
      budgetMs: 300_000,
      send: () => pending.promise,
    })
  ).toBe('started')
  pending.resolve({ kind: 'saved', version: 1 })
  await flush()
  expect(owner.saveResult()).toBeNull()
  expect(owner.hasUnresolvedText()).toBe(true)
  owner.dispose()
})

it('keeps a successful Save outcome private while its entry is concealed', async () => {
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 0))
    .mockResolvedValueOnce(content('dirty', 1))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: () => pending.promise,
    })
  ).toBe('started')
  owner.conceal()
  pending.resolve({ kind: 'saved', version: 1 })
  await flush()
  expect(owner.view()).toEqual({ kind: 'concealed' })
  expect(owner.saveResult()).toBeNull()
  owner.start()
  await flush()
  expect(owner.view()).toMatchObject({
    kind: 'visible',
    text: 'dirty',
    verifiedFloor: 1,
  })
  expect(owner.saveResult()).toEqual({ kind: 'saved', version: 1 })
  expect(owner.hasUnresolvedText()).toBe(false)
  owner.dispose()
})

it.each(['content_too_large', 'invalid_utf8', 'unsupported_newlines', 'unsupported_type'] as const)(
  'keeps dirty text readable and reports the typed %s source restriction',
  async reason => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(content('base', 1))
      .mockResolvedValueOnce({ kind: 'failure', reason })
      .mockResolvedValueOnce(content('base', 2))
    const owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    await flush()
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'dirty')).toBe(true)
    owner.start()
    await flush()
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'dirty' })
    expect(owner.sourceRestrictionState()).toBe(reason)
    expect(input.accept(1, 'obsolete')).toBe(false)
    expect(
      owner.attachInput(
        () => true,
        () => 0
      )
    ).toBeNull()
    const send = vi.fn(async () => ({ kind: 'saved' as const, version: 2 }))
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
    owner.start()
    await flush()
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'dirty' })
    expect(
      owner.attachInput(
        () => true,
        () => 0
      )
    ).not.toBeNull()
    owner.dispose()
  }
)

it('allows only an authorized visible Discard after a current source restriction', async () => {
  const owner = new EditorEntryReadOwner({
    read: vi
      .fn()
      .mockResolvedValueOnce(content('base', 1))
      .mockResolvedValueOnce({ kind: 'failure', reason: 'invalid_utf8' }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'retained dirty work')
  ).toBe(true)
  owner.start()
  await flush()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'retained dirty work' })
  expect(owner.sourceRestrictionState()).toBe('invalid_utf8')
  owner.detach()
  expect(owner.discardVisibleDraft()).toBe(false)
  expect(owner.hasUnresolvedText()).toBe(true)
  owner.attach()
  expect(owner.discardVisibleDraft()).toBe(true)
  expect(owner.hasUnresolvedText()).toBe(false)
  owner.dispose()
})

it('does not publish an old Save result after the exact attribution owner is replaced', async () => {
  let attribution = 0
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 0),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => attribution,
      budgetMs: 300_000,
      send: () => pending.promise,
    })
  ).toBe('started')
  attribution += 1
  pending.resolve({ kind: 'saved', version: 1 })
  await flush()
  expect(owner.saveResult()).toBeNull()
  expect(owner.hasUnresolvedText()).toBe(true)
  owner.dispose()
})

it('does not publish timeout status into a replaced attribution owner', async () => {
  vi.useFakeTimers()
  try {
    let attribution = 0
    const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
    const owner = new EditorEntryReadOwner({
      read: async () => content('base', 0),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'dirty')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => attribution,
        budgetMs: 300_000,
        send: () => pending.promise,
      })
    ).toBe('started')
    attribution += 1
    vi.advanceTimersByTime(300_000)
    expect(owner.saveResult()).toBeNull()
    expect(owner.hasUnresolvedText()).toBe(true)
    owner.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it('does not dispatch Save if source restriction settles reentrantly during admission', async () => {
  let calls = 0
  const owner = new EditorEntryReadOwner({
    read: () => {
      calls += 1
      if (calls === 1) return Promise.resolve(content('base', 1))
      return {
        then: (resolve: (value: EditorReadResult) => void) =>
          resolve({ kind: 'failure', reason: 'invalid_utf8' }),
      } as unknown as Promise<EditorReadResult>
    },
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  const send = vi.fn(async () => ({ kind: 'saved' as const, version: 2 }))
  expect(
    owner.startSave({
      canSave: () => {
        owner.start()
        return true
      },
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send,
    })
  ).toBe('unavailable')
  expect(send).not.toHaveBeenCalled()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'dirty' })
  owner.dispose()
})

it('does not dispatch when the attribution predicate reentrantly conceals the entry', async () => {
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  const send = vi.fn(async () => ({ kind: 'saved' as const, version: 2 }))
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => {
        owner.conceal()
        return true
      },
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send,
    })
  ).toBe('unavailable')
  expect(send).not.toHaveBeenCalled()
  expect(owner.view()).toEqual({ kind: 'concealed' })
  owner.dispose()
})

it('uses the configured Save budget from admission and never extends it', async () => {
  vi.useFakeTimers()
  try {
    const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
    const owner = new EditorEntryReadOwner({
      read: async () => content('base', 0),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'dirty')
    ).toBe(true)
    const send = vi.fn(
      (
        _snapshot: { text: string; ifMatch: number },
        _budget: { remainingMs: number; wallCutoffMs: number }
      ) => pending.promise
    )
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 25,
        send,
      })
    ).toBe('started')
    expect(send.mock.calls[0]![1].remainingMs).toBeLessThanOrEqual(25)
    vi.advanceTimersByTime(25)
    expect(owner.saveResult()).toEqual({ kind: 'unknown' })
    pending.resolve({ kind: 'saved', version: 1 })
    await flush()
    expect(owner.saveResult()).toEqual({ kind: 'unknown' })
    expect(owner.hasUnresolvedText()).toBe(true)
    owner.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it('keeps an unknown-write warning until a strictly newer authorized coherent observation', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 0))
    .mockResolvedValueOnce(content('base', 0))
    .mockResolvedValueOnce(content('remote', 1))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  const send = vi.fn(async () => ({ kind: 'unknown' as const }))
  const options = {
    canSave: () => true,
    eligibilityRevision: () => 0,
    canAttribute: () => true,
    attributionRevision: () => 0,
    budgetMs: 300_000,
    send,
  }
  expect(owner.startSave(options)).toBe('started')
  await flush()
  expect(owner.mayStillChange()).toBe(true)
  owner.start()
  await flush()
  expect(owner.mayStillChange()).toBe(true)
  owner.start()
  await flush()
  expect(owner.mayStillChange()).toBe(false)
  expect(owner.saveResult()).toEqual({ kind: 'unknown' })
  expect(owner.view()).toMatchObject({ text: 'dirty', verifiedFloor: 1 })
  owner.dispose()
})

it('reconciles a current matching observation after the latest unknown Save settlement', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('dirty', 2))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  const send = vi.fn(async () => ({ kind: 'unknown' as const }))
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
  await flush()
  expect(send).toHaveBeenCalledOnce()

  owner.start()
  await flush()

  expect(owner.view()).toMatchObject({ text: 'dirty', verifiedFloor: 2 })
  expect(owner.conflictObservation()).toBeNull()
  expect(owner.saveResult()).toEqual({ kind: 'unknown' })
  expect(owner.hasConflictChoice()).toBe(false)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: vi.fn(),
    })
  ).toBe('unavailable')
  owner.dispose()
})

it('reconciles an already-held current match when the active Save settles unknown', async () => {
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('draft', 2))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'draft')
  ).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: () => pending.promise,
    })
  ).toBe('started')
  await flush()
  owner.start()
  await flush()
  expect(owner.view()).toMatchObject({ text: 'draft', verifiedFloor: 2 })
  expect(owner.saveResult()).toBe('saving')
  pending.resolve({ kind: 'unknown' })
  await flush()
  expect(owner.saveResult()).toEqual({ kind: 'unknown' })
  expect(owner.conflictObservation()).toBeNull()
  expect(owner.view()).toMatchObject({ text: 'draft', verifiedFloor: 2 })
  expect(owner.hasUnresolvedText()).toBe(false)
  owner.dispose()
})

it('does not reconcile a foreign observation after an unknown Save from version alone', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('foreign', 2))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: async () => ({ kind: 'unknown' }),
    })
  ).toBe('started')
  await flush()
  owner.start()
  await flush()

  expect(owner.view()).toMatchObject({ text: 'dirty', verifiedFloor: 2 })
  expect(owner.conflictObservation()).toEqual({ text: 'foreign', version: 2 })
  expect(owner.saveResult()).toEqual({ kind: 'unknown' })
  expect(owner.hasConflictChoice()).toBe(false)
  owner.dispose()
})

it('does not reconcile an unknown sent snapshot after the draft changes before settlement', async () => {
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('sent', 2))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  const input = owner.attachInput(
    () => true,
    () => 0
  )!
  expect(input.accept(0, 'sent')).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: () => pending.promise,
    })
  ).toBe('started')
  expect(input.accept(1, 'later draft')).toBe(true)
  pending.resolve({ kind: 'unknown' })
  await flush()

  owner.start()
  await flush()

  expect(owner.view()).toMatchObject({ text: 'later draft', revision: 2, verifiedFloor: 2 })
  expect(owner.conflictObservation()).toEqual({ text: 'sent', version: 2 })
  expect(owner.saveResult()).toEqual({ kind: 'unknown' })
  expect(owner.hasConflictChoice()).toBe(false)
  owner.dispose()
})

it('retires the previous unknown Save match when a newer attempt is launched', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('dirty', 2))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  const options = (send: () => Promise<{ kind: 'unknown' | 'no_launch' }>) => ({
    canSave: () => true,
    eligibilityRevision: () => 0,
    canAttribute: () => true,
    attributionRevision: () => 0,
    budgetMs: 300_000,
    send,
  })
  expect(owner.startSave(options(async () => ({ kind: 'unknown' })))).toBe('started')
  await flush()
  expect(owner.saveResult()).toEqual({ kind: 'unknown' })
  expect(owner.startSave(options(async () => ({ kind: 'no_launch' })))).toBe('started')
  await flush()
  expect(owner.saveResult()).toEqual({ kind: 'no_launch' })

  owner.start()
  await flush()

  expect(owner.view()).toMatchObject({ text: 'dirty', verifiedFloor: 2 })
  expect(owner.conflictObservation()).toEqual({ text: 'dirty', version: 2 })
  expect(owner.saveResult()).toEqual({ kind: 'no_launch' })
  expect(owner.hasConflictChoice()).toBe(false)
  owner.dispose()
})

it('retires only the future-change warning when newer proof precedes an unknown outcome', async () => {
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 0))
    .mockResolvedValueOnce(content('remote', 2))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: () => pending.promise,
    })
  ).toBe('started')
  owner.start()
  await flush()
  pending.resolve({ kind: 'unknown' })
  await flush()
  expect(owner.saveResult()).toEqual({ kind: 'unknown' })
  expect(owner.mayStillChange()).toBe(false)
  expect(owner.view()).toMatchObject({ text: 'dirty', verifiedFloor: 2 })
  owner.dispose()
})

it('drops an uncertain-write warning when the entry is actually retired', async () => {
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 0),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: async () => ({ kind: 'unknown' }),
    })
  ).toBe('started')
  await flush()
  expect(owner.mayStillChange()).toBe(true)
  owner.dispose()
  expect(owner.mayStillChange()).toBe(false)
})

it('snapshots the configured Save budget once before starting the attempt', async () => {
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 0),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  let reads = 0
  const send = vi.fn(
    (_snapshot: { text: string }, _budget: { remainingMs: number }) => pending.promise
  )
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      get budgetMs() {
        reads += 1
        return reads === 1 ? 25 : 300_000
      },
      send,
    })
  ).toBe('started')
  expect(reads).toBe(1)
  expect(send.mock.calls[0]![1].remainingMs).toBeLessThanOrEqual(25)
  owner.dispose()
})

it('never projects protected text when display checking invalidates the current binding', async () => {
  let current = true
  let revoke = false
  const owner = new EditorEntryReadOwner({
    read: async () => content('private', 1),
    isCurrent: () => current,
    canRead: () => true,
    canExpose: () => {
      if (revoke) current = false
      return true
    },
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'private' })
  revoke = true
  expect(owner.view()).toEqual({ kind: 'concealed' })
  expect(current).toBe(false)
  owner.dispose()
})

it('retains prospective risk when a claimed Save success has invalid version metadata', async () => {
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 0),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: async () => ({ kind: 'saved', version: 2 }),
    })
  ).toBe('started')
  await flush()
  expect(owner.saveResult()).toEqual({ kind: 'unknown' })
  expect(owner.mayStillChange()).toBe(true)
  expect(owner.view()).toMatchObject({ text: 'dirty', verifiedFloor: 0 })
  owner.dispose()
})

it('reserves the entry before reading a reentrant Save budget', async () => {
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 0),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  const send = vi.fn(() => pending.promise)
  const options = {
    canSave: () => true,
    eligibilityRevision: () => 0,
    canAttribute: () => true,
    attributionRevision: () => 0,
    budgetMs: 300_000,
    send,
  }
  let nested: string | null = null
  const result = owner.startSave({
    ...options,
    get budgetMs() {
      nested = owner.startSave(options)
      return 300_000
    },
  })
  expect(result).toBe('started')
  expect(nested).toBe('busy')
  expect(send).toHaveBeenCalledTimes(1)
  owner.dispose()
})

it('does not dispatch when budget evaluation consumes the original admission deadline', async () => {
  let now = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 0),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  const send = vi.fn(async () => ({ kind: 'saved' as const, version: 1 }))
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      get budgetMs() {
        now = 30
        return 25
      },
      send,
    })
  ).toBe('unavailable')
  expect(send).not.toHaveBeenCalled()
  expect(owner.hasUnresolvedText()).toBe(true)
  owner.dispose()
  clock.mockRestore()
})

it('keeps a long configured budget active until its actual deadline', async () => {
  vi.useFakeTimers()
  try {
    const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
    const owner = new EditorEntryReadOwner({
      read: async () => content('base', 0),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'dirty')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 2_147_483_648,
        send: () => pending.promise,
      })
    ).toBe('started')
    vi.advanceTimersByTime(2_147_483_647)
    expect(owner.saveResult()).toBe('saving')
    vi.advanceTimersByTime(1)
    expect(owner.saveResult()).toEqual({ kind: 'unknown' })
    owner.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it('retains private possible-write risk through temporary service inapplicability at timeout', async () => {
  vi.useFakeTimers()
  try {
    let applicable = true
    const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
    const owner = new EditorEntryReadOwner({
      read: async () => content('base', 0),
      isCurrent: () => applicable,
      canRead: () => true,
      canExpose: () => applicable,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'dirty')
    ).toBe(true)
    expect(
      owner.startSave({
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => applicable,
        attributionRevision: () => 0,
        budgetMs: 25,
        send: () => pending.promise,
      })
    ).toBe('started')
    applicable = false
    owner.conceal()
    vi.advanceTimersByTime(25)
    expect(owner.saveResult()).toBeNull()
    expect(owner.mayStillChange()).toBe(true)
    applicable = true
    owner.start()
    await flush()
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'dirty' })
    expect(owner.mayStillChange()).toBe(true)
    owner.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it('keeps source restricted when recovery changes the editor adapter', async () => {
  const named = (name: string, version: number): EditorReadResult => ({
    kind: 'content',
    text: 'base',
    version,
    bytes: new TextEncoder().encode('base'),
    codec: { bom: false, newline: 'lf' },
    resource: { resourceId: 'resource', drive: 'main', name } as never,
  })
  const read = vi
    .fn()
    .mockResolvedValueOnce(named('note.md', 1))
    .mockResolvedValueOnce({ kind: 'failure', reason: 'unsupported_type' })
    .mockResolvedValueOnce(named('note.txt', 2))
    .mockResolvedValueOnce(named('note.markdown', 3))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  owner.start()
  await flush()
  owner.start()
  await flush()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'dirty' })
  expect(
    owner.attachInput(
      () => true,
      () => 0
    )
  ).toBeNull()
  owner.start()
  await flush()
  expect(
    owner.attachInput(
      () => true,
      () => 0
    )
  ).not.toBeNull()
  owner.dispose()
})

it('releases sent payload ownership after each unresolved timed-out attempt', async () => {
  vi.useFakeTimers()
  try {
    const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
    const owner = new EditorEntryReadOwner({
      read: async () => content('base', 0),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'private dirty work')
    ).toBe(true)
    const options = {
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 25,
      send: () => pending.promise,
    }
    const oldAttempts = []
    for (let i = 0; i < 2; i++) {
      expect(owner.startSave(options)).toBe('started')
      const attempt = (
        owner as unknown as {
          activeSave: { snapshot: unknown; delivery: { finish: unknown } }
        }
      ).activeSave
      expect(attempt.snapshot).not.toBeNull()
      oldAttempts.push(attempt)
      vi.advanceTimersByTime(25)
      expect(owner.saveResult()).toEqual({ kind: 'unknown' })
    }
    for (const attempt of oldAttempts) {
      expect(attempt.snapshot).toBeNull()
      expect(attempt.delivery.finish).toBeNull()
    }
    expect(owner.mayStillChange()).toBe(true)
    owner.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it('treats a post-dispatch stale Main result as uncertain for a still-owned entry', async () => {
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 0),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: async () => ({ kind: 'stale' }),
    })
  ).toBe('started')
  await flush()
  expect(owner.saveResult()).toEqual({ kind: 'unknown' })
  expect(owner.mayStillChange()).toBe(true)
  owner.dispose()
})

it('releases a dispatched Save even when its attribution revision getter keeps throwing', async () => {
  const pending = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const error = new Error('fixture attribution revision')
  const report = vi.fn()
  vi.stubGlobal('reportError', report)
  let broken = false
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 0),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'dirty')
  ).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => {
        if (broken) throw error
        return 0
      },
      budgetMs: 300_000,
      send: () => pending.promise,
    })
  ).toBe('started')
  broken = true
  pending.resolve({ kind: 'saved', version: 1 })
  await flush()
  expect(owner.saveResult()).not.toBe('saving')
  expect(owner.mayStillChange()).toBe(true)
  expect(report).toHaveBeenCalledWith(error)
  owner.dispose()
  vi.unstubAllGlobals()
})

it('keeps a byte-equal own-Save observation compatible when saved text has no newline', async () => {
  const { decodeEditorText } = await import('../../../../src/gfs/editorTextCodec')
  const fromBytes = (text: string, version: number): EditorReadResult => {
    const bytes = new TextEncoder().encode(text)
    return {
      kind: 'content',
      ...decodeEditorText(bytes),
      version,
      bytes,
      resource: { resourceId: 'resource', drive: 'main', name: 'note.md' } as never,
    }
  }
  const read = vi
    .fn()
    .mockResolvedValueOnce(fromBytes('first\r\nsecond', 1))
    .mockResolvedValueOnce(fromBytes('one line', 2))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'one line')
  ).toBe(true)
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 300_000,
      send: async snapshot => ({ kind: 'saved', version: snapshot.ifMatch + 1 }),
    })
  ).toBe('started')
  await flush()
  expect(owner.saveResult()).toMatchObject({ kind: 'saved', version: 2 })
  owner.start()
  await flush()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'one line', verifiedFloor: 2 })
  expect(owner.sourceRestrictionState()).toBeNull()
  expect(
    owner.attachInput(
      () => true,
      () => 0
    )
  ).not.toBeNull()
  owner.dispose()
})

it('does not install LF-default codec over retained CRLF source without Reload', async () => {
  const { decodeEditorText } = await import('../../../../src/gfs/editorTextCodec')
  const fromBytes = (name: string, raw: string, version: number): EditorReadResult => {
    const bytes = new TextEncoder().encode(raw)
    return {
      kind: 'content',
      ...decodeEditorText(bytes),
      version,
      bytes,
      resource: { resourceId: 'resource', drive: 'main', name } as never,
    }
  }
  const read = vi
    .fn()
    .mockResolvedValueOnce(fromBytes('note.md', 'line1\r\nline2', 1))
    .mockResolvedValueOnce(fromBytes('note.md', 'no newline', 2))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'my\nwork')
  ).toBe(true)
  owner.start()
  await flush()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'my\nwork' })
  expect(
    owner.attachInput(
      () => true,
      () => 0
    )
  ).toBeNull()
  owner.dispose()
})

it('keeps write restriction through a dirty conflict Reload and sends no conditional Save', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('remote', 2))
  const send = vi.fn(async () => ({ kind: 'unknown' as const }))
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
    await flush()
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'local draft')).toBe(true)
    expect(owner.restrictWrite()).toBe(true)
    expect(owner.startReload()).toBe('started')
    await flush()
    const view = owner.view()
    if (view.kind !== 'visible') throw new Error('expected visible conflict')
    expect(owner.conflictObservation()).toEqual({ text: 'remote', version: 2 })
    const receipt = captureOpenConflictDecision(owner, () => 0)
    expect(receipt).not.toBeNull()
    expect(owner.reloadObservedDecision(receipt!, () => true)).toBe(true)
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'remote',
      verifiedFloor: 2,
    })
    expect(owner.writeRestrictionState()).toEqual({
      active: true,
      sequence: 1,
    })
    expect(read).toHaveBeenCalledTimes(2)
    expect(send).not.toHaveBeenCalled()
  } finally {
    owner.dispose()
  }
})

it('keeps write restriction through clean Reload and equal-byte reconciliation', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('remote', 2))
    .mockResolvedValueOnce(content('remote', 3))
  const send = vi.fn(async () => ({ kind: 'unknown' as const }))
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
    await flush()
    expect(owner.restrictWrite()).toBe(true)
    expect(owner.startReload()).toBe('started')
    await flush()
    let view = owner.view()
    if (view.kind !== 'visible') throw new Error('expected visible observation')
    const observed = owner.conflictObservation()
    expect(observed).toEqual({ text: 'remote', version: 2 })
    const receipt = captureOpenConflictDecision(owner, () => 0)
    expect(receipt).not.toBeNull()
    expect(owner.reloadObservedDecision(receipt!, () => true)).toBe(true)
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'remote',
      verifiedFloor: 2,
    })
    expect(owner.writeRestrictionState()).toEqual({
      active: true,
      sequence: 1,
    })
    expect(owner.startReload()).toBe('started')
    await flush()
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'remote',
      verifiedFloor: 3,
    })
    expect(owner.writeRestrictionState()).toEqual({
      active: true,
      sequence: 1,
    })
    expect(send).not.toHaveBeenCalled()
  } finally {
    owner.dispose()
  }
})

it('keeps write restriction through exact Continue consent', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('remote', 2))
  const send = vi.fn(async () => ({ kind: 'unknown' as const }))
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'local draft')
    ).toBe(true)
    expect(owner.restrictWrite()).toBe(true)
    expect(owner.startReload()).toBe('started')
    await flush()
    const receipt = captureOpenConflictDecision(owner, () => 7)
    expect(receipt).not.toBeNull()
    expect(owner.continueObserved(receipt!, () => true)).toBe(true)
    expect(owner.hasConflictChoice()).toBe(true)
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'local draft',
      verifiedFloor: 2,
    })
    expect(owner.writeRestrictionState()).toEqual({
      active: true,
      sequence: 1,
    })
    expect(send).not.toHaveBeenCalled()
  } finally {
    owner.dispose()
  }
})

it('does not admit a Reload read while a recovery Save is active', async () => {
  const pendingSave = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const read = vi.fn().mockResolvedValue(content('base', 1))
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
    await flush()
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'local draft')).toBe(true)
    expect(owner.restrictWrite()).toBe(true)
    expect(
      owner.startSave({
        intent: 'recovery',
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: () => pendingSave.promise,
      })
    ).toBe('started')
    expect(owner.startReload()).toBe('unavailable')
    expect(read).toHaveBeenCalledOnce()
    expect(owner.hasActiveSave()).toBe(true)
    pendingSave.resolve({ kind: 'refused' })
    await flush()
    expect(owner.writeRestrictionState()).toEqual({
      active: true,
      sequence: 1,
    })
    expect(owner.startReload()).toBe('started')
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    owner.dispose()
  }
})

it.each(['continue', 'reload'] as const)(
  'rejects a captured %s decision after its displayed dialog closes',
  async action => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(content('base', 1))
      .mockResolvedValueOnce(content('server', 2))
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
      await flush()
      expect(
        owner
          .attachInput(
            () => true,
            () => 0
          )!
          .accept(0, 'local draft')
      ).toBe(true)
      owner.startReload()
      await flush()
      const staleReceipt = captureOpenConflictDecision(owner, () => 0)!
      expect(staleReceipt).toBeTruthy()
      owner.setConflictDecisionOpen(false)
      const staleAccepted =
        action === 'continue'
          ? owner.continueObserved(staleReceipt, () => true)
          : owner.reloadObservedDecision(staleReceipt, () => true)
      expect(staleAccepted).toBe(false)
      expect(owner.hasConflictChoice()).toBe(false)
      expect(owner.view()).toMatchObject({ text: 'local draft', revision: 1 })

      const currentReceipt = captureOpenConflictDecision(owner, () => 0)!
      expect(currentReceipt).toBeTruthy()
      const currentAccepted =
        action === 'continue'
          ? owner.continueObserved(currentReceipt, () => true)
          : owner.reloadObservedDecision(currentReceipt, () => true)
      expect(currentAccepted).toBe(true)
      if (action === 'continue') expect(owner.hasConflictChoice()).toBe(true)
      else expect(owner.view()).toMatchObject({ text: 'server', verifiedFloor: 2 })
    } finally {
      owner.dispose()
    }
  }
)

it.each(['continue', 'reload'] as const)(
  'rejects a captured %s decision while an active Save owns the entry',
  async action => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(content('base', 1))
      .mockResolvedValueOnce(content('server', 2))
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
      await flush()
      const input = owner.attachInput(
        () => true,
        () => 0
      )!
      expect(input.accept(0, 'local draft')).toBe(true)
      expect(owner.startReload()).toBe('started')
      await flush()
      const receipt = captureOpenConflictDecision(owner, () => 0)!
      expect(receipt).toBeTruthy()
      const state = owner as unknown as {
        activeSaveValue: {
          token: symbol
          timer: null
          snapshot: null
          delivery: { finish: null }
          invoked: false
          acknowledged: false
        } | null
      }
      state.activeSaveValue = {
        token: Symbol('active Save test owner'),
        timer: null,
        snapshot: null,
        delivery: { finish: null },
        invoked: false,
        acknowledged: false,
      }
      expect(owner.hasActiveSave()).toBe(true)
      const accepted =
        action === 'continue'
          ? owner.continueObserved(receipt, () => true)
          : owner.reloadObservedDecision(receipt, () => true)
      expect(accepted).toBe(false)
      expect(owner.view()).toMatchObject({ text: 'local draft', revision: 1 })
      expect(owner.hasConflictChoice()).toBe(false)
      state.activeSaveValue = null
    } finally {
      owner.dispose()
    }
  }
)

it.each(['verified floor', 'detached entry', 'current decision callback'] as const)(
  'rejects a captured Reload when only the %s guard changes',
  async changedGuard => {
    let entryCurrent = true
    const read = vi
      .fn()
      .mockResolvedValueOnce(content('base', 1))
      .mockResolvedValueOnce(content('server', 2))
    const owner = new EditorEntryReadOwner({
      read,
      isCurrent: () => entryCurrent,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    })
    try {
      owner.start()
      await flush()
      expect(
        owner
          .attachInput(
            () => true,
            () => 0
          )!
          .accept(0, 'local draft')
      ).toBe(true)
      owner.startReload()
      await flush()
      const receipt = captureOpenConflictDecision(owner, () => 0)!
      expect(receipt).toBeTruthy()

      let currentDecision = true
      if (changedGuard === 'verified floor') {
        const state = owner as unknown as { draft: { verifiedFloor: number } }
        state.draft.verifiedFloor = 3
      } else if (changedGuard === 'detached entry') {
        const state = owner as unknown as { attached: boolean }
        state.attached = false
      } else {
        currentDecision = false
      }
      expect(owner.reloadObservedDecision(receipt, () => currentDecision)).toBe(false)
      expect(owner.hasConflictChoice()).toBe(false)
      expect(owner.view()).toMatchObject({ text: 'local draft', revision: 1 })
    } finally {
      owner.dispose()
    }
  }
)

it('rejects Reload when only the displayed observation bytes change at the same version', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('server', 2))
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'local draft')
    ).toBe(true)
    owner.startReload()
    await flush()
    const receipt = captureOpenConflictDecision(owner, () => 0)!
    expect(receipt).toBeTruthy()
    const state = owner as unknown as { draft: { observation: { text: string; version: number } } }
    state.draft.observation.text = 'replacement bytes at version 2'
    expect(state.draft.observation.version).toBe(2)
    expect(owner.reloadObservedDecision(receipt, () => true)).toBe(false)
    expect(owner.view()).toMatchObject({ text: 'local draft', revision: 1 })
  } finally {
    owner.dispose()
  }
})

it.each(['continue', 'reload'] as const)(
  'rejects a captured %s decision when only the draft revision advances',
  async action => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(content('base', 1))
      .mockResolvedValueOnce(content('server', 2))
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
      await flush()
      expect(
        owner
          .attachInput(
            () => true,
            () => 0
          )!
          .accept(0, 'local draft')
      ).toBe(true)
      owner.startReload()
      await flush()
      const receipt = captureOpenConflictDecision(owner, () => 0)!
      expect(receipt).toBeTruthy()
      const state = owner as unknown as { draft: { revision: number; text: string } }
      state.draft.revision += 1
      expect(state.draft.text).toBe('local draft')
      const accepted =
        action === 'continue'
          ? owner.continueObserved(receipt, () => true)
          : owner.reloadObservedDecision(receipt, () => true)
      expect(accepted).toBe(false)
      expect(owner.hasConflictChoice()).toBe(false)
      expect(owner.view()).toMatchObject({ text: 'local draft', revision: 2 })
    } finally {
      owner.dispose()
    }
  }
)

it('retires an earlier Reload publication when a recovery Save is admitted', async () => {
  const pendingRead = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(pendingRead.promise)
  let sentSnapshot: { text: string; ifMatch: number } | null = null
  const send = vi.fn(async (snapshot: { text: string; ifMatch: number }) => {
    sentSnapshot = snapshot
    return { kind: 'saved' as const, version: 2, authorityTupleCurrent: true }
  })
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'local draft')
    ).toBe(true)
    expect(owner.restrictWrite()).toBe(true)
    expect(owner.startReload()).toBe('started')
    expect(read).toHaveBeenCalledTimes(2)
    expect(
      owner.startSave({
        intent: 'recovery',
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send,
      })
    ).toBe('started')
    await flush()
    expect(owner.writeRestrictionState()).toEqual({
      active: false,
      sequence: 1,
    })
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'local draft',
      verifiedFloor: 2,
    })
    pendingRead.resolve(content('later Reload', 3))
    await flush()
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'local draft',
      verifiedFloor: 2,
    })
    expect(send).toHaveBeenCalledOnce()
    expect(sentSnapshot).toMatchObject({ text: 'local draft', ifMatch: 1 })
  } finally {
    owner.dispose()
  }
})

it('retires a Reload that joined an existing observation when a recovery Save is admitted', async () => {
  const pendingRead = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(pendingRead.promise)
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'local draft')
    ).toBe(true)
    expect(owner.restrictWrite()).toBe(true)
    expect(owner.start()).toBe('started')
    expect(owner.startReload()).toBe('joined')
    expect(
      owner.startSave({
        intent: 'recovery',
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: async () => ({
          kind: 'saved' as const,
          version: 2,
          authorityTupleCurrent: true,
        }),
      })
    ).toBe('started')
    await flush()
    expect(owner.writeRestrictionState()).toEqual({
      active: false,
      sequence: 1,
    })
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'local draft',
      verifiedFloor: 2,
    })
    pendingRead.resolve(content('later observation', 3))
    await flush()
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'local draft',
      verifiedFloor: 2,
    })
  } finally {
    owner.dispose()
  }
})

it('still applies read denial from a superseded Reload instead of keeping protected presentation visible', async () => {
  const pendingRead = deferred<EditorReadResult>()
  const pendingSave = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(pendingRead.promise)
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'local draft')
    ).toBe(true)
    expect(owner.restrictWrite()).toBe(true)
    expect(owner.startReload()).toBe('started')
    expect(
      owner.startSave({
        intent: 'recovery',
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: () => pendingSave.promise,
      })
    ).toBe('started')
    pendingRead.resolve({ kind: 'failure', reason: 'denied' })
    await flush()
    expect(owner.view()).toEqual({ kind: 'concealed' })
    expect(owner.writeRestrictionState()).toEqual({
      active: true,
      sequence: 1,
    })
    pendingSave.resolve({ kind: 'refused' })
    await flush()
  } finally {
    owner.dispose()
  }
})

it('ignores a superseded Reload format failure after a recovery Save', async () => {
  const pendingRead = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(pendingRead.promise)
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'local draft')
    ).toBe(true)
    expect(owner.restrictWrite()).toBe(true)
    expect(owner.startReload()).toBe('started')
    expect(
      owner.startSave({
        intent: 'recovery',
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: async () => ({
          kind: 'saved' as const,
          version: 2,
          authorityTupleCurrent: true,
        }),
      })
    ).toBe('started')
    await flush()
    expect(owner.writeRestrictionState()).toEqual({
      active: false,
      sequence: 1,
    })
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'local draft',
      verifiedFloor: 2,
    })
    pendingRead.resolve({ kind: 'failure', reason: 'unsupported_type' })
    await flush()
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'local draft',
      verifiedFloor: 2,
    })
    expect(
      owner.attachInput(
        () => true,
        () => 0
      )
    ).not.toBeNull()
  } finally {
    owner.dispose()
  }
})

it('does not apply a superseded Reload after a denied recovery Save', async () => {
  const pendingRead = deferred<EditorReadResult>()
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockReturnValueOnce(pendingRead.promise)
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
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'local draft')
    ).toBe(true)
    expect(owner.restrictWrite()).toBe(true)
    expect(owner.startReload()).toBe('started')
    expect(
      owner.startSave({
        intent: 'recovery',
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: async () => ({ kind: 'refused' }),
      })
    ).toBe('started')
    await flush()
    expect(owner.saveResult()).toEqual({ kind: 'refused' })
    pendingRead.resolve(content('later Reload', 3))
    await flush()
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'local draft',
      verifiedFloor: 1,
    })
    expect(owner.writeRestrictionState()).toEqual({
      active: true,
      sequence: 1,
    })
  } finally {
    owner.dispose()
  }
})

it('keeps a newer write denial active when an earlier recovery Save succeeds', async () => {
  const pendingSave = deferred<import('../../../../src/gfs/editorOutcome').EditorSaveResult>()
  const owner = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    expect(
      owner
        .attachInput(
          () => true,
          () => 0
        )!
        .accept(0, 'local draft')
    ).toBe(true)
    expect(owner.restrictWrite()).toBe(true)
    expect(
      owner.startSave({
        intent: 'recovery',
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        budgetMs: 300_000,
        send: () => pendingSave.promise,
      })
    ).toBe('started')
    expect(owner.restrictWrite()).toBe(true)
    pendingSave.resolve({
      kind: 'saved',
      version: 2,
      authorityTupleCurrent: true,
    })
    await flush()
    expect(owner.writeRestrictionState()).toEqual({
      active: true,
      sequence: 2,
    })
    expect(owner.view()).toMatchObject({
      kind: 'visible',
      text: 'local draft',
      verifiedFloor: 2,
    })
  } finally {
    owner.dispose()
  }
})

it('R7 readiness: restricted rejected Save preserves a captured Discard decision', async () => {
  const send = vi.fn()
  const owner = new EditorEntryReadOwner({
    read: vi
      .fn()
      .mockResolvedValueOnce(content('base', 1))
      .mockResolvedValueOnce({ kind: 'failure', reason: 'invalid_utf8' }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'retained dirty work')
  ).toBe(true)
  owner.start()
  await flush()
  expect(owner.sourceRestrictionState()).toBe('invalid_utf8')
  const risk = owner.captureSaveRisk()
  expect(
    owner.startSave({
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      budgetMs: 5000,
      send,
    })
  ).toBe('unavailable')
  expect(send).not.toHaveBeenCalled()
  expect(
    owner.discardVisibleDraft({ riskRevision: risk.revision, warningAcknowledged: true })
  ).toBe(true)
  expect(owner.hasUnresolvedText()).toBe(false)
  owner.dispose()
})
