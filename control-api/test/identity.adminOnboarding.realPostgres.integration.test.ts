import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import {
  type Administrator,
  type Answer,
  type DesignationDeployments,
  type Row,
  createDesignationDeployments,
} from './helpers/designationDeployment.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import {
  type OnboardingMailService,
  createOnboardingMailService,
} from './helpers/onboardingMailService.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import './realPostgres.requirement.js'

/** For which host each request is signed. Only the hosted service compares it. */
const signedFor = vi.hoisted(() => [] as string[])
vi.mock('../src/memberRegistrationServiceClient.js', async importActual => {
  const actual = await importActual<typeof import('../src/memberRegistrationServiceClient.js')>()
  return {
    ...actual,
    memberRegistrationServiceRequest: (
      ...request: Parameters<typeof actual.memberRegistrationServiceRequest>
    ) => {
      signedFor.push(request[2].destinationBaseUrl)
      return actual.memberRegistrationServiceRequest(...request)
    },
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const RECEIPTS = 'admin_operation_receipts'
const WAIT_TIMEOUT_MS = 15_000
const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const DEMOTE = 'UPDATE users SET is_administrator = false WHERE id = $1'
const MOVE = 'UPDATE users SET email = $2 WHERE id = $1'

const refusal = (status: number, error: string): Answer => ({ status, body: { error } })
/** An error that the handler of the application answers, with an id to find it in the log. */
const failure = (status: number, error: string): Answer => ({
  status,
  body: expect.objectContaining({ error }) as Row,
})
const SENT: Answer = { status: 200, body: { sent: true } }
const CHANGED = refusal(409, 'target_changed')
const REUSED = refusal(409, 'idempotency_key_reused')
const NOT_SENT = failure(500, 'Internal Server Error')
const UNAVAILABLE = failure(503, 'member_registration_unavailable')

const beforeCommit = (text: string) => text === 'COMMIT'
const beforeProof = (text: string) => text.includes('AS condition')

describeRealPostgres('the mail to a member who became an administrator', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let d: DesignationDeployments
  let mail: OnboardingMailService
  let by: Administrator
  let running: Promise<unknown>[] = []
  let held: (() => void)[] = []
  const configured = {
    memberRegistrationMode: config.memberRegistrationMode,
    memberRegistrationServiceBaseUrl: config.memberRegistrationServiceBaseUrl,
    controlUiBaseUrl: config.controlUiBaseUrl,
    controlUiAppName: config.controlUiAppName,
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    d = await createDesignationDeployments(databases, 'admin_onboarding')
    mail = await createOnboardingMailService()
  }, 180_000)

  afterAll(async () => {
    try {
      Object.assign(config, configured)
      await mail?.close()
      await d?.close()
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    Object.assign(config, configured, {
      memberRegistrationMode: 'remote',
      memberRegistrationServiceBaseUrl: mail.baseUrl,
      controlUiBaseUrl: 'https://control.example.test',
      controlUiAppName: 'Fixture App',
    })
    await d.use('unified')
    d.waitForLocks(60_000)
    by = await d.administrator()
    mail.reset()
    signedFor.length = 0
  })

  afterEach(async () => {
    for (const release of held) release()
    held = []
    const unfinished = running
    running = []
    await Promise.all(unfinished)
  })

  // ── Requests ────────────────────────────────────────────────────────────────

  type Person = { id: string; email: string }
  type Ask = { by?: { token: string }; key?: string | null; body?: object }

  const address = () => `fixture-quillon-${randomUUID()}@example.test`

  /** A member whom `by` has made an administrator, as the page does it. */
  async function promoted(email = address()): Promise<Person> {
    const id = await d.member(email)
    expect((await d.promote(by, id)).status).toBe(200)
    return { id, email }
  }

  /** Asks for the mail with what the page sees of this person now. */
  const ask = async ({ id, email }: Person, more: Ask = {}) =>
    d.send(
      more.by ?? by,
      'post',
      `/control-admins/${id}/onboarding-email`,
      {
        observedGeneration: (await d.person(id))?.generation ?? '1',
        observedEmail: email,
        ...more.body,
      },
      more.key === null ? {} : { key: more.key ?? randomUUID() }
    )

  const receiptsOf = (actor: { id: string }) =>
    d.rowsOf(RECEIPTS, `actor_user_id = $1 AND operation = 'administrator.onboarding_email'`, [
      actor.id,
    ])

  /** Nothing is stored, and the service is not asked. */
  async function withoutTrace(work: () => Promise<Answer>): Promise<Answer> {
    const asked = mail.requests.length
    const { result, tables } = await d.changesOf(work)
    expect(tables).toEqual([])
    expect(mail.requests).toHaveLength(asked)
    return result
  }

  function start<T>(work: () => Promise<T>): Promise<T> {
    const promise = work()
    running.push(promise.catch(() => undefined))
    return promise
  }

  /**
   * Holds the request at one statement after the other, and lets it go on after what
   * happens there. A request that is done before it gets there is not waited for.
   */
  async function during(
    work: () => Promise<Answer>,
    ...stops: [(text: string) => boolean, () => Promise<unknown>][]
  ): Promise<Answer> {
    let answer: Promise<Answer> | undefined
    let goOn = () => {}
    for (const [matches, meanwhile] of stops) {
      const { arrival, release } = d.stopBefore(matches)
      held.push(release)
      goOn()
      answer ??= start(work)
      await Promise.race([arrival, answer])
      await meanwhile()
      goOn = release
    }
    goOn()
    return answer!
  }

  async function untilSomebodyWaits(): Promise<void> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    for (;;) {
      const { rows } = await d.owner().query(
        `SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
      )
      if (rows.length > 0) return
      if (Date.now() > deadline) throw new Error('timed out: nobody waits for a lock')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  // ── Sending ─────────────────────────────────────────────────────────────────

  it('is sent when an administrator asks for it, and not by the promotion', async () => {
    const person = await promoted()
    expect(mail.requests).toEqual([])

    let done!: { result: Answer; tables: string[] }
    const events = await d.eventsOf(async () => {
      done = await d.changesOf(() => ask(person))
    })
    expect(done).toEqual({ result: SENT, tables: [RECEIPTS] })
    expect(events).toEqual([])
    expect(mail.delivered).toEqual([
      {
        email: person.email,
        onboardingUuid: expect.any(String) as string,
        issuedAt: expect.any(String) as string,
        expiresAt: expect.any(String) as string,
        controlUiBaseUrl: 'https://control.example.test',
        appName: 'Fixture App',
      },
    ])
    const [{ issuedAt, expiresAt }] = mail.delivered as [Record<string, string>]
    expect(Math.abs(Date.parse(issuedAt!) - Date.now())).toBeLessThan(60_000)
    expect(Date.parse(expiresAt!) - Date.parse(issuedAt!)).toBe(WEEK_MS)
  })

  it('leaves a receipt without the address, from which nobody can guess it', async () => {
    const person = await promoted()
    expect(await ask(person)).toEqual(SENT)
    const [receipt, ...others] = await receiptsOf(by)
    expect(others).toEqual([])
    const { email, ...stored } = mail.delivered[0]!
    expect(email).toBe(person.email)
    expect(receipt!.result).toEqual(stored)
    expect(JSON.stringify(receipt).toLowerCase()).not.toContain('quillon')

    // A hash of the person and the address alone would be the same in both.
    expect(await ask(person)).toEqual(SENT)
    const prints = (await receiptsOf(by)).map(row => row.intent_fingerprint)
    expect(new Set(prints).size).toBe(2)
  })

  it('goes to the address as the account stores it', async () => {
    const stored = `Fixture-Quillon-${randomUUID()}@example.test`
    const person = await promoted(stored)
    expect(await ask({ ...person, email: ` ${stored.toUpperCase()} ` })).toEqual(SENT)
    expect(mail.delivered).toMatchObject([{ email: stored }])
  })

  // ── The same key ────────────────────────────────────────────────────────────

  it('with the same key sends the same data again, whatever is configured by then', async () => {
    const person = await promoted()
    const key = randomUUID()
    expect(await ask(person, { key })).toEqual(SENT)
    config.controlUiAppName = 'Another Name'
    config.controlUiBaseUrl = 'https://elsewhere.example.test'
    const again = await d.changesOf(() => ask(person, { key }))
    expect(again).toEqual({ result: SENT, tables: [] })
    expect(mail.delivered).toHaveLength(2)
    expect(mail.delivered[1]).toEqual(mail.delivered[0])

    expect(await ask(person)).toEqual(SENT)
    expect(mail.delivered[2]).toMatchObject({ appName: 'Another Name' })
    expect(signedFor).toEqual(mail.delivered.map(({ controlUiBaseUrl }) => controlUiBaseUrl))
    expect(mail.delivered[2]!.onboardingUuid).not.toBe(mail.delivered[0]!.onboardingUuid)
  })

  it('twice at the same time with one key stores one receipt, and sends the same data', async () => {
    const person = await promoted()
    const key = randomUUID()
    let second!: Promise<Answer>
    const first = await during(
      () => ask(person, { key }),
      [
        beforeCommit,
        async () => {
          second = start(() => ask(person, { key }))
          await untilSomebodyWaits()
        },
      ]
    )
    expect([first, await second]).toEqual([SENT, SENT])
    expect(await receiptsOf(by)).toHaveLength(1)
    expect(mail.delivered).toHaveLength(2)
    expect(mail.delivered[1]).toEqual(mail.delivered[0])
  })

  it('refuses the key of another person or address, and takes it from another administrator', async () => {
    const person = await promoted()
    const other = await promoted()
    const key = randomUUID()
    expect(await ask(person, { key })).toEqual(SENT)
    expect(await withoutTrace(() => ask(other, { key }))).toEqual(REUSED)

    const moved = { ...person, email: address() }
    await d.db.query(MOVE, [person.id, moved.email])
    expect(await withoutTrace(() => ask(moved, { key }))).toEqual(REUSED)
    // Somebody else has the address of the first request by now.
    await d.db.query(MOVE, [other.id, person.email])
    const successor = { ...other, email: person.email }
    expect(await withoutTrace(() => ask(successor, { key }))).toEqual(REUSED)
    expect(await ask(moved)).toEqual(SENT)
    expect(await ask(successor, { key, by: await d.administrator() })).toEqual(SENT)
    expect(mail.delivered.map(({ email }) => email)).toEqual([
      person.email,
      moved.email,
      successor.email,
    ])
  })

  it('sends nothing with the same key once the person has another address', async () => {
    const person = await promoted()
    const key = randomUUID()
    expect(await ask(person, { key })).toEqual(SENT)
    const moved = { ...person, email: address() }
    await d.db.query(MOVE, [person.id, moved.email])
    expect(await withoutTrace(() => ask(person, { key }))).toEqual(CHANGED)
    expect(await withoutTrace(() => ask(moved, { key }))).toEqual(REUSED)
    expect(mail.delivered).toHaveLength(1)
  })

  it('with the same key goes to the same mailbox in the spelling that it has by then', async () => {
    const person = await promoted()
    const key = randomUUID()
    expect(await ask(person, { key })).toEqual(SENT)
    const spelled = ` ${person.email.toUpperCase()}`
    await d.db.query(MOVE, [person.id, spelled])
    expect(await ask(person, { key })).toEqual(SENT)
    expect(mail.delivered[1]).toEqual({ ...mail.delivered[0], email: spelled })
    // An id in capitals is the same person too.
    expect(await ask({ ...person, id: person.id.toUpperCase() }, { key })).toEqual(SENT)
    expect(mail.delivered[2]).toEqual(mail.delivered[1])
    expect(mail.registered()).toBe(1)
  })

  it('takes the key of the promotion, which is a request of its own', async () => {
    const email = address()
    const id = await d.member(email)
    const key = randomUUID()
    expect((await d.promote(by, id, { key })).status).toBe(200)
    expect(await ask({ id, email }, { key })).toEqual(SENT)
  })

  // ── Who gets it ─────────────────────────────────────────────────────────────

  it('is refused unless the person is the administrator who was shown', async () => {
    const nobody = { id: randomUUID(), email: address() }
    expect(await withoutTrace(() => ask(nobody))).toEqual(CHANGED)

    const email = address()
    const member = { id: await d.member(email), email }
    expect(await withoutTrace(() => ask(member))).toEqual(CHANGED)

    const person = await promoted()
    const generation = await d.generationOf(person.id)
    const wrongAddress = { ...person, email: address() }
    expect(await withoutTrace(() => ask(wrongAddress))).toEqual(CHANGED)
    const zeroByte = { ...person, email: `${person.email}\0` }
    expect(await withoutTrace(() => ask(zeroByte))).toEqual(CHANGED)
    // PostgreSQL makes an i of this letter too, but it is another mailbox.
    const letter = await promoted(address().replace('i', '\u0130'))
    const lookalike = { ...letter, email: letter.email.replace('\u0130', 'i') }
    expect(await withoutTrace(() => ask(lookalike))).toEqual(CHANGED)
    expect(await ask(letter)).toEqual(SENT)
    await d.db.query(`UPDATE users SET password_hash = 'fixture-later' WHERE id = $1`, [person.id])
    const stale = { body: { observedGeneration: generation } }
    expect(await withoutTrace(() => ask(person, stale))).toEqual(CHANGED)
    expect(await ask(person)).toEqual(SENT)

    // Removing somebody ends the designation, but the database does not demand it.
    await d.retire(by, person.id)
    await d.db.query('UPDATE users SET is_administrator = true WHERE id = $1', [person.id])
    expect(await withoutTrace(() => ask(person))).toEqual(CHANGED)
  })

  it('is not sent again to somebody who was demoted, until they administer again', async () => {
    const person = await promoted()
    const key = randomUUID()
    expect(await ask(person, { key })).toEqual(SENT)
    expect((await d.demote(by, person.id)).status).toBe(200)
    expect(await withoutTrace(() => ask(person, { key }))).toEqual(CHANGED)
    expect((await d.promote(by, person.id)).status).toBe(200)
    expect(await ask(person, { key })).toEqual(SENT)
    expect(mail.delivered).toHaveLength(2)
    expect(mail.delivered[1]).toEqual(mail.delivered[0])
  })

  it.each<[string, (person: Person) => Promise<unknown>]>([
    ['was demoted', ({ id }) => d.db.query(DEMOTE, [id])],
    ['got another address', ({ id }) => d.db.query(MOVE, [id, address()])],
  ])('is not sent when the person %s between the look and the call', async (_what, change) => {
    const person = await promoted()
    const answer = await during(() => ask(person), [beforeCommit, () => change(person)])
    expect(answer).toEqual(CHANGED)
    expect(await receiptsOf(by)).toHaveLength(1)
    expect(mail.requests).toEqual([])
  })

  it('is not sent when whoever asked was demoted between the look and the call', async () => {
    const person = await promoted()
    const asking = await d.administrator()
    const answer = await during(
      () => ask(person, { by: asking }),
      [beforeCommit, async () => {}],
      // The transaction holds the row of whoever asks, so this comes after it.
      [beforeProof, () => d.db.query(DEMOTE, [asking.id])]
    )
    expect(answer).toEqual(failure(401, 'admin_proof_stale'))
    expect(await receiptsOf(asking)).toHaveLength(1)
    expect(mail.requests).toEqual([])
  })

  it('holds no transaction and no lock while the service is asked', async () => {
    const person = await promoted()
    const { arrival, release } = mail.hold()
    held.push(release)
    const answer = start(() => ask(person))
    await Promise.race([arrival, answer])
    const { rows } = await d.owner().query(
      `SELECT state FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`
    )
    expect(rows).toEqual([])
    // The point of no return: whoever is demoted now gets the mail all the same.
    const other = await d.administrator()
    expect((await d.demote(other, person.id)).status).toBe(200)
    expect((await d.demote(other, by.id)).status).toBe(200)
    release()
    expect(await answer).toEqual(SENT)
    expect(mail.delivered).toHaveLength(1)
  })

  // ── Requests that are none ──────────────────────────────────────────────────

  it.each<[string, Ask, string]>([
    ['no key', { key: null }, 'idempotency_key_required'],
    ['a key that is too long', { key: 'x'.repeat(257) }, 'invalid_retirement_input'],
    ['no address', { body: { observedEmail: undefined } }, 'observedEmail is required'],
    ['no generation', { body: { observedGeneration: undefined } }, 'invalid_observed_generation'],
    ['a number', { body: { observedGeneration: 1 } }, 'invalid_observed_generation'],
  ])('refuses %s', async (_name, more, error) => {
    const person = await promoted()
    expect(await withoutTrace(() => ask(person, more))).toEqual(refusal(400, error))
  })

  it('refuses an id that is none', async () => {
    const body = { observedGeneration: '1', observedEmail: address() }
    const path = '/control-admins/nobody/onboarding-email'
    expect(await withoutTrace(() => d.send(by, 'post', path, body, { key: randomUUID() }))).toEqual(
      refusal(400, 'Invalid user id format')
    )
  })

  it('is closed with old accounts, and while nobody can tell who administers', async () => {
    const person = await promoted()
    d.mountFloor('damaged')
    expect(await withoutTrace(() => ask(person))).toEqual(failure(503, 'authority_unverifiable'))

    await d.use('old')
    const old = await d.oldAdministrator()
    const email = address()
    const member = { id: await d.member(email), email }
    expect(await withoutTrace(() => ask(member, { by: old }))).toEqual(
      refusal(409, 'unified_accounts_required')
    )
  })

  // ── When the mail is not sent ───────────────────────────────────────────────

  describe('when the service', () => {
    const failures: [string, () => void, Answer][] = [
      ['does not take the values', () => mail.refuse(400, 'email is required'), NOT_SENT],
      ['does not know this deployment', () => mail.refuse(401, 'unauthorized'), NOT_SENT],
      [
        'does not send to this Control UI',
        () => mail.refuse(403, 'invite_destination_not_allowed'),
        NOT_SENT,
      ],
      ['has other data for the id', () => mail.refuse(409, 'onboarding_conflict'), NOT_SENT],
      ['has sent too many', () => mail.refuse(429, 'invite_quota_exceeded'), NOT_SENT],
      ['cannot deliver it', () => mail.failDelivery(), UNAVAILABLE],
      ['does not answer', () => mail.loseAnswer(), UNAVAILABLE],
      [
        'does not have this mail yet',
        () => mail.beOlder(),
        {
          status: 501,
          body: {
            error: 'onboarding_email_not_supported',
            message: expect.stringContaining('trying again does not help') as string,
          },
        },
      ],
    ]

    it.each(failures)(
      '%s, the promotion stays, and the same key sends the same data later',
      async (_what, prepare, expected) => {
        const person = await promoted()
        const before = await d.person(person.id)
        const key = randomUUID()
        prepare()
        const { result, tables } = await d.changesOf(() => ask(person, { key }))
        expect(result).toEqual(expected)
        expect(tables).toEqual([RECEIPTS])
        expect(await d.person(person.id)).toEqual(before)
        expect(before).toMatchObject({ isAdministrator: true })

        mail.recover()
        expect(await ask(person, { key })).toEqual(SENT)
        const [first, second, ...others] = mail.requests
        expect(others).toEqual([])
        expect(second).toEqual(first)
        // One id: a lost answer or a failed delivery leaves no second registration.
        expect(mail.registered()).toBe(1)
      }
    )

    it.each(failures)(
      '%s, neither the answer nor the log has an address or a token',
      async (_what, prepare) => {
        const person = await promoted()
        prepare()
        // More than the service promises to say.
        mail.alsoSay(`for ${person.email}`)
        const output = capturePinoOutput()
        let answer: Answer
        try {
          answer = await ask(person)
        } finally {
          output.restore()
        }
        expect(answer.status).toBeGreaterThanOrEqual(500)
        const [token] = mail.tokens
        expect(token).toMatch(/^Bearer \S+$/)
        const warnings = output.records().filter(({ level }) => Number(level) >= 40)
        expect(warnings.length).toBeGreaterThan(0)
        for (const text of [JSON.stringify(answer.body), output.lines.join('')]) {
          expect(text.toLowerCase()).not.toContain('quillon')
          expect(text).not.toContain(token!.slice('Bearer '.length))
        }
      }
    )
  })

  it('leaves the answer of an invitation whose mail is refused as it was', async () => {
    const invite = { email: address(), expected: 'new_account' }
    mail.beOlder()
    expect(
      await d.send(by, 'post', '/control-admin-invitations', invite, { key: randomUUID() })
    ).toEqual(NOT_SENT)
  })

  it.each(['?', '#'])(
    'says that a Control UI address with %s is misconfigured',
    async character => {
      const person = await promoted()
      const key = randomUUID()
      const good = config.controlUiBaseUrl
      config.controlUiBaseUrl = `${good}/${character}from=mail`
      expect(await withoutTrace(() => ask(person, { key }))).toEqual(
        failure(503, 'member_registration_misconfigured')
      )
      config.controlUiBaseUrl = good
      expect(await ask(person, { key })).toEqual(SENT)
    }
  )
})
