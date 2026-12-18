import { expect, it } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { EditorEntryReadOwner } from './entry'
import { captureScopedAuthorityRevision, isScopedAuthorityRevisionCurrent } from './scopedAccess'

it('withholds a projection when the external display-fence cleanup reports its source changed', async () => {
  let stale = false
  const owner = new EditorEntryReadOwner({
    read: async () => ({
      kind: 'content',
      text: 'private',
      version: 1,
      bytes: new TextEncoder().encode('private'),
      codec: { bom: false, newline: 'lf' },
      resource: { resourceId: 'resource', drive: 'main', name: 'note.md' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
    captureDisplayFence: () => ({ current: () => true, release: () => !stale }),
  })
  try {
    expect(owner.start()).toBe('started')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'private' })
    stale = true
    expect(owner.view()).toEqual({ kind: 'concealed' })
  } finally {
    owner.dispose()
  }
})

it('does not project protected text after scoped access changes inside the display check', async () => {
  const client = new QueryClient()
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  client.setQueryData(key, { held: ['read'] })
  let trigger = false
  const owner = new EditorEntryReadOwner({
    read: async () => ({
      kind: 'content',
      text: 'private',
      version: 1,
      bytes: new TextEncoder().encode('private'),
      codec: { bom: false, newline: 'lf' },
      resource: { resourceId: 'resource', drive: 'main', name: 'note.md' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => {
      if (trigger) client.setQueryData(key, { held: [] })
      return true
    },
    accepts: () => true,
    onSessionExpired: () => {},
    captureDisplayFence: () => {
      const revision = captureScopedAuthorityRevision(client, key)
      return {
        current: () => isScopedAuthorityRevisionCurrent(client, revision),
        release: revision.release,
      }
    },
  } as ConstructorParameters<typeof EditorEntryReadOwner>[0])
  owner.start()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'private' })
  trigger = true
  expect(owner.view()).toEqual({ kind: 'concealed' })
  expect(client.getQueryData(key)).toEqual({ held: [] })
  expect(client.getQueryCache().hasListeners()).toBe(false)
  owner.dispose()
})

it('releases the query fence if a display predicate throws', async () => {
  const client = new QueryClient()
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  client.setQueryData(key, { held: ['read'] })
  let throwing = false
  const owner = new EditorEntryReadOwner({
    read: async () => ({
      kind: 'content',
      text: 'private',
      version: 1,
      bytes: new TextEncoder().encode('private'),
      codec: { bom: false, newline: 'lf' },
      resource: { resourceId: 'resource', drive: 'main', name: 'note.md' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => {
      if (throwing) throw new Error('fixture display failure')
      return true
    },
    accepts: () => true,
    onSessionExpired: () => {},
    captureDisplayFence: () => {
      const revision = captureScopedAuthorityRevision(client, key)
      return {
        current: () => isScopedAuthorityRevisionCurrent(client, revision),
        release: revision.release,
      }
    },
  })
  owner.start()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'private' })
  throwing = true
  expect(() => owner.view()).toThrow('fixture display failure')
  expect(client.getQueryCache().hasListeners()).toBe(false)
  owner.dispose()
})

it('rejects only the raced projection for an equal query update and does not start another read', async () => {
  const client = new QueryClient()
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  client.setQueryData(key, { held: ['read'] })
  let trigger = false
  let reads = 0
  const owner = new EditorEntryReadOwner({
    read: async () => {
      reads += 1
      return {
        kind: 'content',
        text: 'private',
        version: 1,
        bytes: new TextEncoder().encode('private'),
        codec: { bom: false, newline: 'lf' },
        resource: { resourceId: 'resource', drive: 'main', name: 'note.md' } as never,
      }
    },
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => {
      if (trigger) {
        trigger = false
        client.setQueryData(key, { held: ['read'] })
      }
      return true
    },
    accepts: () => true,
    onSessionExpired: () => {},
    captureDisplayFence: () => {
      const revision = captureScopedAuthorityRevision(client, key)
      return {
        current: () => isScopedAuthorityRevisionCurrent(client, revision),
        release: revision.release,
      }
    },
  })
  owner.start()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'private' })
  trigger = true
  expect(owner.view()).toEqual({ kind: 'concealed' })
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'private' })
  expect(reads).toBe(1)
  owner.dispose()
})

it('rejects a projection raced by manual cache changes without treating them as a delivered denial', async () => {
  const client = new QueryClient()
  const key = desktopQueryKeys.gfsAffordances('scope', 'resource', 'main', 1)
  client.setQueryData(key, { held: ['read'] })
  let trigger = false
  const owner = new EditorEntryReadOwner({
    read: async () => ({
      kind: 'content',
      text: 'private',
      version: 1,
      bytes: new TextEncoder().encode('private'),
      codec: { bom: false, newline: 'lf' },
      resource: { resourceId: 'resource', drive: 'main', name: 'note.md' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => {
      if (trigger) {
        trigger = false
        client.setQueryData(key, { held: [] })
        client.setQueryData(key, { held: ['read'] })
      }
      return true
    },
    accepts: () => true,
    onSessionExpired: () => {},
    captureDisplayFence: () => {
      const revision = captureScopedAuthorityRevision(client, key)
      return {
        current: () => isScopedAuthorityRevisionCurrent(client, revision),
        release: revision.release,
      }
    },
  })
  owner.start()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'private' })
  expect(
    owner
      .attachInput(
        () => true,
        () => 0
      )!
      .accept(0, 'private draft')
  ).toBe(true)
  trigger = true
  expect(owner.view()).toEqual({ kind: 'concealed' })
  expect(owner.view()).toMatchObject({ kind: 'visible', text: 'private draft' })
  owner.dispose()
})
