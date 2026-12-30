import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import type { GfsConfig } from '../config'
import { GfsMetrics } from '../metrics'
import { GfsServer } from '../server'
import {
  createIdentityMigrationPool,
  readIdentityMigrationShape,
  startIdentityMigrationDiagnostic,
} from './identityMigrationDiagnostic'

const FLAG = 'users.is_administrator'
const GENERATION = 'users.admin_authority_generation'
const CHECK = 'users_admin_authority_generation_positive'

type Row = Record<string, unknown>

const flagRow = (override: Row = {}): Row => ({
  name: 'is_administrator',
  type_ok: true,
  not_null_ok: true,
  default_ok: true,
  select_ok: true,
  check_ok: false,
  ...override,
})
const generationRow = (override: Row = {}): Row => ({
  name: 'admin_authority_generation',
  type_ok: true,
  not_null_ok: true,
  default_ok: true,
  select_ok: true,
  check_ok: true,
  ...override,
})
const completeRows = (): Row[] => [flagRow(), generationRow()]
const dbOf = (rows: Row[]) => ({ query: async () => ({ rows }) })

describe('readIdentityMigrationShape', () => {
  it('neither column is ABSENT', async () => {
    await expect(readIdentityMigrationShape(dbOf([]))).resolves.toEqual({
      shape: 'ABSENT',
      missing: [FLAG, GENERATION],
    })
  })

  it('both columns with everything they need are COMPLETE', async () => {
    await expect(readIdentityMigrationShape(dbOf(completeRows()))).resolves.toEqual({
      shape: 'COMPLETE',
      missing: [],
    })
  })

  it.each([
    ['one column', [flagRow()], [GENERATION]],
    ['the other column', [generationRow()], [FLAG]],
    ['wrong type', [flagRow({ type_ok: false }), generationRow()], [`${FLAG}:type`]],
    ['nullable', [flagRow({ not_null_ok: false }), generationRow()], [`${FLAG}:not_null`]],
    ['wrong default', [flagRow(), generationRow({ default_ok: false })], [`${GENERATION}:default`]],
    ['missing privilege', [flagRow({ select_ok: false }), generationRow()], [`${FLAG}:select`]],
    ['missing CHECK', [flagRow(), generationRow({ check_ok: false })], [CHECK]],
  ])(
    'one column, wrong default, missing privilege and missing CHECK are each PARTIAL and named: %s',
    async (_name, rows, missing) => {
      await expect(readIdentityMigrationShape(dbOf(rows))).resolves.toEqual({
        shape: 'PARTIAL',
        missing,
      })
    }
  )
})

describe('identity migration diagnostic over time', () => {
  let rows: Row[]
  let failure: Error | undefined
  let hang: boolean
  let reads: number
  let release: Array<() => void>
  let stop: (() => void) | undefined
  let metrics: GfsMetrics
  const info = vi.fn()
  const warn = vi.fn()

  const db = {
    query: async () => {
      reads += 1
      if (hang) await new Promise<void>(resolve => release.push(resolve))
      if (failure) throw failure
      return { rows }
    },
  }
  const gauge = () => /^gfs_identity_schema_prepared (\d)$/m.exec(metrics.render())?.[1]
  const start = () => {
    stop = startIdentityMigrationDiagnostic({
      db,
      metrics,
      log: { info, warn },
      intervalMs: 1_000,
      timeoutMs: 100,
      failureLogIntervalMs: 10_000,
    })
  }
  const tick = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms)

  beforeEach(() => {
    vi.useFakeTimers()
    rows = []
    failure = undefined
    hang = false
    reads = 0
    release = []
    metrics = new GfsMetrics()
    info.mockReset()
    warn.mockReset()
  })
  afterEach(() => {
    stop?.()
    stop = undefined
    vi.useRealTimers()
  })

  it('is 0 before any read', () => {
    expect(gauge()).toBe('0')
  })

  it('reads at start and logs one line naming the shape and what is missing', async () => {
    rows = [flagRow()]
    start()
    await tick(0)
    expect(gauge()).toBe('0')
    expect(info.mock.calls).toEqual([
      [`[gfsc] identity_schema shape=PARTIAL missing=${GENERATION}`],
    ])
  })

  it('turns 1 when the migration runs and 0 when the shape changes, logging each change once', async () => {
    start()
    await tick(3_000)
    expect(gauge()).toBe('0')
    expect(info).toHaveBeenCalledTimes(1)

    rows = completeRows()
    await tick()
    expect(gauge()).toBe('1')
    await tick(3_000)
    expect(info).toHaveBeenCalledTimes(2)
    expect(info).toHaveBeenLastCalledWith('[gfsc] identity_schema shape=COMPLETE missing=none')

    rows = [flagRow({ select_ok: false }), generationRow()]
    await tick()
    expect(gauge()).toBe('0')
    expect(info).toHaveBeenCalledTimes(3)
    expect(warn).not.toHaveBeenCalled()
  })

  it('drops to 0 on a failed read and logs it throttled, without the error text', async () => {
    rows = completeRows()
    start()
    await tick(0)
    expect(gauge()).toBe('1')

    failure = Object.assign(new Error('SELECT secret FROM private-host'), { code: 'ECONNREFUSED' })
    await tick()
    expect(gauge()).toBe('0')
    await tick(5_000)
    expect(warn.mock.calls).toEqual([
      ['[gfsc] identity_schema_read_failed code=ECONNREFUSED suppressed=0'],
    ])
    await tick(5_000)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenLastCalledWith(
      '[gfsc] identity_schema_read_failed code=ECONNREFUSED suppressed=9'
    )

    failure = undefined
    await tick()
    expect(gauge()).toBe('1')
  })

  it('logs the shape again after a logged failure, so the log does not end on it', async () => {
    rows = completeRows()
    const line = '[gfsc] identity_schema shape=COMPLETE missing=none'
    const outage = async () => {
      failure = new Error('down')
      await tick()
      failure = undefined
      await tick()
    }
    start()
    await tick(0)
    await outage()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(info.mock.calls).toEqual([[line], [line]])
    await tick(3_000)
    expect(info).toHaveBeenCalledTimes(2)

    // A failure the throttle kept out of the log needs no line to close it.
    await outage()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(info).toHaveBeenCalledTimes(2)
  })

  it('does not log an error code that is not a plain code', async () => {
    failure = Object.assign(new Error('boom'), { code: 'host.internal:5432' })
    start()
    await tick(0)
    expect(warn.mock.calls).toEqual([
      ['[gfsc] identity_schema_read_failed code=unknown suppressed=0'],
    ])
  })

  it('drops to 0 when a read hangs and does not start another one over it', async () => {
    rows = completeRows()
    start()
    await tick(0)
    hang = true
    await tick()
    expect(reads).toBe(2)
    expect(gauge()).toBe('1')
    await tick(100)
    expect(gauge()).toBe('0')
    expect(warn.mock.calls).toEqual([
      ['[gfsc] identity_schema_read_failed code=timeout suppressed=0'],
    ])
    await tick(5_000)
    expect(reads).toBe(2)

    hang = false
    release.forEach(resolve => resolve())
    await tick()
    expect(reads).toBe(3)
    expect(gauge()).toBe('1')
  })

  it('stops reading, and ignores a read that finishes after the stop', async () => {
    rows = completeRows()
    hang = true
    start()
    await tick(0)
    stop!()
    hang = false
    release.forEach(resolve => resolve())
    await tick(5_000)
    expect(reads).toBe(1)
    expect(gauge()).toBe('0')
    expect(info).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('does not keep the process alive', () => {
    vi.useRealTimers()
    const unref = vi.fn()
    const spy = vi
      .spyOn(globalThis, 'setInterval')
      .mockReturnValue({ unref } as unknown as NodeJS.Timeout)
    try {
      start()
      expect(unref).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('a connect that is never answered', () => {
  it('ends, so that the next refresh connects again, and the pool can close', async () => {
    const sockets: net.Socket[] = []
    const silent = net.createServer(socket => {
      socket.on('error', () => undefined)
      sockets.push(socket)
    })
    await new Promise<void>(done => silent.listen(0, '127.0.0.1', done))
    const url = new URL('postgresql://localhost')
    url.hostname = '127.0.0.1'
    url.port = String((silent.address() as net.AddressInfo).port)
    url.username = 'reader'
    const pool = createIdentityMigrationPool(url.href, () => undefined, 200)
    const warn = vi.fn()
    const stop = startIdentityMigrationDiagnostic({
      db: pool,
      metrics: new GfsMetrics(),
      log: { info: vi.fn(), warn },
      intervalMs: 100,
      timeoutMs: 200,
      failureLogIntervalMs: 1,
    })
    try {
      await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(3), { timeout: 3_000 })
      expect(warn.mock.calls.length).toBeGreaterThanOrEqual(2)
      stop()
      await expect(
        Promise.race([
          pool.end().then(() => 'ended'),
          new Promise(done => setTimeout(() => done('still waiting'), 2_000)),
        ])
      ).resolves.toBe('ended')
    } finally {
      stop()
      sockets.forEach(socket => socket.destroy())
      silent.close()
    }
  })
})

describe('readiness does not depend on the identity schema', () => {
  const config = {
    port: 0,
    storageMountPath: '/drive',
    storageRole: 'reader',
    devMode: true,
  } as GfsConfig
  let server: GfsServer | undefined
  let stop: (() => void) | undefined

  afterEach(async () => {
    stop?.()
    await server?.stop()
  })

  const get = (port: number, path: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path }, res => {
          let text = ''
          res.on('data', chunk => (text += chunk))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
        })
        .on('error', reject)
    })

  async function serve(rows: Row[] | Error, probe: () => Promise<void>): Promise<number> {
    const metrics = new GfsMetrics()
    const info = vi.fn()
    const warn = vi.fn()
    server = new GfsServer(
      config,
      { isStorageMounted: async () => true, pingPermissionStore: probe },
      undefined,
      metrics
    )
    const port = await server.start()
    stop = startIdentityMigrationDiagnostic({
      db: {
        query: async () => {
          if (rows instanceof Error) throw rows
          return { rows }
        },
      },
      metrics,
      log: { info, warn },
    })
    // The diagnostic has finished its first read, one way or the other.
    await vi.waitFor(() => expect(info.mock.calls.length + warn.mock.calls.length).toBe(1))
    return port
  }

  it.each([
    ['ABSENT', [], 0],
    ['PARTIAL', [flagRow()], 0],
    ['COMPLETE', completeRows(), 1],
    ['unreadable', new Error('down'), 0],
  ])(
    'readyz stays 200 in every case while the current probe passes: %s',
    async (_name, rows, prepared) => {
      const port = await serve(rows, async () => {})
      expect((await get(port, '/metrics')).text).toContain(
        `\ngfs_identity_schema_prepared ${prepared}\n`
      )
      expect((await get(port, '/readyz')).status).toBe(200)
    }
  )

  it('readyz stays 503 when the current probe fails and the shape is COMPLETE', async () => {
    const port = await serve(completeRows(), async () => {
      throw new Error('store unreachable')
    })
    expect((await get(port, '/metrics')).text).toContain('\ngfs_identity_schema_prepared 1\n')
    expect((await get(port, '/readyz')).status).toBe(503)
  })
})
