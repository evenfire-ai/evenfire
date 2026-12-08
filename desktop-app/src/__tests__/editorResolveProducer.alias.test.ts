import { expect, it, vi } from 'vitest'
import { GfsServingHandler } from '../../../gfs-controller/src/api/serve.js'

it('rejects a path URI before store and authorization while accepting both resource ID forms', async () => {
  const rid = 'a'.repeat(32)
  const row = {
    resourceId: rid,
    drive: 'main',
    parentResourceId: null,
    name: 'note.txt',
    kind: 'file',
    pathCache: '/note.txt',
    version: 7,
    bytes: 4,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const store = { getResource: vi.fn(async (_drive: string, _id: string) => row) }
  const authorizeOp = vi.fn(async () => {})
  const serveResolve = (
    GfsServingHandler.prototype as unknown as {
      serveResolve: (
        this: unknown,
        res: unknown,
        claims: unknown,
        context: unknown,
        url: URL
      ) => Promise<void>
    }
  ).serveResolve
  const execute = async (uri: string) => {
    let status = 0
    let body = ''
    const output = {
      writeHead: (value: number) => {
        status = value
      },
      end: (data: string) => {
        body = data
      },
    }
    const url = new URL('https://service.example.test/resolve')
    url.searchParams.set('uri', uri)
    await serveResolve.call({ deps: { store }, authorizeOp }, output, { drive: 'main' }, {}, url)
    return { status, body: JSON.parse(body) }
  }
  const compact = await execute(`gfs://main/${rid}`)
  const hyphenated = await execute('gfs://main/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
  expect(compact.status).toBe(200)
  expect(hyphenated).toEqual(compact)
  expect(compact.body).toMatchObject({
    ok: true,
    data: { rid, drive: 'main', name: 'note.txt', version: 7, bytes: 4 },
  })
  expect(store.getResource).toHaveBeenCalledTimes(2)
  expect(store.getResource.mock.calls.map(([, id]) => id)).toEqual([rid, rid])
  expect(authorizeOp).toHaveBeenCalledTimes(2)
  await expect(execute('gfs://main/folder/note.txt')).rejects.toMatchObject({
    code: 'path_invalid',
  })
  expect(store.getResource).toHaveBeenCalledTimes(2)
  expect(authorizeOp).toHaveBeenCalledTimes(2)
})
