import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { initDb } from '../src/db.js'
import { pruneRefusedMessages } from '../src/services/externalChannelRefusedMessages.js'
import {
  DELETE_REFUSED_MESSAGES,
  INSERT_REFUSED_MESSAGE,
  type RefusedMessagesDatabase,
  openRefusedMessagesDatabase,
} from './helpers/refusedMessagesDatabase.js'
import {
  ACCESS_DENIED,
  type Answer,
  HOST,
  NAMESPACE,
  NOT_LINKED,
  OTHER_HOST,
  type RefusedMessagesHarness,
  refusal,
  refusedMessagesHarness,
} from './helpers/refusedMessagesHarness.js'
import './realPostgres.requirement.ts'

vi.mock('../src/db.js', async importOriginal =>
  (await import('./helpers/refusedMessagesDatabase.js')).onRefusedMessagesDatabase(
    await importOriginal()
  )
)

// Sequences of refusals, accepted messages, deletes and changes of two channels,
// run on the real routes and real PostgreSQL. `fc.scheduler()` decides when each
// owner read answers and when each insert and each cleanup of a deleted channel
// reaches the database, so the requests overlap in every order. Between two of
// these steps every request either waits at one of them or has answered. The
// model keeps one map of rows and applies each step when it is released.

const NUM_RUNS = 60
const SEED = process.env.MODEL_SEED ? Number(process.env.MODEL_SEED) : 20261223
const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL

const CHANNELS = ['channel-a', 'channel-b'] as const
/** The conversations of the harness's channels: a private chat and a group. */
const CONVERSATIONS = ['700100', '-100700'] as const
const SENDER_KINDS = ['unlinked', 'withoutAgent', 'member'] as const
type ChannelName = (typeof CHANNELS)[number]
type SenderKind = (typeof SENDER_KINDS)[number]
type Fault = 'read' | 'insert' | 'cleanup'
type GateKind = Fault

const SENDER_IDS: Record<SenderKind, string> = {
  unlinked: '700100',
  withoutAgent: '700200',
  member: '700300',
}

type Model = {
  channels: Map<string, { uid: string; hostRef: string }>
  rows: Map<string, { uid: string; reason: string; text: string; expired: boolean }>
  faults: Set<Fault>
}
type Operation = {
  label: string
  /** Channel reads the request makes before the owner read; -1 when it has none. */
  readsBeforeOwner: number
  /** What the model does when a step of the request is released. */
  onRelease: (kind: GateKind, failed: boolean) => void
}

const coverage = new Map<string, number>()
const cover = (branch: string) => coverage.set(branch, (coverage.get(branch) ?? 0) + 1)

describe.skipIf(!adminUrl)('refused messages against a reference model (real PostgreSQL)', () => {
  const databaseName = `refused_${randomBytes(6).toString('hex')}`
  let adminPool: Pool
  let database: RefusedMessagesDatabase

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${databaseName}"`)
    database = await openRefusedMessagesDatabase(adminUrl!, databaseName, initDb)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  afterAll(async () => {
    try {
      await database?.close()
      await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
    } finally {
      await adminPool?.end()
    }
  })

  /** One run: the real side, and the steps its requests wait at. */
  class Run {
    readonly harness: RefusedMessagesHarness = refusedMessagesHarness(database)
    member = ''
    /** Steps the model did not expect. The code under test catches an error of its insert. */
    readonly unexpected: string[] = []
    private current: Operation | null = null
    private readonly inFlight: Array<Promise<void>> = []
    /** Requests that are neither answered nor waiting at a step. */
    private moving = 0
    private texts = 0

    constructor(
      readonly model: Model,
      private readonly scheduler: fc.Scheduler
    ) {}

    async prepare(): Promise<void> {
      await database.reset()
      for (const name of CHANNELS) this.create(name)
      const people = {
        withoutAgent: await this.harness.addUser(),
        member: await this.harness.addUser({ agent: HOST }),
      }
      this.member = people.member
      // Linked in a third channel: deleting a channel ends the links made in it.
      for (const kind of ['withoutAgent', 'member'] as const) {
        await database.pool.query(
          `INSERT INTO workflow_approval_medium_accounts
             (user_id, medium, provider_user_id, provider_channel_id,
              communication_channel_ref, verified_at)
           SELECT $1, 'telegram', $2, conversation, $3, now()
             FROM unnest($4::text[]) AS conversation`,
          [people[kind], SENDER_IDS[kind], `${NAMESPACE}/channel-of-the-links`, CONVERSATIONS]
        )
      }
      this.harness.setReadGate(async () => {
        const operation = this.current
        if (!operation) throw new Error('a channel read outside of an operation')
        if (operation.readsBeforeOwner === 0) await this.waitAt('read', operation)
        operation.readsBeforeOwner -= 1
      })
      database.setGate(async text => {
        const kind = INSERT_REFUSED_MESSAGE.test(text)
          ? 'insert'
          : DELETE_REFUSED_MESSAGES.test(text) && text.includes('channel_uid')
            ? 'cleanup'
            : null
        if (kind) await this.waitAt(kind, this.current!)
      })
    }

    create(name: ChannelName, hostRef = HOST): void {
      const uid = this.harness.setChannel({ name, hostRef })
      this.model.channels.set(name, { uid, hostRef })
    }

    /** Stops the running request until the scheduler releases it. */
    private async waitAt(kind: GateKind, operation: Operation): Promise<void> {
      this.moving -= 1
      await this.scheduler.schedule(Promise.resolve(), `${kind} of ${operation.label}`)
      this.moving += 1
      this.current = operation
      const failed = this.model.faults.delete(kind)
      operation.onRelease(kind, failed)
      if (failed) throw new Error(`fixture: the ${kind} failed`)
    }

    /** Waits until every request has answered or stopped at a step. */
    private async settle(): Promise<void> {
      while (this.moving > 0) await new Promise(resolve => setImmediate(resolve))
    }

    async start(operation: Operation, work: () => Promise<void>): Promise<void> {
      this.current = operation
      this.moving += 1
      const answered = work().finally(() => {
        this.moving -= 1
      })
      // `finish` reports a failed one; until then it is not unhandled.
      answered.catch(() => undefined)
      this.inFlight.push(answered)
      await this.settle()
    }

    /** Releases one step, chosen by the scheduler. */
    async release(): Promise<void> {
      if (this.scheduler.count() === 0) return
      await this.scheduler.waitOne()
      // The continuation of the step runs before the next macrotask.
      await new Promise(resolve => setImmediate(resolve))
      await this.settle()
    }

    async finish(): Promise<void> {
      while (this.scheduler.count() > 0) await this.release()
      await Promise.all(this.inFlight)
    }

    nextText(): string {
      this.texts += 1
      return `text ${this.texts}`
    }
  }

  class Send implements fc.AsyncCommand<Model, Run> {
    constructor(
      readonly channel: ChannelName,
      readonly conversation: string,
      readonly id: string,
      readonly sender: SenderKind
    ) {}
    check = () => true
    toString = () => `send(${this.channel}, ${this.conversation}, ${this.id}, ${this.sender})`

    async run(model: Model, run: Run): Promise<void> {
      const text = run.nextText()
      const channel = model.channels.get(this.channel)
      // What the base route answers, from the state when the message arrives.
      let expected: Answer
      let readsBeforeOwner = 0
      let reason = 'medium_account_not_found'
      if (this.sender === 'unlinked') expected = NOT_LINKED
      else if (!channel || channel.hostRef !== HOST) {
        readsBeforeOwner = 1
        reason = channel
          ? 'communication_channel_binding_mismatch'
          : 'communication_channel_not_found'
        expected = refusal(403, reason)
      } else if (this.sender === 'withoutAgent') {
        readsBeforeOwner = 2
        reason = 'agent_missing'
        expected = ACCESS_DENIED
      } else {
        readsBeforeOwner = -1
        expected = { status: 200, text: JSON.stringify({ userId: run.member }) }
      }
      let owned: string | null = null
      const operation: Operation = {
        label: `${this} ${text}`,
        readsBeforeOwner,
        onRelease: (kind, failed) => {
          if (failed) return cover(`failed ${kind}`)
          if (kind === 'read') {
            owned = ownedAtTheRead
            return cover(owned ? 'owned' : 'not owned')
          }
          if (kind !== 'insert' || !owned) {
            run.unexpected.push(`${kind} of ${operation.label}`)
            return
          }
          const key = [owned, this.conversation, this.id].join('|')
          if (model.rows.has(key)) return cover('repeat')
          if (![...model.channels.values()].some(({ uid }) => uid === owned)) cover('late row')
          model.rows.set(key, { uid: owned, reason, text, expired: false })
          cover(`stored ${reason}`)
        },
      }
      // The owner read looks the channel up when it is sent, which is before the
      // request stops for the first time.
      const ownedAtTheRead = channel?.hostRef === HOST ? channel.uid : null
      if (this.sender === 'member' && readsBeforeOwner === -1) cover('accepted')
      await run.start(operation, async () => {
        const answer = await run.harness.send(
          'telegram',
          { id: this.id, text },
          {
            channel: this.channel,
            conversation: this.conversation,
            sender: SENDER_IDS[this.sender],
          }
        )
        expect(answer, operation.label).toEqual(expected)
      })
    }
  }

  class Delete implements fc.AsyncCommand<Model, Run> {
    constructor(readonly channel: ChannelName) {}
    check = (model: Readonly<Model>) => model.channels.has(this.channel)
    toString = () => `delete(${this.channel})`
    async run(model: Model, run: Run): Promise<void> {
      const { uid } = model.channels.get(this.channel)!
      model.channels.delete(this.channel)
      let expected = 200
      const operation: Operation = {
        label: this.toString(),
        readsBeforeOwner: -1,
        onRelease: (_kind, failed) => {
          if (failed) {
            expected = 500
            return cover('failed cleanup')
          }
          if (model.channels.has(this.channel)) cover('cleanup after the name was used again')
          for (const [key, row] of model.rows) if (row.uid === uid) model.rows.delete(key)
          cover('cleanup')
        },
      }
      await run.start(operation, async () => {
        const status = await run.harness.deleteChannel(this.channel)
        expect(status, operation.label).toBe(expected)
      })
    }
  }

  class Create implements fc.AsyncCommand<Model, Run> {
    constructor(readonly channel: ChannelName) {}
    check = (model: Readonly<Model>) => !model.channels.has(this.channel)
    toString = () => `create(${this.channel})`
    async run(_model: Model, run: Run): Promise<void> {
      run.create(this.channel)
      cover('created again')
    }
  }

  class Move implements fc.AsyncCommand<Model, Run> {
    constructor(readonly channel: ChannelName) {}
    check = (model: Readonly<Model>) => model.channels.has(this.channel)
    toString = () => `move(${this.channel})`
    async run(model: Model, run: Run): Promise<void> {
      const { hostRef } = model.channels.get(this.channel)!
      run.create(this.channel, hostRef === HOST ? OTHER_HOST : HOST)
    }
  }

  class Fail implements fc.AsyncCommand<Model, Run> {
    constructor(readonly fault: Fault) {}
    check = () => true
    toString = () => `failNext(${this.fault})`
    async run(model: Model): Promise<void> {
      model.faults.add(this.fault)
    }
  }

  class Release implements fc.AsyncCommand<Model, Run> {
    check = () => true
    toString = () => 'release'
    run = (_model: Model, run: Run) => run.release()
  }

  /** Every row there is now becomes 31 days old. */
  class Expire implements fc.AsyncCommand<Model, Run> {
    check = () => true
    toString = () => 'expire'
    async run(model: Model): Promise<void> {
      await database.pool.query(
        `UPDATE external_channel_refused_messages SET refused_at = now() - interval '31 days'`
      )
      for (const row of model.rows.values()) row.expired = true
    }
  }

  class Prune implements fc.AsyncCommand<Model, Run> {
    check = () => true
    toString = () => 'prune'
    async run(model: Model): Promise<void> {
      const expired = [...model.rows].filter(([, row]) => row.expired)
      for (const [key] of expired) model.rows.delete(key)
      expect(await pruneRefusedMessages()).toBe(expired.length)
      if (expired.length > 0) cover('pruned')
    }
  }

  const channel = fc.constantFrom(...CHANNELS)
  const commands = fc.commands<Model, Run, false>(
    [
      ...[1, 2, 3].map(() =>
        fc
          .tuple(
            channel,
            fc.constantFrom(...CONVERSATIONS),
            fc.constantFrom('1', '2'),
            fc.constantFrom(...SENDER_KINDS)
          )
          .map(([name, conversation, id, sender]) => new Send(name, conversation, id, sender))
      ),
      ...[1, 2].map(() => fc.constant(new Release())),
      channel.map(name => new Delete(name)),
      channel.map(name => new Create(name)),
      channel.map(name => new Move(name)),
      fc.constantFrom<Fault>('read', 'insert', 'cleanup').map(fault => new Fail(fault)),
      fc.constant(new Expire()),
      fc.constant(new Prune()),
    ],
    { maxCommands: 40, size: 'max' }
  )

  it('stores, keeps and lists exactly the rows of the model', async () => {
    console.log(`[model seed] refused messages: ${SEED}`)
    await fc.assert(
      fc.asyncProperty(commands, fc.scheduler(), async (sequence, scheduler) => {
        const model: Model = { channels: new Map(), rows: new Map(), faults: new Set() }
        const run = new Run(model, scheduler)
        await run.prepare()
        await fc.asyncModelRun(() => ({ model, real: run }), sequence)
        await run.finish()
        expect(run.unexpected).toEqual([])

        const rows = await database.rows()
        expect(
          rows
            .map(row => [
              [row.channel_uid, row.conversation_id, row.message_id].join('|'),
              row.reason,
              row.message_text,
            ])
            .sort()
        ).toEqual([...model.rows].map(([key, row]) => [key, row.reason, row.text]).sort())

        database.setGate(null)
        run.harness.setReadGate(async () => {})
        for (const name of CHANNELS) {
          const listed = await run.harness.list(name)
          const current = model.channels.get(name)
          if (!current) {
            expect(listed.status).toBe(404)
            continue
          }
          expect(listed.body.messages.map(message => message.text).sort()).toEqual(
            [...model.rows.values()]
              .filter(row => row.uid === current.uid && !row.expired)
              .map(row => row.text)
              .sort()
          )
        }
      }),
      { numRuns: NUM_RUNS, seed: SEED }
    )

    // The runs reached every case the model tells apart.
    for (const branch of [
      'accepted',
      'owned',
      'not owned',
      'failed read',
      'failed insert',
      'failed cleanup',
      'stored medium_account_not_found',
      'stored agent_missing',
      'repeat',
      'late row',
      'cleanup',
      'cleanup after the name was used again',
      'created again',
      'pruned',
    ]) {
      expect(coverage.get(branch) ?? 0, branch).toBeGreaterThan(0)
    }
  }, 300_000)
})
