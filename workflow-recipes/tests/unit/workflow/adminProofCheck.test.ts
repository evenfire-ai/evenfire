import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as k8s from '@kubernetes/client-node'
import { SignJWT, exportSPKI, generateKeyPair } from 'jose'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { type RequestListener, type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type AdminProofAnswer, createAdminProofCheck } from '../../../src/workflow/adminProofCheck'
import { createWorkflowEndpointHandlers } from '../../../src/workflow/restEndpoints'
import {
  type AuthenticatedRequest,
  initializeControlApiPublicKey,
  initializePublicKey,
  verifyIncomingToken,
} from '../../../src/workflow/workflowAuth'

// The loggers are silent in tests unless a level is set when they are made.
vi.hoisted(() => vi.stubEnv('LOG_LEVEL', 'info'))

// What control-api puts into its tokens, see the suite
// identity.adminWrites.workflows.realPostgres in control-api.
const ADMIN = '00000000-0000-4000-8000-000000000001'
const DELEGATION = {
  sub: `admin:${ADMIN}`,
  recipeName: 'report-run',
  recipeNamespace: 'sandbox-recipes',
  runId: '00000000-0000-4000-8000-00000000000e',
  artifactName: 'report.pdf',
  scopes: ['admin:artifact_delete'],
  jti: '00000000-0000-4000-8000-000000000002',
}
const PROOF = {
  kind: 'canonical_admin',
  userId: ADMIN,
  generation: '1',
  jti: '00000000-0000-4000-8000-000000000003',
  exp: 4_102_444_800,
  iat: 1_767_225_600,
}

type Claims = AuthenticatedRequest['tokenClaims']
type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey']
let keys: Record<'control-api' | 'clerum-wrc', SigningKey>

beforeAll(async () => {
  const [controlApi, own] = [await generateKeyPair('RS256'), await generateKeyPair('RS256')]
  keys = { 'control-api': controlApi.privateKey, 'clerum-wrc': own.privateKey }
  await initializeControlApiPublicKey(await exportSPKI(controlApi.publicKey))
  await initializePublicKey(await exportSPKI(own.publicKey))
})

const sign = (claims: object, issuer: keyof typeof keys = 'control-api') =>
  new SignJWT({ ...claims })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(issuer)
    .setAudience('clerum-wrc')
    .setIssuedAt()
    .setExpirationTime('60s')
    .sign(keys[issuer])

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('the delegation of an administrator', () => {
  const { jti: _jti, ...known } = DELEGATION
  const asBefore = { ...known, aud: 'clerum-wrc', iss: 'control-api' }

  it('is kept when it has a proof that control-api can check again', async () => {
    const token = await sign({ ...DELEGATION, adminProof: PROOF })
    expect(await verifyIncomingToken(token)).toStrictEqual({ ...asBefore, adminDelegation: token })
  })

  it('without a proof has exactly the claims of before', async () => {
    expect(await verifyIncomingToken(await sign(DELEGATION))).toStrictEqual(asBefore)
  })

  it('is also kept when its proof cannot be read, so that control-api refuses it', async () => {
    const token = await sign({ ...DELEGATION, adminProof: null })
    expect((await verifyIncomingToken(token)).adminDelegation).toBe(token)
  })

  it('is only one when control-api has signed it', async () => {
    const token = await sign({ ...DELEGATION, adminProof: PROOF }, 'clerum-wrc')
    expect(await verifyIncomingToken(token)).toStrictEqual({ ...asBefore, iss: 'clerum-wrc' })
  })
})

describe('the question to control-api', () => {
  const HMAC = 'fixture-internal-control-key'
  let server: Server | undefined
  let output = ''

  beforeEach(() => {
    vi.stubEnv('INTERNAL_CONTROL_JWT_WRC_HMAC_SECRET', HMAC)
    output = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(text => {
      output += String(text)
      return true
    })
  })
  afterEach(async () => {
    server?.closeAllConnections()
    await new Promise(resolve => (server ? server.close(resolve) : resolve(undefined)))
    server = undefined
  })

  /** Asks a control-api that answers with `listener`. */
  async function ask(listener: RequestListener, timeoutMs?: number): Promise<AdminProofAnswer> {
    server = createServer(listener).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    return createAdminProofCheck({ baseUrl: `http://127.0.0.1:${port}/`, timeoutMs })(
      'fixture-delegation'
    )
  }
  const answering =
    (status: number, body: string): RequestListener =>
    (_req, res) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(body)

  it('sends the token itself, signed as workflow-recipes', async () => {
    let asked: unknown
    const answer = await ask((req, res) => {
      let body = ''
      req.on('data', chunk => (body += chunk))
      req.on('end', () => {
        asked = { method: req.method, url: req.url, body: JSON.parse(body) }
        const [head, claims, signature] = String(req.headers.authorization)
          .replace('Bearer ', '')
          .split('.')
        const expected = createHmac('sha256', HMAC).update(`${head}.${claims}`).digest('base64url')
        const { iss, sub, aud } = JSON.parse(Buffer.from(claims!, 'base64url').toString())
        expect({ iss, sub, aud, signature }).toEqual({
          iss: 'wrc',
          sub: 'wrc-provisioner',
          aud: 'control-api',
          signature: expected,
        })
        answering(200, '{"current":true}')(req, res)
      })
    })
    expect(answer).toBe('current')
    expect(asked).toEqual({
      method: 'POST',
      url: '/api/v1/internal/admin-proof/check',
      body: { delegationToken: 'fixture-delegation' },
    })
    expect(output).toBe('')
  })

  it('knows a refusal', async () => {
    expect(await ask(answering(200, '{"current":false}'))).toBe('refused')
  })

  it.each<[string, RequestListener]>([
    ['with an error', answering(503, '{"error":"authority_unverifiable"}')],
    ['with an error that looks like an answer', answering(500, '{"current":true}')],
    ['with a refusal that looks like an answer', answering(403, '{"current":true}')],
    ['with another success that looks like an answer', answering(201, '{"current":true}')],
    ['as an older control-api', answering(404, '{"error":"Not found"}')],
    ['with something else', answering(200, '{"current":"true"}')],
    ['with nothing', answering(200, 'null')],
    ['with no JSON', answering(200, 'current')],
    ['by closing the connection', (_req, res) => res.destroy()],
    ['too late', () => {}],
    ['with a beginning only', (_req, res) => res.writeHead(200).write('{"current":')],
  ])('has no answer when control-api answers %s', async (_how, listener) => {
    expect(await ask(listener, 200)).toBe('unknown')
    expect(output).toContain('Could not ask control-api')
    expect(output).not.toContain('fixture-delegation')
    expect(output).not.toContain(HMAC)
  })

  it('has no answer when it cannot be signed', async () => {
    vi.stubEnv('INTERNAL_CONTROL_JWT_WRC_HMAC_SECRET', '')
    expect(await ask(answering(200, '{"current":true}'))).toBe('unknown')
  })

  it('waits for a few seconds only', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    await ask(answering(200, '{"current":true}'))
    expect(timeout).toHaveBeenCalledWith(3_000)
  })
})

describe('the storage of a recipe', () => {
  /** What was asked and requested, in order. */
  let steps: string[]
  /** The answers of control-api. The last one stays. */
  let answers: AdminProofAnswer[]
  let storage: (url: string) => Response
  let patch: ReturnType<typeof vi.fn>
  let handlers: ReturnType<typeof createWorkflowEndpointHandlers>

  beforeEach(() => {
    steps = []
    answers = ['current']
    storage = () => new Response(null, { status: 204 })
    patch = vi.fn().mockResolvedValue({})
    vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    vi.stubGlobal('fetch', async (url: string, { method }: RequestInit) => {
      const place = url.includes('artifact-reader') ? 'reader' : 'mcp-host'
      steps.push(`${method} ${place}${/\/artifacts(.*)$/.exec(url)![1]}`)
      return storage(url)
    })
    const file = (name: string, path: string) => ({ name, path, format: 'pdf', sizeBytes: 1 })
    const api = {
      getNamespacedCustomObject: vi.fn().mockResolvedValue({
        metadata: {
          name: DELEGATION.recipeName,
          labels: { 'clerum.io/workflow-run-id': DELEGATION.runId },
        },
        // With an instruction, files outside of /output belong to the mcp-host.
        spec: { steps: [{ id: 'agent', instruction: 'write a report' }] },
        status: {
          artifacts: [
            file('report.pdf', '/output/report.pdf'),
            file('second.pdf', '/output/second.pdf'),
            file('legacy.pdf', '/artifacts/legacy.pdf'),
          ],
        },
      }),
      patchNamespacedCustomObjectStatus: patch,
    } as unknown as k8s.CustomObjectsApi
    const signs = vi.fn().mockResolvedValue('fixture-storage-token')
    handlers = createWorkflowEndpointHandlers(
      api,
      'sandbox-recipes',
      { signWrcArtifactToken: signs, signWrcArtifactDeleteToken: signs } as never,
      {
        checkAdminProof: async token => {
          expect(token).toBe('fixture-delegation')
          steps.push('asks')
          return answers.length > 1 ? answers.shift()! : answers[0]!
        },
      }
    )
  })

  const claims = (scope: string, more: Partial<Claims> = {}): Claims => {
    const { jti: _jti, ...known } = DELEGATION
    return {
      ...known,
      aud: 'clerum-wrc',
      iss: 'control-api',
      scopes: [scope],
      adminDelegation: 'fixture-delegation',
      ...more,
    }
  }
  const { recipeName, artifactName } = DELEGATION
  const CALLS = {
    'a file is loaded': (more?: Partial<Claims>) =>
      handlers.getArtifact(recipeName, artifactName, claims('admin:artifact_read', more)),
    'a file is deleted': (more?: Partial<Claims>) =>
      handlers.deleteArtifactFile(recipeName, artifactName, claims('admin:artifact_delete', more)),
    'all files are deleted': (more?: Partial<Claims>) =>
      handlers.deleteArtifact(recipeName, claims('admin:artifact_delete', more)),
  }
  type CallName = keyof typeof CALLS
  const REQUESTS: Record<CallName, string[]> = {
    'a file is loaded': ['GET reader/report.pdf'],
    'a file is deleted': ['DELETE reader/report.pdf'],
    'all files are deleted': ['DELETE reader', 'DELETE mcp-host'],
  }
  const NAMES = Object.keys(CALLS) as CallName[]
  const STOPS: [AdminProofAnswer, number, string][] = [
    ['refused', 403, 'admin_proof_stale'],
    ['unknown', 503, 'admin_proof_unverifiable'],
  ]
  /** Of a deletion the answer names what is gone. */
  const stop = (status: number, error: string, deleted?: string[]) => ({
    status,
    body: { error, message: expect.any(String), ...(deleted ? { deleted } : {}) },
  })

  beforeEach(() => {
    storage = url =>
      url.endsWith('/report.pdf')
        ? new Response('content', { status: 200 })
        : new Response(null, { status: 204 })
  })

  it.each(NAMES)('is asked for right after the question: %s', async name => {
    expect((await CALLS[name]()).status).toBe(name === 'a file is loaded' ? 200 : 204)
    expect(steps).toEqual(REQUESTS[name].flatMap(request => ['asks', request]))
  })

  it.each(NAMES)('is asked for without a question for a token without a proof: %s', async name => {
    answers = ['refused']
    const { status } = await CALLS[name]({ adminDelegation: undefined })
    expect(status).toBe(name === 'a file is loaded' ? 200 : 204)
    expect(steps).toEqual(REQUESTS[name])
  })

  describe.each(STOPS)('when the answer is %s', (answer, status, error) => {
    it.each(NAMES)('is left alone: %s', async name => {
      answers = [answer]
      expect(await CALLS[name]()).toEqual(
        stop(status, error, name === 'a file is loaded' ? undefined : [])
      )
      expect(steps).toEqual(['asks'])
      expect(patch).not.toHaveBeenCalled()
    })

    it('keeps the files of the second place, and those of the first are named', async () => {
      answers = ['current', answer]
      expect(await CALLS['all files are deleted']()).toEqual(
        stop(status, error, ['report.pdf', 'second.pdf'])
      )
      expect(steps).toEqual(['asks', 'DELETE reader', 'asks'])
      expect(patch).not.toHaveBeenCalled()
    })

    it('is not asked for once more', async () => {
      vi.useFakeTimers()
      answers = ['current', answer]
      storage = () => new Response('{}', { status: 404 })
      const loaded = CALLS['a file is loaded']()
      await vi.runAllTimersAsync()
      expect(await loaded).toEqual(stop(status, error))
      expect(steps).toEqual(['asks', 'GET reader/report.pdf', 'asks'])
    })
  })
})
