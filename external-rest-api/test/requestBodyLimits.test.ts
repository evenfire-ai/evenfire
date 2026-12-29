import { beforeEach, describe, expect, it, vi } from 'vitest'
import { gzipSync } from 'node:zlib'
import request from 'supertest'

const clientMock = vi.hoisted(() => ({
  controlApiRequest: vi.fn(),
  controlApiStreamRequest: vi.fn(),
}))
vi.mock('../src/controlApiClient.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/controlApiClient.js')>()),
  ...clientMock,
}))

const authTokenMock = vi.hoisted(() => ({ verifyToken: vi.fn() }))
vi.mock('../src/authToken.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/authToken.js')>()),
  ...authTokenMock,
}))

// The real app: the parser order is what these tests pin.
const { createApp } = await import('../src/app.js')

const MIB = 1024 * 1024
const LOGIN = '/api/v1/auth/password-login'
const RESOURCES = '/api/v1/me/gfs/resources'
const FILE_WRITES = [
  { method: 'post', path: `${RESOURCES}/r1/children`, ok: 201 },
  { method: 'put', path: `${RESOURCES}/r1/content`, ok: 200 },
] as const

/** A JSON document of exactly `bytes` bytes. */
function jsonOfSize(bytes: number): string {
  const envelope = JSON.stringify({ contentBase64: '' })
  return JSON.stringify({ contentBase64: 'A'.repeat(bytes - envelope.length) })
}

function send(method: 'post' | 'put' | 'patch' | 'delete', path: string, signedIn: boolean) {
  const call = request(createApp())
    [method](path)
    .set('content-type', 'application/json')
    // Like cloudflared. With supertest's default `close`, the server drops the
    // connection after an early refusal and the client fails with EPIPE while it
    // is still sending.
    .set('connection', 'keep-alive')
  return signedIn ? call.set('authorization', 'Bearer session-token') : call
}

beforeEach(() => {
  clientMock.controlApiRequest.mockReset().mockResolvedValue({ ok: true })
  clientMock.controlApiStreamRequest.mockReset()
  authTokenMock.verifyToken.mockReset().mockReturnValue({
    userId: 'u1',
    email: 'u@example.com',
    teamId: null,
    role: 'member',
    exp: 9_999_999_999,
  })
})

describe('JSON bodies read before authentication', () => {
  it.each(['/does-not-exist', LOGIN])('refuses a compressed body on %s', async path => {
    const json = JSON.stringify({ email: 'user@example.invalid', password: 'fixture-value' })

    const compressed = await send('post', path, false)
      .set('content-encoding', 'gzip')
      .serialize(body => body)
      .send(gzipSync(json))
    expect(compressed.status).toBe(415)
    expect(clientMock.controlApiRequest).not.toHaveBeenCalled()

    // Witness: the same document uncompressed passes the parser and reaches routing.
    const plain = await send('post', path, false).send(json)
    if (path === LOGIN) expect(clientMock.controlApiRequest).toHaveBeenCalledTimes(1)
    else expect(plain.status).toBe(404)
  })

  it('accepts exactly 1 MiB and refuses one byte more', async () => {
    await send('post', '/does-not-exist', false).send(jsonOfSize(MIB)).expect(404)
    await send('post', '/does-not-exist', false)
      .send(jsonOfSize(MIB + 1))
      .expect(413)
  })

  it('answers an oversized login without calling control-api', async () => {
    const padded = (padding: number) =>
      JSON.stringify({
        email: 'user@example.invalid',
        password: 'fixture-value',
        padding: 'x'.repeat(padding),
      })

    await send('post', LOGIN, false).send(padded(MIB)).expect(413)
    expect(clientMock.controlApiRequest).not.toHaveBeenCalled()

    // Witness: the same login below the limit is forwarded once.
    await send('post', LOGIN, false).send(padded(1))
    expect(clientMock.controlApiRequest).toHaveBeenCalledTimes(1)
  })
})

describe.each(FILE_WRITES)('GFS file write $method $path', ({ method, path, ok }) => {
  it('answers 401 without a session before it reads the body', async () => {
    // A parser that ran first would answer 400 here and 413 below.
    await send(method, path, false).send('{not json').expect(401)
    await send(method, path, false)
      .send(jsonOfSize(MIB + 1))
      .expect(401)
    expect(clientMock.controlApiRequest).not.toHaveBeenCalled()
  })

  it('forwards a 16 MiB file in base64 unchanged', async () => {
    const contentBase64 = Buffer.alloc(16 * MIB, 7).toString('base64')

    await send(method, path, true).send(JSON.stringify({ contentBase64 })).expect(ok)

    expect(clientMock.controlApiRequest).toHaveBeenCalledTimes(1)
    const forwarded = clientMock.controlApiRequest.mock.calls[0][2].body
    // Compared as a boolean so that a failure does not print 22 MB.
    expect(forwarded.contentBase64 === contentBase64).toBe(true)
  })

  it('refuses more than 24 MiB and compressed bodies from a signed-in caller', async () => {
    await send(method, path, true)
      .send(jsonOfSize(24 * MIB + 1))
      .expect(413)
    await send(method, path, true)
      .set('content-encoding', 'gzip')
      .serialize(body => body)
      .send(gzipSync('{}'))
      .expect(415)
    expect(clientMock.controlApiRequest).not.toHaveBeenCalled()

    // Witness: 24 MiB is forwarded.
    await send(method, path, true)
      .send(jsonOfSize(24 * MIB))
      .expect(ok)
    expect(clientMock.controlApiRequest).toHaveBeenCalledTimes(1)
  })

  it('keeps the general limit for other spellings of the path', async () => {
    const doubledSlash = path.replace('/r1/', '/r1//')
    for (const other of [`${path}/`, doubledSlash]) {
      await send(method, other, false)
        .send(jsonOfSize(MIB + 1))
        .expect(413)
    }
    // Express routes a trailing slash to the same handler, so a small body still arrives.
    await send(method, `${path}/`, true).send({ name: 'a' }).expect(ok)
    expect(clientMock.controlApiRequest.mock.calls[0][2].body).toEqual({ name: 'a' })
  })
})

// A route that skips the general parser without one of its own forwards `{}`.
describe('GFS routes next to the file writes keep their body', () => {
  it.each([
    ['patch', `${RESOURCES}/r1`],
    ['delete', `${RESOURCES}/r1`],
    ['put', '/api/v1/me/gfs/grants'],
    ['post', '/api/v1/me/gfs/shares'],
  ] as const)('%s %s', async (method, path) => {
    const body = { resourceId: 'r1', marker: 'kept' }
    await send(method, path, true).send(body)
    expect(clientMock.controlApiRequest).toHaveBeenCalledTimes(1)
    expect(clientMock.controlApiRequest.mock.calls[0][2].body).toEqual(body)
  })
})
