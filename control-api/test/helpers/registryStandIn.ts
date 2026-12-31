import jwt from 'jsonwebtoken'
import { randomUUID } from 'node:crypto'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

type Json = Record<string, unknown>
export type RegistryRequest = {
  method: string
  path: string
  headers: Record<string, string>
  body: unknown
}
type Deployment = {
  id: string
  keyId: string
  publicKey: string
  org: string
  designatedAdmin: string
  status: 'pending' | 'approved'
  claimToken?: string
  claimed: boolean
  secret?: string
}
type User = { sub: string; deployment: Deployment }
type Answer = [status: number, body?: unknown]

const refused = (status: number, error: string): Answer => [status, { error }]

/** What the HTTP client adds by itself, and so says nothing about the caller. */
const OF_THE_CLIENT = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'connection',
  'content-length',
  'host',
  'sec-fetch-mode',
  'user-agent',
])

/**
 * A Registry on 127.0.0.1, as far as control-api talks to one. It checks the
 * signature, the audience and the single use of what control-api signs, knows who
 * owns an organization, and gives the answers and refusals of the real one. Tokens
 * are numbered, so that a test can tell them apart.
 *
 * A call is named by its method and its path, for example `POST registry/entries`,
 * with `:id` in place of the id of a deployment.
 */
export class RegistryStandIn {
  readonly requests: RegistryRequest[] = []
  /** Runs when a call is done, before its answer. The client waits for it. */
  afterCall: (call: string) => Promise<void> = async () => {}
  /** Whether a registration is approved at once, or waits for an operator. */
  approvesAtOnce = true
  /** Ends every connection without an answer. */
  silent = false
  /** The next call with this name gets this answer, and does nothing else. */
  readonly answersOnce = new Map<string, Answer>()
  /** The rows of the catalog, by `name@version`. */
  readonly entries = new Map<string, Json & { name: string; version: string }>()

  private readonly deployments: Deployment[] = []
  private readonly machineTokens = new Map<string, Deployment>()
  private readonly userTokens = new Map<string, User>()
  /** The one key of an organization that is good for images. A new one ends it. */
  private readonly pullKeys = new Map<string, string>()
  private readonly owners = new Map<string, string>()
  private readonly usedIds = new Set<string>()
  private counter = 0
  private readonly server: Server = createServer((request, response) => {
    this.handle(request, response).catch(error => response.destroy(error as Error))
  })

  async start(): Promise<string> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }

  reset(): void {
    this.requests.length = 0
    this.afterCall = async () => {}
    this.approvesAtOnce = true
    this.silent = false
    this.answersOnce.clear()
    this.entries.clear()
    this.deployments.length = 0
    this.machineTokens.clear()
    this.userTokens.clear()
    this.pullKeys.clear()
    this.owners.clear()
    this.usedIds.clear()
    this.counter = 0
  }

  /** A deployment that has registered before, and has claimed its client or not. */
  deployed(from: {
    org: string
    publicKey: string
    designatedAdmin: string
    claimed: boolean
  }): Deployment {
    const deployment = this.register(from.org, from.publicKey, from.designatedAdmin, 'approved')
    if (from.claimed) {
      deployment.claimed = true
      deployment.secret = this.numbered('fixture-client-secret')
    }
    return deployment
  }

  /** An operator lets a registration in, and hands out the token for its claim. */
  approve(org: string): string {
    const deployment = this.deployments.find(one => one.org === org)!
    deployment.status = 'approved'
    return deployment.claimToken!
  }

  /** Every token of a user ends, as when the Registry removes them. */
  endUserTokens(): void {
    this.userTokens.clear()
  }

  /** The key for images of an organization ends, as when an operator revokes it. */
  endPullKey(org: string): void {
    this.pullKeys.delete(org)
  }

  private numbered(what: string): string {
    this.counter += 1
    return `${what}-${this.counter}`
  }

  private register(
    org: string,
    publicKey: string,
    designatedAdmin: string,
    status: Deployment['status']
  ): Deployment {
    const deployment: Deployment = {
      id: randomUUID(),
      keyId: randomUUID(),
      publicKey,
      org,
      designatedAdmin,
      status,
      claimToken: this.numbered('fixture-claim'),
      claimed: false,
    }
    this.deployments.push(deployment)
    return deployment
  }

  /** The `sub` of a token that this key has signed, or null. Each token is good once. */
  private subjectOf(token: string, publicKey: string, issuer?: string): string | null {
    try {
      const claims = jwt.verify(token, publicKey, {
        algorithms: ['RS256'],
        audience: 'registry-api',
        ...(issuer && { issuer }),
      }) as jwt.JwtPayload
      const { sub, jti, exp } = claims
      if (typeof sub !== 'string' || typeof jti !== 'string' || typeof exp !== 'number') return null
      if (this.usedIds.has(jti)) return null
      this.usedIds.add(jti)
      return sub
    } catch {
      return null
    }
  }

  private byKeyOf(token: string): Deployment | undefined {
    const kid = jwt.decode(token, { complete: true })?.header.kid
    return this.deployments.find(({ keyId }) => keyId === kid)
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const text = Buffer.concat(chunks).toString()
    const method = request.method ?? 'GET'
    const path = request.url ?? '/'
    const headers = Object.fromEntries(
      Object.entries(request.headers)
        .filter(([name]) => !OF_THE_CLIENT.has(name))
        .map(([name, value]) => [name, String(value)])
    )
    const body = headers['content-type'] === 'application/json' ? (JSON.parse(text) as Json) : text
    this.requests.push({ method, path, headers, body })

    const place = decodeURIComponent(new URL(path, 'http://fixture.invalid').pathname)
      .replace(/^\/(api\/v1\/)?/, '')
      .replace(/^(deployments\/)[0-9a-f-]{36}/, '$1:id')
    const call = `${method} registry/${place}`
    const [status, answer] = this.silent
      ? [0]
      : (this.takeAnswer(call) ?? this.answer(method, place, headers, body))
    await this.afterCall(call)
    if (status === 0) {
      response.destroy()
      return
    }
    const isText = typeof answer === 'string'
    response.writeHead(status, {
      'content-type': isText ? 'application/yaml' : 'application/json',
    })
    response.end(isText ? answer : answer === undefined ? undefined : JSON.stringify(answer))
  }

  private takeAnswer(call: string): Answer | undefined {
    const answer = this.answersOnce.get(call)
    this.answersOnce.delete(call)
    return answer
  }

  private answer(
    method: string,
    place: string,
    headers: Record<string, string>,
    body: unknown
  ): Answer {
    const input = (body ?? {}) as Json
    if (place === 'oauth/token') {
      const basic = Buffer.from(headers.authorization!.replace('Basic ', ''), 'base64').toString()
      const client = this.deployments.find(
        ({ id, secret }) => secret !== undefined && basic === `${id}:${secret}`
      )
      if (!client) return refused(401, 'invalid_client')
      const token = this.numbered('fixture-machine-token')
      this.machineTokens.set(token, client)
      return [200, { access_token: token, token_type: 'Bearer', expires_in: 3600 }]
    }
    if (place.startsWith('deployments')) {
      return this.answerDeployment(`${method} ${place}`, headers, input)
    }
    if (place === 'user/exchange') return this.exchange(String(input.voucher))

    // Without a token everybody can read what is public.
    if (method === 'GET' && place.startsWith('entries/') && !headers.authorization) {
      return this.answerEntry(method, place, input)
    }
    const token = headers.authorization?.replace('Bearer ', '') ?? ''
    const machine = this.machineTokens.get(token)
    const user = this.userTokens.get(token)
    const [ofKey] = [...this.pullKeys].find(([, key]) => key === token) ?? []
    if (place === 'whoami' && ofKey) {
      return [200, { type: 'machine', clientId: 'orgkey:id', orgName: ofKey, curator: false }]
    }
    if (!machine && !user) return refused(401, 'invalid_token')
    if (place === 'whoami' && machine) {
      const { id, org } = machine
      return [200, { type: 'machine', clientId: id, orgName: org, curator: false }]
    }
    if (place.startsWith('org/')) {
      return this.answerOrganization(method, place.split('/').slice(1), input, machine, user)
    }
    return this.answerEntry(method, place, input, (machine ?? user!.deployment).org)
  }

  private answerDeployment(call: string, headers: Record<string, string>, input: Json): Answer {
    if (call === 'POST deployments/register') {
      const publicKey = String(input.public_key_pem)
      const org = String(input.requested_org_name)
      const sub = this.subjectOf(String(input.pop), publicKey)
      if (sub === null) return refused(401, 'invalid_pop')
      if (this.deployments.some(one => one.org === org)) return refused(409, 'org_name_taken')
      const status = this.approvesAtOnce ? 'approved' : 'pending'
      const made = this.register(org, publicKey, sub, status)
      const told = { deployment_id: made.id, key_id: made.keyId, status }
      return status === 'pending'
        ? [202, told]
        : [201, { ...told, claim_token: made.claimToken, claim_expires_at: later() }]
    }
    const proof = headers.dpop ?? ''
    const deployment = this.byKeyOf(proof)
    if (!deployment || this.subjectOf(proof, deployment.publicKey) === null) {
      return refused(401, 'invalid_pop')
    }
    const { status, claimed } = deployment
    if (call === 'GET deployments/:id/status') return [200, { status, suspended: false, claimed }]
    if (call === 'POST deployments/:id/claim-token') {
      if (claimed) return refused(409, 'already_claimed')
      deployment.claimToken = this.numbered('fixture-claim')
      return [200, { claim_token: deployment.claimToken, claim_expires_at: later() }]
    }
    if (call !== 'POST deployments/claim') return refused(404, 'not_found')
    if (claimed) return refused(409, 'already_claimed')
    if (input.claim_token !== deployment.claimToken) return refused(401, 'invalid_claim_token')
    deployment.claimed = true
    deployment.secret = this.numbered('fixture-client-secret')
    return [
      200,
      { client_id: deployment.id, client_secret: deployment.secret, org: deployment.org },
    ]
  }

  private exchange(voucher: string): Answer {
    const deployment = this.byKeyOf(voucher)
    if (!deployment) return refused(403, 'deployment_suspended')
    const sub = this.subjectOf(voucher, deployment.publicKey, 'control-api')
    if (sub === null) return refused(401, 'invalid_voucher')
    // The administrator who has registered the deployment becomes its first owner.
    if (sub === deployment.designatedAdmin && !this.owners.has(deployment.org)) {
      this.owners.set(deployment.org, sub)
    }
    const token = this.numbered('fixture-user-token')
    this.userTokens.set(token, { sub, deployment })
    return [200, { token }]
  }

  private answerOrganization(
    method: string,
    [org, what, id]: string[],
    input: Json,
    machine: Deployment | undefined,
    user: User | undefined
  ): Answer {
    const allowed = machine
      ? machine.org === org
      : user!.deployment.org === org && this.owners.get(org!) === user!.sub
    if (!allowed) return refused(403, 'forbidden')
    if (method === 'DELETE' && id) return [204]
    if (what === 'registry-pull-credential') {
      if (!machine) return refused(403, 'forbidden')
      const key = this.numbered('fixture-pull-key')
      this.pullKeys.set(org!, key)
      return [201, { username: '_', key }]
    }
    if (what === 'keys') {
      if (method === 'GET') return [200, { keys: [] }]
      const { scopes = ['registry:read'] } = input
      return [201, { id: 'key', key: 'fixture-key', key_prefix: 'fix', scopes, expires_at: null }]
    }
    if (what === 'images') return [200, { repos: [] }]
    if (what === 'grants') {
      const grant = { id: 'grant', pluginName: input.pluginName, granteeOrg: input.granteeOrg }
      return [201, { created: true, grant }]
    }
    return refused(404, 'not_found')
  }

  private answerEntry(method: string, place: string, input: Json, org?: string): Answer {
    if (place === 'entries' && method === 'POST') {
      return [201, { ...input, version: '1.0.0', entry_type: input.entryType }]
    }
    const [, name, version, what] =
      /^entries\/((?:@[^/]+\/)?[^/]+)(?:\/versions\/([^/]+))?(?:\/([a-z-]+))?$/.exec(place) ?? []
    if (what === 'report-install') return [200, { acknowledged: true, stored: true }]
    const entry = this.entries.get(`${name}@${version}`)
    const isVisible = entry?.visibility === 'public' || entry?.name.startsWith(`@${org}/`)
    if (!entry || !isVisible) return refused(404, 'NOT_FOUND')
    if (what === 'artifacts') return [200, { uploaded: true, artifact_refs: {} }]
    if (what === 'bundle') return [200, 'content: fixture\n']
    if (what === 'digest') return [200, { digest: null }]
    if (what === 'credential-schema') {
      const meta = (entry.mcp_server_meta ?? entry.hook_meta) as Json | null
      return [200, meta?.credentialSchema ?? { required: false, authType: 'none', keys: [] }]
    }
    if (method === 'DELETE') return [200, { deleted: true }]
    return [200, { ...entry, ...(method === 'PUT' && input) }]
  }
}

const later = () => new Date(Date.now() + 6 * 3600 * 1000).toISOString()
