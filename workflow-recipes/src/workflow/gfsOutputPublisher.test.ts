import { describe, expect, it, vi } from 'vitest'
import { emitLog } from '@clerum/workflow-runtime-core'
// gfs-controller source is imported so the fixtures come from the real producer of the
// response. At runtime these modules load only each other and Node built-ins, so CI needs
// none of gfs-controller's packages here; if that changes, the import fails with a visible error.
import { ok } from '../../../gfs-controller/src/api/envelope'
import { type GfsResource, toView } from '../../../gfs-controller/src/api/read'
import {
  GfsPublishCancelledError,
  outputsPublishedBefore,
  publishWorkflowOutputsToGfs,
} from './gfsOutputPublisher'

vi.mock('@clerum/workflow-runtime-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@clerum/workflow-runtime-core')>()),
  emitLog: vi.fn(),
}))

const PARENT_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** The 201 gfsc sends for a created file: its own envelope around its own resource view. */
function createdFile(resourceId: string, name = 'workflow-output-run-123.json') {
  const resource: GfsResource = {
    resourceId,
    drive: 'main',
    parentResourceId: PARENT_ID,
    name,
    kind: 'file',
    pathCache: `/reports/${name}`,
    version: 1,
    bytes: 128,
    blobKey: 'blob-1',
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-12-01T00:00:00.000Z',
  }
  const view = toView(resource)
  return {
    view,
    response: () => jsonResponse(ok(view), 201),
    expected: { drive: view.drive, gfsUri: view.gfsUri, name: view.name },
  }
}

const CREATED = createdFile('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')

function withoutField<T extends object>(view: T, field: keyof T): Partial<T> {
  const { [field]: _dropped, ...rest } = view
  return rest as Partial<T>
}

/** The 200 gfsc sends when it resolves a gfs:// target to the folder PARENT_ID. */
function resolvedParent(): Response {
  return jsonResponse(
    ok(
      toView({
        resourceId: PARENT_ID,
        drive: 'main',
        parentResourceId: null,
        name: 'some-folder',
        kind: 'directory',
        pathCache: '/some-folder',
        version: 1,
        bytes: 0,
        blobKey: null,
        contentSha256: null,
        deletedAt: null,
        updatedAt: '2026-12-01T00:00:00.000Z',
      })
    )
  )
}

describe('publishWorkflowOutputsToGfs', () => {
  it('creates a deterministic workflow output file under a resource-id target', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return CREATED.response()
    }) as unknown as typeof fetch

    const published = await publishWorkflowOutputsToGfs(
      { gfs: { publishTargets: [{ drive: 'main', target: PARENT_ID }] } },
      { workflowName: 'daily-report' },
      { summarize: { ok: true } },
      {
        env: {
          GFS_ACCESS_FILE: '/var/run/workflow/gfs',
          CLERUM_WORKFLOW_RUN_ID: 'run-123',
          CLERUM_GFSC_WRITER_BASE_URL: 'http://writer.local',
        },
        fetchFn,
        readFileFn: vi.fn(async () => 'runtime-access') as never,
      }
    )

    expect(published).toEqual([CREATED.expected])
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(`http://writer.local/v1/resources/${PARENT_ID}/children`)
    expect(calls[0].init?.method).toBe('POST')
    const body = JSON.parse(String(calls[0].init?.body)) as {
      name: string
      kind: string
      content: string
    }
    expect(body).toMatchObject({ name: 'workflow-output-run-123.json', kind: 'file' })
    expect(JSON.parse(body.content)).toEqual({
      workflowName: 'daily-report',
      workflowRunId: 'run-123',
      outputs: { summarize: { ok: true } },
    })
  })

  it('resolves gfs uri publish targets before creating the output file', async () => {
    const created = createdFile(
      'cccccccccccccccccccccccccccccccc',
      'workflow-output-daily-report.json'
    )
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(resolvedParent())
      .mockResolvedValueOnce(created.response())

    const published = await publishWorkflowOutputsToGfs(
      { gfs: { publishTargets: [{ drive: 'main', target: 'gfs://main/some-folder' }] } },
      { workflowName: 'daily-report' },
      { summarize: 'done' },
      {
        env: {
          GFS_ACCESS_FILE: '/var/run/workflow/gfs',
          CLERUM_GFSC_BASE_URL: 'http://reader.local',
          CLERUM_GFSC_WRITER_BASE_URL: 'http://writer.local',
        },
        fetchFn: fetchFn as unknown as typeof fetch,
        readFileFn: vi.fn(async () => 'runtime-access') as never,
      }
    )

    expect(published).toEqual([created.expected])
    expect(String(fetchFn.mock.calls[0][0])).toBe(
      'http://reader.local/v1/resolve?uri=gfs%3A%2F%2Fmain%2Fsome-folder'
    )
    expect(String(fetchFn.mock.calls[1][0])).toBe(
      `http://writer.local/v1/resources/${PARENT_ID}/children`
    )
  })

  describe('the files it reports as published', () => {
    const env = {
      GFS_ACCESS_FILE: '/var/run/workflow/gfs',
      CLERUM_WORKFLOW_RUN_ID: 'run-123',
      CLERUM_GFSC_WRITER_BASE_URL: 'http://writer.local',
    }

    async function publishTo(drives: string[], responses: Response[]) {
      const fetchFn = vi.fn(async () => {
        const next = responses.shift()
        if (!next) throw new Error('unexpected extra fetch')
        return next
      })
      vi.mocked(emitLog).mockClear()
      const published = await publishWorkflowOutputsToGfs(
        { gfs: { publishTargets: drives.map(drive => ({ drive, target: PARENT_ID })) } },
        { workflowName: 'daily-report' },
        { summarize: 'done' },
        {
          env,
          fetchFn: fetchFn as unknown as typeof fetch,
          readFileFn: vi.fn(async () => 'runtime-access') as never,
        }
      )
      return { published, fetchFn }
    }

    it('returns one entry per target, with the drive, gfsUri and name gfsc answered', async () => {
      const second = createdFile('cccccccccccccccccccccccccccccccc')

      const { published } = await publishTo(
        ['main', 'team'],
        [CREATED.response(), second.response()]
      )

      expect(published).toEqual([CREATED.expected, second.expected])
      expect(published[0]!.gfsUri).toBe('gfs://main/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
      expect(emitLog).not.toHaveBeenCalled()
    })

    // Robustness: no gfsc build answers a create with these shapes. They are
    // degraded on purpose, by hand or by removing one field from a real view.
    it.each([
      ['an empty body', () => new Response(null, { status: 201 })],
      ['a body that is not JSON', () => new Response('created', { status: 201 })],
      ['an envelope without the view', () => jsonResponse({ ok: true }, 201)],
      ['a view without drive', () => jsonResponse(ok(withoutField(CREATED.view, 'drive')), 201)],
      ['a view without name', () => jsonResponse(ok(withoutField(CREATED.view, 'name')), 201)],
      [
        'a view without gfsUri',
        () => jsonResponse({ ok: true, data: { drive: 'main', name: 'x' } }, 201),
      ],
    ])('keeps publishing after a 2xx with %s, and warns instead of failing', async (_case, odd) => {
      const last = createdFile('cccccccccccccccccccccccccccccccc')

      const { published, fetchFn } = await publishTo(
        ['main', 'team', 'main'],
        [CREATED.response(), odd(), last.response()]
      )

      expect(fetchFn).toHaveBeenCalledTimes(3)
      expect(published).toEqual([CREATED.expected, last.expected])
      expect(emitLog).toHaveBeenCalledTimes(1)
      expect(emitLog).toHaveBeenCalledWith(
        'warn',
        'GFS output published, but the response does not describe the file',
        { drive: 'team', status: 201 }
      )
    })

    describe('a later target that fails', () => {
      async function failingPublish(responses: Response[], isCancelled = () => false) {
        const fetchFn = vi.fn(async () => {
          const next = responses.shift()
          if (!next) throw new Error('unexpected extra fetch')
          return next
        })
        const error = await publishWorkflowOutputsToGfs(
          {
            gfs: { publishTargets: ['main', 'team'].map(drive => ({ drive, target: PARENT_ID })) },
          },
          { workflowName: 'daily-report' },
          { summarize: 'done' },
          {
            env,
            fetchFn: fetchFn as unknown as typeof fetch,
            readFileFn: vi.fn(async () => 'runtime-access') as never,
            sleepFn: vi.fn(async () => {}),
            isCancelled,
          }
        ).catch((err: unknown) => err)
        expect(fetchFn).toHaveBeenCalledTimes(2)
        return error
      }

      it('rethrows the same failure and keeps what the earlier target published', async () => {
        const error = await failingPublish([
          CREATED.response(),
          new Response('boom', { status: 500 }),
        ])

        expect(error).toBeInstanceOf(Error)
        expect(error).not.toBeInstanceOf(GfsPublishCancelledError)
        expect((error as Error).message).toBe('GFS output publish failed: HTTP 500 boom')
        expect(outputsPublishedBefore(error)).toEqual([CREATED.expected])
      })

      it('rethrows the same cancel and keeps what the earlier target published', async () => {
        const denied = new Response('{}', {
          status: 429,
          headers: { 'retry-after': '1', 'x-gfs-ratelimit-scope': 'agent_writes' },
        })

        const error = await failingPublish([CREATED.response(), denied], () => true)

        expect(error).toBeInstanceOf(GfsPublishCancelledError)
        expect((error as Error).message).toBe(new GfsPublishCancelledError().message)
        expect(outputsPublishedBefore(error)).toEqual([CREATED.expected])
      })

      it('keeps nothing when the first target already fails, and nothing for unrelated errors', async () => {
        const fetchFn = vi.fn(async () => new Response('denied', { status: 403 }))
        const error = await publishWorkflowOutputsToGfs(
          { gfs: { publishTargets: [{ drive: 'main', target: PARENT_ID }] } },
          { workflowName: 'daily-report' },
          {},
          {
            env,
            fetchFn: fetchFn as unknown as typeof fetch,
            readFileFn: vi.fn(async () => 'runtime-access') as never,
          }
        ).catch((err: unknown) => err)

        expect((error as Error).message).toMatch(/HTTP 403/)
        expect(outputsPublishedBefore(error)).toEqual([])
        expect(outputsPublishedBefore(new Error('unrelated'))).toEqual([])
        expect(outputsPublishedBefore('not an error')).toEqual([])
      })
    })

    it('returns no entries when the recipe declares no publish targets', async () => {
      const fetchFn = vi.fn()
      await expect(
        publishWorkflowOutputsToGfs(
          {},
          { workflowName: 'daily-report' },
          {},
          {
            env: {},
            fetchFn: fetchFn as unknown as typeof fetch,
          }
        )
      ).resolves.toEqual([])
      expect(fetchFn).not.toHaveBeenCalled()
    })
  })

  it('fails closed when a recipe declares publish targets without the mounted access file', async () => {
    await expect(
      publishWorkflowOutputsToGfs(
        { gfs: { publishTargets: [{ drive: 'main', target: PARENT_ID }] } },
        { workflowName: 'daily-report' },
        {},
        { env: {}, fetchFn: vi.fn() as unknown as typeof fetch }
      )
    ).rejects.toThrow(/GFS_ACCESS_FILE is required/)
  })

  it('fails closed when GFSC denies the write', async () => {
    await expect(
      publishWorkflowOutputsToGfs(
        { gfs: { publishTargets: [{ drive: 'main', target: PARENT_ID }] } },
        { workflowName: 'daily-report' },
        {},
        {
          env: { GFS_ACCESS_FILE: '/var/run/workflow/gfs' },
          fetchFn: vi.fn(
            async () => new Response('denied', { status: 403 })
          ) as unknown as typeof fetch,
          readFileFn: vi.fn(async () => 'runtime-access') as never,
        }
      )
    ).rejects.toThrow(/HTTP 403/)
  })

  describe('a 429 from the gfsc agent limiter', () => {
    const env = {
      GFS_ACCESS_FILE: '/var/run/workflow/gfs',
      CLERUM_WORKFLOW_RUN_ID: 'run-123',
      CLERUM_GFSC_WRITER_BASE_URL: 'http://writer.local',
    }

    function agentDenied(retryAfter: string, scope = 'agent_writes'): Response {
      return new Response(JSON.stringify({ error: { code: 'rate_limited', limit: scope } }), {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': retryAfter,
          'x-gfs-ratelimit-scope': scope,
        },
      })
    }

    async function publishWith(
      responses: Response[],
      opts: { target?: string; cancelDuringSleep?: boolean } = {}
    ) {
      const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
        const next = responses.shift()
        if (!next) throw new Error('unexpected extra fetch')
        return next
      })
      let cancelled = false
      const sleepFn = vi.fn(async (_ms: number) => {
        if (opts.cancelDuringSleep) cancelled = true
      })
      const published = publishWorkflowOutputsToGfs(
        { gfs: { publishTargets: [{ drive: 'main', target: opts.target ?? PARENT_ID }] } },
        { workflowName: 'daily-report' },
        { summarize: { ok: true } },
        {
          env: { ...env, CLERUM_GFSC_BASE_URL: 'http://reader.local' },
          fetchFn: fetchFn as unknown as typeof fetch,
          readFileFn: vi.fn(async () => 'runtime-access') as never,
          sleepFn,
          isCancelled: () => cancelled,
        }
      )
      return { published, fetchFn, sleepFn }
    }

    it('R1-L3: stops the wait and the retry within one second of a cancel', async () => {
      const { published, fetchFn, sleepFn } = await publishWith([agentDenied('7')], {
        cancelDuringSleep: true,
      })

      await expect(published).rejects.toBeInstanceOf(GfsPublishCancelledError)
      // Witness: the wait was entered. The cancel landed in its first second,
      // and the remaining six seconds were not waited.
      expect(sleepFn.mock.calls).toEqual([[1_000]])
      expect(fetchFn).toHaveBeenCalledTimes(1)
    })

    it('R1-L3: does not wait at all when the run is already cancelled at the 429', async () => {
      const denied = agentDenied('7')
      const cancel = vi.spyOn(denied.body!, 'cancel')
      const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => denied)
      const sleepFn = vi.fn(async (_ms: number) => {})
      const published = publishWorkflowOutputsToGfs(
        { gfs: { publishTargets: [{ drive: 'main', target: PARENT_ID }] } },
        { workflowName: 'daily-report' },
        { summarize: { ok: true } },
        {
          env: { ...env, CLERUM_GFSC_BASE_URL: 'http://reader.local' },
          fetchFn: fetchFn as unknown as typeof fetch,
          readFileFn: vi.fn(async () => 'runtime-access') as never,
          sleepFn,
          isCancelled: () => true,
        }
      )

      await expect(published).rejects.toBeInstanceOf(GfsPublishCancelledError)
      // Witness: the 429 was received and its body released.
      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(sleepFn).not.toHaveBeenCalled()
    })

    it('N5: retries a gfs:// resolve once on an agent_reads 429, then publishes', async () => {
      const { published, fetchFn, sleepFn } = await publishWith(
        [agentDenied('2', 'agent_reads'), resolvedParent(), CREATED.response()],
        { target: 'gfs://main/some-folder' }
      )

      await expect(published).resolves.toEqual([CREATED.expected])
      expect(sleepFn.mock.calls).toEqual([[1_000], [1_000]])
      expect(fetchFn.mock.calls.map(([url]) => String(url))).toEqual([
        'http://reader.local/v1/resolve?uri=gfs%3A%2F%2Fmain%2Fsome-folder',
        'http://reader.local/v1/resolve?uri=gfs%3A%2F%2Fmain%2Fsome-folder',
        `http://writer.local/v1/resources/${PARENT_ID}/children`,
      ])
    })

    it('N5: fails the resolve with its status after a second agent_reads 429', async () => {
      const { published, fetchFn } = await publishWith(
        [agentDenied('2', 'agent_reads'), agentDenied('2', 'agent_reads')],
        { target: 'gfs://main/some-folder' }
      )

      await expect(published).rejects.toThrow(/GFS output target resolve failed: HTTP 429/)
      expect(fetchFn).toHaveBeenCalledTimes(2)
    })

    it('N5: stops without the resolve retry when the run is cancelled during the wait', async () => {
      const { published, fetchFn, sleepFn } = await publishWith([agentDenied('2', 'agent_reads')], {
        target: 'gfs://main/some-folder',
        cancelDuringSleep: true,
      })

      await expect(published).rejects.toBeInstanceOf(GfsPublishCancelledError)
      // Witness: the resolve's wait was entered; the cancel ended it after one second.
      expect(sleepFn.mock.calls).toEqual([[1_000]])
      expect(fetchFn).toHaveBeenCalledTimes(1)
    })

    it('waits Retry-After and publishes on the one retry, sending the same request twice', async () => {
      const { published, fetchFn, sleepFn } = await publishWith([
        agentDenied('7'),
        CREATED.response(),
      ])

      await expect(published).resolves.toEqual([CREATED.expected])
      // The 7 s Retry-After is waited in full, one second at a time.
      expect(sleepFn.mock.calls).toEqual(Array.from({ length: 7 }, () => [1_000]))
      expect(fetchFn).toHaveBeenCalledTimes(2)
      const [first, second] = fetchFn.mock.calls
      expect(String(second![0])).toBe(String(first![0]))
      expect(String(first![0])).toBe(`http://writer.local/v1/resources/${PARENT_ID}/children`)
      expect(second![1]?.method).toBe('POST')
      expect(second![1]?.body).toBe(first![1]?.body)
      expect(second![1]?.headers).toEqual(first![1]?.headers)
    })

    it('cancels the denied response body before the retry, so its connection is released', async () => {
      const denied = agentDenied('7')
      const cancel = vi.spyOn(denied.body!, 'cancel')
      const { published, fetchFn } = await publishWith([denied, CREATED.response()])

      await expect(published).resolves.toEqual([CREATED.expected])
      // Witness: the retry happened, so the path that must cancel was taken.
      expect(fetchFn).toHaveBeenCalledTimes(2)
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(fetchFn.mock.invocationCallOrder[1]!)
    })

    it('fails with the status after a second 429, making exactly two requests', async () => {
      const { published, fetchFn, sleepFn } = await publishWith([
        agentDenied('3'),
        agentDenied('3'),
      ])

      await expect(published).rejects.toThrow(/GFS output publish failed: HTTP 429/)
      expect(fetchFn).toHaveBeenCalledTimes(2)
      expect(sleepFn.mock.calls).toEqual([[1_000], [1_000], [1_000]])
    })

    it('does not retry an upload-quota 429', async () => {
      const { published, fetchFn, sleepFn } = await publishWith([
        agentDenied('3', 'active_sessions_subject'),
      ])

      await expect(published).rejects.toThrow(/GFS output publish failed: HTTP 429/)
      // Witness: the one request was made and its 429 surfaced.
      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(sleepFn).not.toHaveBeenCalled()
    })

    it.each(['61', '0', '', '1.5', '3600'])(
      'does not retry when Retry-After is %j (outside 1..60 s)',
      async retryAfter => {
        const { published, fetchFn, sleepFn } = await publishWith([agentDenied(retryAfter)])

        await expect(published).rejects.toThrow(/GFS output publish failed: HTTP 429/)
        expect(fetchFn).toHaveBeenCalledTimes(1)
        expect(sleepFn).not.toHaveBeenCalled()
      }
    )
  })
})
