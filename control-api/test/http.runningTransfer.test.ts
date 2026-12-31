import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Request, type Response } from 'express'
import { EventEmitter, once } from 'node:events'
import {
  Agent,
  type IncomingMessage,
  type RequestListener,
  type Server,
  createServer,
  request as httpRequest,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { config } from '../src/config.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import {
  type TransferRules,
  watchAdminTransfer,
  watchTransfer,
} from '../src/http/runningTransfer.js'
import { TransferClientGoneError } from '../src/http/transferClientGoneError.js'
import { AdminProofStaleError } from '../src/services/identity/adminProof.js'
import { type PinoOutputCapture, capturePinoOutput } from './helpers/pinoOutputCapture.js'

/**
 * A file on its way through a proxy, in either direction, between a real client and
 * a real server behind the proxy. The proxy here is the smallest one that can be
 * written with the helper.
 */

const refusal = new AdminProofStaleError('not_administrator', 'user-1')

const servers: Server[] = []

async function listen(listener: RequestListener): Promise<number> {
  const server = createServer(listener).listen(0, '127.0.0.1')
  servers.push(server)
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

/** The proxy in front of `behind`. */
async function proxy(
  behind: RequestListener,
  watch: (req: Request, res: Response) => ReturnType<typeof watchTransfer>
): Promise<number> {
  const target = await listen(behind)
  const app = express()
  app.use((req, res, next) => {
    const pass = async () => {
      const transfer = watch(req, res)
      const reads = req.method === 'GET'
      try {
        const answer = await fetch(`http://127.0.0.1:${target}${req.url}`, {
          method: req.method,
          signal: transfer.signal,
          ...(reads ? {} : { body: transfer.upload(req), duplex: 'half' }),
        } as RequestInit)
        res.status(answer.status)
        if (!answer.body) {
          res.end()
          return
        }
        await transfer.send(answer.body)
      } finally {
        transfer.finished()
      }
    }
    pass().catch(next)
  })
  app.use(clerumErrorHandler)
  return listen(app)
}

const withRules = (rules: TransferRules) => (req: Request, res: Response) =>
  watchTransfer(req, res, rules)

type Received = {
  status: number | undefined
  body: Buffer
  complete: boolean
  res: IncomingMessage
}

/** Reads an answer to its end, or to the point where the connection breaks. */
async function receive(res: IncomingMessage): Promise<Received> {
  const chunks: Buffer[] = []
  res.on('data', chunk => chunks.push(chunk as Buffer))
  res.on('error', () => {})
  res.resume()
  if (!res.closed) await new Promise(resolve => res.once('close', resolve))
  return { status: res.statusCode, body: Buffer.concat(chunks), complete: res.complete, res }
}

async function get(port: number, path = '/'): Promise<IncomingMessage> {
  const call = httpRequest({ host: '127.0.0.1', port, path, agent: false }).end()
  const [res] = (await once(call, 'response')) as [IncomingMessage]
  return res
}

/** Passes until `refuse` is called. */
function switchable() {
  let refused = false
  const check = vi.fn(async () => {
    if (refused) throw refusal
  })
  return { check, refuse: () => (refused = true) }
}

/** Waits on the real clock, also while a test replaces the timers of the helper. */
async function until(condition: () => boolean) {
  for (let waited = 0; !condition(); waited += 10) {
    expect(waited).toBeLessThan(3_000)
    await sleep(10)
  }
}

describe('a running transfer', () => {
  afterEach(async () => {
    vi.useRealTimers()
    for (const server of servers.splice(0)) {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })

  describe('a download', () => {
    it('arrives byte for byte, and nobody asks after its end', async () => {
      const file = Buffer.from(Array.from({ length: 3_000_000 }, (_, index) => index % 251))
      const { check } = switchable()
      const port = await proxy(
        async (_req, res) => {
          res.write(file.subarray(0, 1_000_000))
          await sleep(60)
          res.end(file.subarray(1_000_000))
        },
        withRules({ check, checkEveryMs: 20 })
      )
      const received = await receive(await get(port))
      expect(received).toMatchObject({ status: 200, complete: true })
      expect(received.body.equals(file)).toBe(true)
      expect(check).toHaveBeenCalled()

      await sleep(20)
      const asked = check.mock.calls.length
      await sleep(80)
      expect(check).toHaveBeenCalledTimes(asked)
    })

    it('breaks off when the check fails, and the server behind is released', async () => {
      const { check, refuse } = switchable()
      let released = false
      const port = await proxy(
        (_req, res) => {
          res.on('close', () => (released = true))
          res.write('the first half')
        },
        withRules({ check, checkEveryMs: 20 })
      )
      const res = await get(port)
      await sleep(50)
      expect(res.closed).toBe(false)
      refuse()
      const received = await receive(res)
      expect(received.body.toString()).toBe('the first half')
      // A client must not take the half for the whole file.
      expect(received.complete).toBe(false)
      await until(() => released)
    })

    it('does not hand out what the client has not read when the check fails', async () => {
      const { check, refuse } = switchable()
      const size = 60_000_000
      let sent = 0
      let answer: Response | undefined
      const port = await proxy(
        (_req, res) => {
          const chunk = Buffer.alloc(500_000)
          const more = () => {
            while (sent < size) {
              sent += chunk.length
              if (!res.write(chunk)) {
                res.once('drain', more)
                return
              }
            }
            res.end()
          }
          more()
        },
        (req, res) => {
          answer = res
          return watchTransfer(req, res, { check, checkEveryMs: 20 })
        }
      )
      const res = await get(port)
      res.pause()
      // The proxy waits for the client instead of keeping the file in memory.
      await sleep(300)
      expect(sent).toBeLessThan(size)
      expect(answer?.destroyed).toBe(false)
      refuse()
      // While the client still does not read.
      await until(() => answer?.destroyed === true)
      const received = await receive(res)
      expect(received.complete).toBe(false)
      expect(received.body.length).toBeLessThan(size)
    })

    it('that is refused before the first answer gets the refusal', async () => {
      const { check, refuse } = switchable()
      let released = false
      const port = await proxy(
        (_req, res) => {
          res.on('close', () => (released = true))
          refuse()
        },
        withRules({ check, checkEveryMs: 20 })
      )
      const received = await receive(await get(port))
      expect(received).toMatchObject({ status: 401, complete: true })
      expect(JSON.parse(received.body.toString())).toMatchObject({ error: 'admin_proof_stale' })
      await until(() => released)
    })

    it('passes an error of the server behind on to the proxy', async () => {
      const errors: unknown[] = []
      const port = await listen((_req, res) => {
        res.write('x')
        setTimeout(() => res.destroy(), 30)
      })
      const app = express()
      app.use((req, res) => {
        const pass = async () => {
          const transfer = watchTransfer(req, res, { check: async () => {} })
          const answer = await fetch(`http://127.0.0.1:${port}/`, { signal: transfer.signal })
          await transfer.send(answer.body!)
        }
        pass().catch(error => {
          errors.push(error)
          res.destroy()
        })
      })
      await receive(await get(await listen(app)))
      expect(errors).toHaveLength(1)
    })
  })

  describe('an upload', () => {
    it('reaches the server behind byte for byte', async () => {
      const file = Buffer.from(Array.from({ length: 2_000_000 }, (_, index) => index % 249))
      let arrived: Buffer | undefined
      const port = await proxy(
        async (req, res) => {
          arrived = (await receive(req)).body
          res.writeHead(201).end('stored')
        },
        withRules({ check: async () => {}, checkEveryMs: 20 })
      )
      const call = httpRequest({ host: '127.0.0.1', port, method: 'PUT', agent: false })
      call.write(file.subarray(0, 700_000))
      await sleep(50)
      call.end(file.subarray(700_000))
      const [res] = (await once(call, 'response')) as [IncomingMessage]
      const received = await receive(res)
      expect(received).toMatchObject({ status: 201, complete: true })
      expect(received.body.toString()).toBe('stored')
      expect(arrived?.equals(file)).toBe(true)
    })

    it('breaks off when the check fails: the client gets the refusal, the file stays incomplete', async () => {
      const { check, refuse } = switchable()
      let behind: Received | undefined
      const port = await proxy(
        async (req, res) => {
          behind = await receive(req)
          res.end()
        },
        withRules({ check, checkEveryMs: 20 })
      )
      // A client that would send its next request on the same connection.
      const agent = new Agent({ keepAlive: true })
      const call = httpRequest({ host: '127.0.0.1', port, method: 'PUT', agent })
      call.on('error', () => {})
      call.write('the first half')
      await sleep(50)
      refuse()
      const [res] = (await once(call, 'response')) as [IncomingMessage]
      expect(res.headers.connection).toBe('close')
      expect(await receive(res)).toMatchObject({ status: 401, complete: true })
      await until(() => behind !== undefined)
      expect(behind?.body.toString()).toBe('the first half')
      expect(behind?.complete).toBe(false)
      agent.destroy()
    })

    it('gets an answer that comes before the whole file, and nothing is logged', async () => {
      const logged = capturePinoOutput('warn')
      try {
        const port = await proxy(
          (_req, res) => void res.writeHead(413).end('too large'),
          withRules({ check: async () => {}, idleMs: 200 })
        )
        const call = httpRequest({ host: '127.0.0.1', port, method: 'PUT', agent: false })
        call.on('error', () => {})
        call.write('the first half')
        const [res] = (await once(call, 'response')) as [IncomingMessage]
        const received = await receive(res)
        expect(received).toMatchObject({ status: 413, complete: true })
        expect(received.body.toString()).toBe('too large')
        call.destroy()
        await sleep(300)
        expect(logged.records()).toEqual([])
      } finally {
        logged.restore()
      }
    })

    it('that the server behind does not read gets the refusal all the same', async () => {
      const { check, refuse } = switchable()
      const port = await proxy(() => {}, withRules({ check, checkEveryMs: 20 }))
      const call = httpRequest({ host: '127.0.0.1', port, method: 'PUT', agent: false })
      call.on('error', () => {})
      call.write(Buffer.alloc(60_000_000))
      await sleep(300)
      refuse()
      const [res] = (await once(call, 'response')) as [IncomingMessage]
      expect(res.statusCode).toBe(401)
    })
  })

  describe('the idle limit', () => {
    it('ends a transfer in which nothing moves', async () => {
      const port = await proxy(
        (_req, res) => void res.write('the first half'),
        withRules({ check: async () => {}, idleMs: 60 })
      )
      const received = await receive(await get(port))
      expect(received.body.toString()).toBe('the first half')
      expect(received.complete).toBe(false)
    })

    it('answers 504 when the server behind never answers', async () => {
      const port = await proxy(() => {}, withRules({ check: async () => {}, idleMs: 60 }))
      const received = await receive(await get(port))
      expect(received.status).toBe(504)
      expect(JSON.parse(received.body.toString())).toMatchObject({ error: 'transfer_idle' })
    })

    it('ends an upload whose client has gone quiet', async () => {
      const port = await proxy(
        req => void req.resume(),
        withRules({ check: async () => {}, idleMs: 60 })
      )
      const call = httpRequest({ host: '127.0.0.1', port, method: 'PUT', agent: false })
      call.on('error', () => {})
      call.write('the first half')
      const [res] = (await once(call, 'response')) as [IncomingMessage]
      expect((await receive(res)).status).toBe(504)
    })

    it('ends a download that the client does not read', async () => {
      let released = false
      let handled = false
      const port = await proxy(
        (_req, res) => {
          res.on('close', () => (released = true))
          res.write(Buffer.alloc(60_000_000))
        },
        (req, res) => {
          const transfer = watchTransfer(req, res, { check: async () => {}, idleMs: 100 })
          const send = (body: ReadableStream<Uint8Array>) =>
            transfer.send(body).finally(() => (handled = true))
          return { ...transfer, send }
        }
      )
      const res = await get(port)
      res.on('error', () => {})
      res.pause()
      await until(() => released && handled)
    })

    it('leaves a slow transfer alone that lasts longer than the limit', async () => {
      const port = await proxy(
        async (_req, res) => {
          for (let part = 0; part < 8; part += 1) {
            res.write(String(part))
            await sleep(100)
          }
          res.end()
        },
        withRules({ check: async () => {}, idleMs: 500 })
      )
      const received = await receive(await get(port))
      expect(received.body.toString()).toBe('01234567')
      expect(received.complete).toBe(true)
    })

    it('leaves a slow upload alone that lasts longer than the limit', async () => {
      const port = await proxy(
        async (req, res) => void res.end((await receive(req)).body),
        withRules({ check: async () => {}, idleMs: 500 })
      )
      const call = httpRequest({ host: '127.0.0.1', port, method: 'PUT', agent: false })
      for (let part = 0; part < 8; part += 1) {
        call.write(String(part))
        await sleep(100)
      }
      call.end()
      const [res] = (await once(call, 'response')) as [IncomingMessage]
      expect((await receive(res)).body.toString()).toBe('01234567')
    })

    it('counts the wait for the client and the wait for the server behind apart', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const res = Object.assign(new EventEmitter(), {
        closed: false,
        destroyed: false,
        headersSent: false,
        setHeader: () => {},
        // The client has to read before more is written.
        write: vi.fn(() => false),
        end: vi.fn(),
        destroy: vi.fn(),
      })
      const behind = new TransformStream<Uint8Array, Uint8Array>()
      const transfer = watchTransfer({ complete: true } as Request, res as unknown as Response, {
        check: async () => {},
        idleMs: 100,
      })
      const sending = transfer.send(behind.readable)
      await behind.writable.getWriter().write(Buffer.from('a part'))
      await until(() => res.write.mock.calls.length === 1)
      vi.advanceTimersByTime(80)
      res.emit('drain')
      await sleep(10)
      vi.advanceTimersByTime(80)
      expect(transfer.signal.aborted).toBe(false)
      vi.advanceTimersByTime(20)
      expect(transfer.signal.reason).toMatchObject({ code: 'transfer_idle' })
      await sending
      expect(res.destroy).toHaveBeenCalled()
      expect(res.end).not.toHaveBeenCalled()
    })
  })

  it('ends when a check does not answer before the next one is due', async () => {
    const check = vi.fn(() => new Promise<void>(() => {}))
    const port = await proxy(
      (_req, res) => void res.write('the first half'),
      withRules({ check, checkEveryMs: 40 })
    )
    expect((await receive(await get(port))).complete).toBe(false)
    expect(check).toHaveBeenCalledTimes(1)
  })

  describe('whose client is gone before the first answer', () => {
    let logged: PinoOutputCapture
    beforeEach(() => {
      logged = capturePinoOutput('warn')
    })
    afterEach(() => logged.restore())

    /** The server behind, which answers when it is told to. */
    function behind() {
      const seen = { body: '', whole: false, released: false, answer: () => {} }
      const listener: RequestListener = async (req, res) => {
        // `close` comes after an answer as well.
        res.once('close', () => (seen.released = !res.writableFinished))
        req.on('data', chunk => (seen.body += String(chunk)))
        req.on('end', () => (seen.whole = true))
        req.on('error', () => {})
        seen.answer = () => res.end('stored')
      }
      return { seen, listener }
    }

    /** Leaves when the server behind has got `sent`. */
    async function leave(
      port: number,
      method: string,
      sent: string,
      whole: boolean,
      got: () => string
    ) {
      const call = httpRequest({
        host: '127.0.0.1',
        port,
        method,
        agent: false,
        headers: sent ? { 'content-length': whole ? sent.length : sent.length + 1 } : {},
      })
      call.on('error', () => {})
      if (sent) call.write(sent)
      if (whole) call.end()
      await until(() => got() === sent)
      await sleep(30)
      call.destroy()
    }

    it.each([
      ['a read', 'GET', '', true],
      ['an upload that has not arrived completely', 'PUT', 'the first half', false],
    ])('is given up at once, and nothing is logged: %s', async (_what, method, sent, whole) => {
      const { check } = switchable()
      const { seen, listener } = behind()
      let reached = false
      const port = await proxy(
        (req, res) => {
          reached = true
          listener(req, res)
        },
        withRules({ check, checkEveryMs: 20 })
      )
      await leave(port, method, sent, whole, () => (reached ? seen.body : 'nothing'))
      await until(() => seen.released)
      const asked = check.mock.calls.length
      await sleep(80)
      expect(check).toHaveBeenCalledTimes(asked)
      expect(logged.records()).toEqual([])
    })

    it('is completed when it is a write that has arrived completely', async () => {
      const { check, refuse } = switchable()
      const { seen, listener } = behind()
      let finished = false
      let signal: AbortSignal | undefined
      const port = await proxy(listener, (req, res) => {
        const transfer = watchTransfer(req, res, { check, checkEveryMs: 20 })
        signal = transfer.signal
        return {
          ...transfer,
          finished: () => {
            transfer.finished()
            finished = true
          },
        }
      })
      await leave(port, 'PUT', 'the file', true, () => seen.body)
      await sleep(20)
      const asked = check.mock.calls.length
      refuse()
      await sleep(100)
      expect(check).toHaveBeenCalledTimes(asked)
      expect(seen).toMatchObject({ body: 'the file', whole: true, released: false })
      expect(finished).toBe(false)
      seen.answer()
      await until(() => finished)
      expect(signal?.aborted).toBe(false)
      expect(logged.records()).toEqual([])
    })

    it('is completed also when a check that still runs fails later', async () => {
      let fail: ((reason: unknown) => void) | undefined
      const check = () => new Promise<void>((_, reject) => (fail = reject))
      const { seen, listener } = behind()
      const port = await proxy(listener, withRules({ check, checkEveryMs: 300 }))
      await leave(port, 'PUT', 'the file', true, () => (fail ? seen.body : 'nothing'))
      await sleep(20)
      fail?.(refusal)
      await sleep(50)
      expect(seen.released).toBe(false)
      expect(logged.records()).toEqual([])
      seen.answer()
    })

    it('ends after the idle limit when it is such a write', async () => {
      const { seen, listener } = behind()
      const port = await proxy(listener, withRules({ check: async () => {}, idleMs: 200 }))
      await leave(port, 'PUT', 'the file', true, () => seen.body)
      await sleep(50)
      expect(seen.released).toBe(false)
      await until(() => seen.released)
      expect(logged.records()).toMatchObject([
        { event: 'transfer_closed', reason: 'transfer_idle' },
      ])
    })
  })

  describe('leaves no timer behind', () => {
    beforeEach(() => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      })
    })

    /** A client that does not read, and that can leave. */
    function client(method: string, gone = false) {
      const res = Object.assign(new EventEmitter(), {
        closed: gone,
        destroyed: gone,
        headersSent: false,
        writableEnded: false,
        setHeader: () => {},
        write: vi.fn(() => false),
        end: vi.fn(),
        destroy: vi.fn(),
      })
      const leave = () => {
        Object.assign(res, { closed: true, destroyed: true })
        res.emit('close')
      }
      const transfer = watchTransfer(
        { method, complete: true } as Request,
        res as unknown as Response,
        { check: async () => {}, idleMs: 100 }
      )
      return { res, leave, transfer }
    }

    it('when the call has ended before the client leaves', () => {
      const { leave, transfer } = client('PUT')
      expect(vi.getTimerCount()).toBe(2)
      transfer.finished()
      // The client may still be reading the end of the answer.
      expect(vi.getTimerCount()).toBe(2)
      leave()
      expect(vi.getTimerCount()).toBe(0)
      expect(transfer.signal.aborted).toBe(false)
    })

    it('when the answer is complete, also where nobody tells the end of the call', () => {
      const { res, leave, transfer } = client('PUT')
      res.writableEnded = true
      leave()
      expect(vi.getTimerCount()).toBe(0)
      expect(transfer.signal.aborted).toBe(false)
    })

    it.each(['GET', 'HEAD'])('when the client has left before a %s is watched', method => {
      const { transfer } = client(method, true)
      // A `fetch` with this signal is not sent any more.
      expect(transfer.signal.reason).toBeInstanceOf(TransferClientGoneError)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('when the client has left before its upload is passed on', () => {
      const { transfer } = client('PUT', true)
      expect(transfer.signal.aborted).toBe(false)
      transfer.upload(Readable.from([]))
      expect(transfer.signal.reason).toBeInstanceOf(TransferClientGoneError)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('when the client leaves before the call has ended', () => {
      const { leave, transfer } = client('PUT')
      leave()
      expect(vi.getTimerCount()).toBe(1)
      transfer.finished()
      expect(vi.getTimerCount()).toBe(0)
      expect(transfer.signal.aborted).toBe(false)
    })

    it('when the client leaves without having read the answer', async () => {
      const { res, leave, transfer } = client('GET')
      const behind = new TransformStream<Uint8Array, Uint8Array>()
      const sending = transfer.send(behind.readable)
      await behind.writable.getWriter().write(Buffer.from('a part'))
      await until(() => res.write.mock.calls.length === 1)
      leave()
      await sending
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('stops asking, and releases the server behind, when the client is gone', async () => {
    const { check } = switchable()
    let released = false
    const port = await proxy(
      (_req, res) => {
        res.on('close', () => (released = true))
        res.write('the first half')
      },
      withRules({ check, checkEveryMs: 20 })
    )
    const res = await get(port)
    res.on('error', () => {})
    res.destroy()
    await until(() => released)
    const asked = check.mock.calls.length
    await sleep(80)
    expect(check).toHaveBeenCalledTimes(asked)
  })

  it('does not start to ask for a client that is gone already', async () => {
    const { check } = switchable()
    let watched = false
    const app = express()
    app.use((req, res) => {
      res.once('close', () => {
        setImmediate(() => {
          watchTransfer(req, res, { check, checkEveryMs: 10, idleMs: 10 })
          watched = true
        })
      })
      res.destroy()
    })
    const call = httpRequest({ host: '127.0.0.1', port: await listen(app), agent: false }).end()
    await once(call, 'error')
    await until(() => watched)
    await sleep(50)
    expect(check).not.toHaveBeenCalled()
  })

  describe('of an administrator', () => {
    const usual = config.transferIdleTimeoutMs
    const proof = {
      kind: 'canonical_admin',
      userId: 'user-1',
      generation: '1',
      jti: 'session-1',
      exp: 4_102_444_800,
      iat: null,
    }
    const as = (adminAuth: unknown) => (req: Request, res: Response) => {
      ;(req as { adminAuth?: unknown }).adminAuth = adminAuth
      return watchAdminTransfer(req, res)
    }

    beforeEach(() => {
      config.transferIdleTimeoutMs = 60
    })
    afterEach(() => {
      config.transferIdleTimeoutMs = usual
    })

    it('has the configured idle limit', async () => {
      const port = await proxy(() => {}, as({ sub: 'user-1', proof }))
      expect((await receive(await get(port))).status).toBe(504)
    })

    it('has none for an old account, as before', async () => {
      const port = await proxy(
        async (_req, res) => {
          await sleep(200)
          res.end('the file')
        },
        as({ sub: 'admin' })
      )
      expect(await receive(await get(port))).toMatchObject({ status: 200, complete: true })
    })

    it('is checked every 30 seconds with the proof of the session', async () => {
      config.transferIdleTimeoutMs = 60_000
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      let reached = false
      const port = await proxy(() => void (reached = true), as({ sub: 'user-1', proof }))
      const answer = get(port)
      await until(() => reached)
      await vi.advanceTimersByTimeAsync(29_999)
      const early = await Promise.race([answer, sleep(50, 'still running')])
      expect(early).toBe('still running')
      await vi.advanceTimersByTimeAsync(1)
      // The deployment of the test set-up has old accounts, so no proof is good.
      const received = await receive(await answer)
      expect(received.status).toBe(401)
      expect(JSON.parse(received.body.toString())).toMatchObject({ error: 'admin_proof_stale' })
    })
  })
})
