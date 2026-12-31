import express from 'express'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

type Onboarding = Record<string, string>

const FIELDS = ['appName', 'controlUiBaseUrl', 'email', 'expiresAt', 'issuedAt', 'onboardingUuid']
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const isComplete = (body: Onboarding) =>
  JSON.stringify(Object.keys(body).sort()) === JSON.stringify(FIELDS) &&
  UUID_RE.test(body.onboardingUuid!) &&
  !Number.isNaN(Date.parse(body.issuedAt!)) &&
  !Number.isNaN(Date.parse(body.expiresAt!)) &&
  !/[?#]/.test(body.controlUiBaseUrl!)

/**
 * Stands for the member registration service, over HTTP and with the answers of its
 * contract. It registers an id once, and takes it again only with the same values. An
 * address is the same one in other capitals and with outer spaces.
 */
export async function createOnboardingMailService() {
  const registrations = new Map<string, string>()
  let requests: Onboarding[] = []
  let delivered: Onboarding[] = []
  let tokens: string[] = []
  let refusal: { status: number; error: string } | null = null
  let problem: 'delivery' | 'answer' | 'older' | null = null
  let more: string | undefined
  let wait: { reached: () => void; released: Promise<void> } | null = null

  const app = express()
  app.use(express.json())
  app.post('/api/v1/control-admin-onboardings/onboardings', async (req, res, next) => {
    const onboarding = req.body as Onboarding
    requests.push(onboarding)
    tokens.push(String(req.headers.authorization))
    if (wait) {
      wait.reached()
      await wait.released
    }
    const answer = (status: number, body: object) =>
      res.status(status).json(more === undefined ? body : { ...body, message: more })

    if (problem === 'older') return next()
    if (refusal) return answer(refusal.status, { error: refusal.error })
    if (!isComplete(onboarding)) return answer(400, { error: `${FIELDS.join(', ')} are required` })
    const same = { ...onboarding, email: onboarding.email!.trim().toLowerCase() }
    const data = JSON.stringify(FIELDS.map(field => same[field as keyof typeof same]))
    const known = registrations.get(onboarding.onboardingUuid!)
    if (known !== undefined && known !== data) return answer(409, { error: 'onboarding_conflict' })
    registrations.set(onboarding.onboardingUuid!, data)
    if (problem === 'delivery') return answer(500, { error: 'Internal Server Error' })
    delivered.push(onboarding)
    if (problem === 'answer') return res.destroy()
    return answer(200, { sent: true, registered: true })
  })
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not Found', message: more })
  })

  const server: Server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  const recover = () => {
    refusal = null
    problem = null
    more = undefined
  }

  return {
    baseUrl: `http://127.0.0.1:${port}/api/v1`,
    /** Every request for this mail, whatever came of it. */
    get requests() {
      return requests
    },
    /** What the mails that went out were made of. */
    get delivered() {
      return delivered
    },
    get tokens() {
      return tokens
    },
    registered: () => registrations.size,
    refuse: (status: number, error: string) => {
      refusal = { status, error }
    },
    /** The id is registered, and the mail does not go out. */
    failDelivery: () => {
      problem = 'delivery'
    },
    /** The mail goes out, and the connection ends without an answer. */
    loseAnswer: () => {
      problem = 'answer'
    },
    /** A release from before this mail. */
    beOlder: () => {
      problem = 'older'
    },
    /** Adds a text to every answer. */
    alsoSay: (text: string) => {
      more = text
    },
    recover,
    /** Holds the requests from now on, until `release`. */
    hold() {
      let reached!: () => void
      let release!: () => void
      const arrival = new Promise<void>(resolve => {
        reached = resolve
      })
      const released = new Promise<void>(resolve => {
        release = resolve
      })
      wait = { reached, released }
      return { arrival, release }
    },
    reset() {
      registrations.clear()
      requests = []
      delivered = []
      tokens = []
      wait = null
      recover()
    },
    close: () =>
      new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

export type OnboardingMailService = Awaited<ReturnType<typeof createOnboardingMailService>>
