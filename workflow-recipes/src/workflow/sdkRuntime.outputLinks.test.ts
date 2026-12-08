import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseGfsResourceLink } from '@clerum/desktop-app-links'
import { emitLog } from '@clerum/workflow-runtime-core'
// gfs-controller source is imported so the fixtures come from the real producer of the
// response. At runtime these modules load only each other and Node built-ins, so CI needs
// none of gfs-controller's packages here; if that changes, the import fails with a visible error.
import { ok } from '../../../gfs-controller/src/api/envelope'
import { toView } from '../../../gfs-controller/src/api/read'
import { COORDINATOR_PROFILE_UI_ENV } from './gfsOutputLinks'
import { type RuntimeDependencies, runWorkflowRuntime } from './sdkRuntime'

vi.mock('@clerum/workflow-runtime-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@clerum/workflow-runtime-core')>()),
  emitLog: vi.fn(),
}))

const PARENT_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const CREATED_VIEW = toView({
  resourceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  drive: 'main',
  parentResourceId: PARENT_ID,
  name: 'workflow-output-run-456.json',
  kind: 'file',
  pathCache: '/reports/workflow-output-run-456.json',
  version: 1,
  bytes: 64,
  blobKey: 'blob-1',
  contentSha256: null,
  deletedAt: null,
  updatedAt: '2026-12-01T00:00:00.000Z',
})
const PUBLISHED = {
  drive: CREATED_VIEW.drive,
  gfsUri: CREATED_VIEW.gfsUri,
  name: CREATED_VIEW.name,
}
const PROFILE_UI_PORT = 3001
const LOOPBACK_PROFILE_UI = `http://127.0.0.1:${PROFILE_UI_PORT}`
const PUBLISHED_LOG = 'Workflow outputs published to EvenDrive'
const LOCAL_ONLY_WARNING = {
  message: 'Ignoring the profile-ui base: it is local-only and the loopback flag is off',
  context: {
    variable: COORDINATOR_PROFILE_UI_ENV.baseUrl,
    flag: COORDINATOR_PROFILE_UI_ENV.allowLoopback,
  },
}

function buildDeps(drives: string[] = ['main']): RuntimeDependencies {
  return {
    config: { workflowName: 'publish-recipe', wrcUrl: 'http://wrc.example', tokenProvider: {} },
    spec: {
      namespace: 'sandbox-recipes',
      name: 'publish-recipe',
      steps: [{ id: 'publish' }],
      gfs: { publishTargets: drives.map(drive => ({ drive, target: PARENT_ID })) },
    },
    coordinator: {
      injectSignal: vi.fn(),
      resolveOrder: vi.fn((steps: unknown[]) => steps),
      runWorkflow: vi.fn().mockResolvedValue({ publish: { ok: true } }),
    },
    status: {
      getWorkflowStatus: vi.fn().mockResolvedValue({ workflowPhase: 'pending', steps: [] }),
      reportWorkflowStatus: vi.fn().mockResolvedValue(undefined),
      reportStepStatus: vi.fn().mockResolvedValue(undefined),
    },
    signals: {
      pollSignals: vi.fn().mockReturnValue(vi.fn()),
      hasSignal: vi.fn().mockReturnValue(false),
    },
    mcpHost: { healthCheck: vi.fn().mockResolvedValue({ status: 'unhealthy' }) },
    mcpHostReadyAttempts: 1,
    mcpHostReadyDelayMs: 0,
  } as unknown as RuntimeDependencies
}

let tmp: string

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'wrc-gfs-links-'))
  const accessFile = join(tmp, 'access')
  await writeFile(accessFile, 'runtime-access')
  vi.stubEnv('GFS_ACCESS_FILE', accessFile)
  vi.stubEnv('CLERUM_WORKFLOW_RUN_ID', 'run-456')
  vi.stubEnv(COORDINATOR_PROFILE_UI_ENV.baseUrl, undefined)
  vi.stubEnv(COORDINATOR_PROFILE_UI_ENV.allowLoopback, undefined)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(ok(CREATED_VIEW)), { status: 201 }))
  )
  vi.mocked(emitLog).mockClear()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(tmp, { recursive: true, force: true })
})

/** Runs a recipe that publishes one output and returns what the coordinator logged about it. */
async function publishedLog(env: { base?: string; flag?: string } = {}) {
  if (env.base !== undefined) vi.stubEnv(COORDINATOR_PROFILE_UI_ENV.baseUrl, env.base)
  if (env.flag !== undefined) vi.stubEnv(COORDINATOR_PROFILE_UI_ENV.allowLoopback, env.flag)
  const deps = buildDeps()

  const result = await runWorkflowRuntime(deps)

  expect(result).toMatchObject({ exitCode: 0, workflowPhase: 'completed' })
  const infos = vi.mocked(emitLog).mock.calls.filter(([, message]) => message === PUBLISHED_LOG)
  expect(infos).toHaveLength(1)
  expect(infos[0]![0]).toBe('info')
  const warnings = vi
    .mocked(emitLog)
    .mock.calls.filter(([level]) => level === 'warn')
    .map(([, message, context]) => ({ message, context }))
  return { outputs: (infos[0]![2] as { outputs: unknown[] }).outputs, warnings }
}

describe('coordinator log of the outputs it published', () => {
  it('logs drive, gfsUri and name without webLink when the coordinator has no base', async () => {
    const { outputs, warnings } = await publishedLog()

    expect(outputs).toEqual([PUBLISHED])
    expect(warnings).toEqual([])
  })

  it('adds the webLink built from a public base, which opens the same resource', async () => {
    const { outputs, warnings } = await publishedLog({ base: 'https://profile.example.com' })

    expect(outputs).toHaveLength(1)
    const [entry] = outputs as Array<typeof PUBLISHED & { webLink?: string }>
    expect(entry).toMatchObject(PUBLISHED)
    expect(entry!.webLink).toMatch(/^https:\/\/profile\.example\.com\//)
    expect(parseGfsResourceLink(entry!.webLink!)).toEqual({ uri: PUBLISHED.gfsUri })
    expect(warnings).toEqual([])
  })

  it('treats a loopback base without the flag as unconfigured: no webLink, one warning', async () => {
    const { outputs, warnings } = await publishedLog({ base: LOOPBACK_PROFILE_UI })

    expect(outputs).toEqual([PUBLISHED])
    expect(warnings).toEqual([LOCAL_ONLY_WARNING])
  })

  it('emits the loopback webLink when the flag is exactly "true"', async () => {
    const { outputs, warnings } = await publishedLog({ base: LOOPBACK_PROFILE_UI, flag: 'true' })

    const [entry] = outputs as Array<typeof PUBLISHED & { webLink?: string }>
    expect(entry!.webLink?.startsWith(`${LOOPBACK_PROFILE_UI}/`)).toBe(true)
    expect(parseGfsResourceLink(entry!.webLink!)).toEqual({ uri: PUBLISHED.gfsUri })
    expect(warnings).toEqual([])
  })

  it.each(['TRUE', '1', 'yes', ' true'])(
    'keeps the loopback base off with the flag %j',
    async flag => {
      const { outputs, warnings } = await publishedLog({ base: LOOPBACK_PROFILE_UI, flag })

      expect(outputs).toEqual([PUBLISHED])
      expect(warnings).toEqual([LOCAL_ONLY_WARNING])
    }
  )

  describe.each(['http://wiki.localhost', 'http://0.0.0.0:3001', 'http://[::1]:3001'])(
    'with the other local-only host %s',
    base => {
      it('refuses it like loopback: no webLink, the local-only warning', async () => {
        const { outputs, warnings } = await publishedLog({ base })

        expect(outputs).toEqual([PUBLISHED])
        expect(warnings).toEqual([LOCAL_ONLY_WARNING])
      })

      it('emits its webLink when the flag is exactly "true"', async () => {
        const { outputs, warnings } = await publishedLog({ base, flag: 'true' })

        const [entry] = outputs as Array<typeof PUBLISHED & { webLink?: string }>
        expect(entry!.webLink?.startsWith(`${base}/`)).toBe(true)
        expect(parseGfsResourceLink(entry!.webLink!)).toEqual({ uri: PUBLISHED.gfsUri })
        expect(warnings).toEqual([])
      })
    }
  )

  it('ignores an invalid base with a warning that does not echo the value', async () => {
    const { outputs, warnings } = await publishedLog({
      base: 'https://user:secret@profile.example.com',
    })

    expect(outputs).toEqual([PUBLISHED])
    expect(warnings).toEqual([
      {
        message: 'Ignoring the profile-ui base: it is not an http(s) origin',
        context: { variable: COORDINATOR_PROFILE_UI_ENV.baseUrl },
      },
    ])
    expect(JSON.stringify(vi.mocked(emitLog).mock.calls)).not.toContain('secret')
  })

  it('logs nothing about published outputs when the recipe publishes none', async () => {
    const deps = buildDeps()
    ;(deps.spec as { gfs?: unknown }).gfs = undefined

    const result = await runWorkflowRuntime(deps)

    expect(result).toMatchObject({ exitCode: 0, workflowPhase: 'completed' })
    expect(deps.status.reportWorkflowStatus).toHaveBeenCalledWith('completed', expect.any(Object))
    expect(vi.mocked(emitLog).mock.calls.some(([, message]) => message === PUBLISHED_LOG)).toBe(
      false
    )
  })

  describe('when a later target fails after an earlier one was published', () => {
    function stubFetch(responses: Response[]) {
      const fetchFn = vi.fn(async () => {
        const next = responses.shift()
        if (!next) throw new Error('unexpected extra fetch')
        return next
      })
      vi.stubGlobal('fetch', fetchFn)
      return fetchFn
    }

    function publishedInfoOrder(): number {
      const index = vi
        .mocked(emitLog)
        .mock.calls.findIndex(([level, message]) => level === 'info' && message === PUBLISHED_LOG)
      expect(index).toBeGreaterThanOrEqual(0)
      return vi.mocked(emitLog).mock.invocationCallOrder[index]!
    }

    function reportOrder(deps: RuntimeDependencies, phase: string): number {
      const report = vi.mocked(deps.status.reportWorkflowStatus)
      const index = report.mock.calls.findIndex(([reported]) => reported === phase)
      expect(index).toBeGreaterThanOrEqual(0)
      return report.mock.invocationCallOrder[index]!
    }

    it('logs the published file, with its webLink, before reporting the run failed', async () => {
      vi.stubEnv(COORDINATOR_PROFILE_UI_ENV.baseUrl, 'https://profile.example.com')
      const fetchFn = stubFetch([
        new Response(JSON.stringify(ok(CREATED_VIEW)), { status: 201 }),
        new Response('boom', { status: 500 }),
      ])
      const deps = buildDeps(['main', 'team'])

      const result = await runWorkflowRuntime(deps)

      expect(result).toMatchObject({ exitCode: 1, workflowPhase: 'failed' })
      expect(result.failureReason).toBe('GFS output publish failed: HTTP 500 boom')
      expect(fetchFn).toHaveBeenCalledTimes(2)
      const infos = vi.mocked(emitLog).mock.calls.filter(([, message]) => message === PUBLISHED_LOG)
      expect(infos).toHaveLength(1)
      const [entry] = (infos[0]![2] as { outputs: Array<typeof PUBLISHED & { webLink?: string }> })
        .outputs
      expect(entry).toMatchObject(PUBLISHED)
      expect(parseGfsResourceLink(entry!.webLink!)).toEqual({ uri: PUBLISHED.gfsUri })
      expect(publishedInfoOrder()).toBeLessThan(reportOrder(deps, 'failed'))
      expect(deps.status.reportWorkflowStatus).toHaveBeenCalledWith(
        'failed',
        expect.objectContaining({ failureReason: 'GFS output publish failed: HTTP 500 boom' })
      )
    })

    it('logs the published file before reporting the run cancelled during a 429 wait', async () => {
      const fetchFn = stubFetch([
        new Response(JSON.stringify(ok(CREATED_VIEW)), { status: 201 }),
        new Response('{}', {
          status: 429,
          headers: { 'retry-after': '1', 'x-gfs-ratelimit-scope': 'agent_writes' },
        }),
      ])
      const deps = buildDeps(['main', 'team'])
      // Not cancelled when the steps finish; cancelled by the 429 wait.
      vi.mocked(deps.signals.hasSignal).mockReturnValueOnce(false).mockReturnValue(true)

      const result = await runWorkflowRuntime(deps)

      expect(result).toMatchObject({ exitCode: 1, workflowPhase: 'cancelled' })
      expect(fetchFn).toHaveBeenCalledTimes(2)
      const infos = vi.mocked(emitLog).mock.calls.filter(([, message]) => message === PUBLISHED_LOG)
      expect(infos).toHaveLength(1)
      expect((infos[0]![2] as { outputs: unknown[] }).outputs).toEqual([PUBLISHED])
      expect(publishedInfoOrder()).toBeLessThan(reportOrder(deps, 'cancelled'))
    })

    it('logs nothing about published outputs when the first target already fails', async () => {
      stubFetch([new Response('denied', { status: 403 })])

      const result = await runWorkflowRuntime(buildDeps(['main', 'team']))

      expect(result).toMatchObject({ exitCode: 1, workflowPhase: 'failed' })
      expect(vi.mocked(emitLog).mock.calls.some(([, message]) => message === PUBLISHED_LOG)).toBe(
        false
      )
    })
  })
})
