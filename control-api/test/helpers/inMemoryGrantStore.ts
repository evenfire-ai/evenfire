import { EventEmitter } from 'node:events'
import type { Pool } from 'pg'

type Db = typeof import('../../src/db.js')
type GrantTable = 'user_agents' | 'team_agents' | 'user_contexts' | 'team_contexts'
type Row = Record<string, unknown>
type LockMode = 'shared' | 'exclusive'

/** A statement whose moment matters; the others run at once. */
export type StatementKind = 'read' | 'lock' | 'insert' | 'delete' | 'carrier check' | 'commit'
export type CommitOutcome = 'applied' | 'refused' | 'applied, answer lost'
export type GrantRow = { table: GrantTable; subject: string; item: string }
export type GrantCommit = {
  added: GrantRow[]
  removed: GrantRow[]
  /** Permission events, as `<action> <target> <subject>`. */
  events: string[]
  createdUsers: string[]
  retiredUsers: string[]
}

class Transaction {
  readonly grants = new Map<string, boolean>()
  readonly createdUsers: string[] = []
  readonly retiredUsers: string[] = []
  readonly events: string[] = []
}

const GRANT_TABLES = 'user_agents|team_agents|user_contexts|team_contexts'
const rowKey = (table: string, subject: string, item: string) => `${table} ${subject} ${item}`

function parseRow(key: string): GrantRow {
  const [table, subject, item] = key.split(' ') as [GrantTable, string, string]
  return { table, subject, item }
}

/**
 * The people, the teams and their grants, behind the statements that the grant
 * code sends to PostgreSQL. A transaction reads committed rows and its own, and
 * its rows are visible to others only after COMMIT. The locks that order two
 * grant writers are kept: the table lock of the setters against every insert,
 * the row that two transactions insert, and the user row that an insert refers
 * to and a retirement changes. A statement that is not known here throws, so a
 * new query can never read as an empty answer.
 */
export class InMemoryGrantStore {
  readonly users = new Map<string, 'active' | 'retired'>()
  readonly teams = new Set<string>()
  readonly members = new Map<string, Set<string>>()
  /** Runs before each statement whose moment matters; throwing makes it fail. */
  beforeStatement: (kind: StatementKind) => Promise<void> = async () => undefined
  commitOutcome: () => CommitOutcome = () => 'applied'
  onCommit: (commit: GrantCommit) => void = () => undefined
  /** The ids that a statement read as every active user, or as lacking an agent. */
  onSubjectsRead: (kind: 'active users' | 'subjects without the agent', ids: string[]) => void =
    () => undefined
  onTransaction: (change: 'opened' | 'closed') => void = () => undefined

  private readonly committed = new Set<string>()
  private readonly locks = new Map<string, Map<Transaction, LockMode>>()
  private waiting: Array<() => void> = []
  private eventSequence = 0

  seedGrant(table: GrantTable, subject: string, item: string): void {
    this.committed.add(rowKey(table, subject, item))
  }

  grants(): GrantRow[] {
    return [...this.committed].sort().map(parseRow)
  }

  readonly pool = {
    query: (text: string, values?: unknown[]) => this.run(null, text, values ?? []),
    connect: async () => this.client(),
  } as unknown as Pool

  private client() {
    let transaction: Transaction | null = null
    const close = () => {
      for (const holders of this.locks.values()) holders.delete(transaction!)
      transaction = null
      this.onTransaction('closed')
      const waiting = this.waiting
      this.waiting = []
      for (const wake of waiting) wake()
    }
    const query = async (text: string, values: unknown[] = []): Promise<{ rows: Row[] }> => {
      if (text === 'BEGIN') {
        transaction = new Transaction()
        this.onTransaction('opened')
        return { rows: [] }
      }
      if (!transaction) throw new Error(`statement outside a transaction: ${text}`)
      if (text === 'ROLLBACK') {
        close()
        return { rows: [] }
      }
      if (text !== 'COMMIT') return this.run(transaction, text, values)

      await this.beforeStatement('commit')
      const outcome = this.commitOutcome()
      if (outcome !== 'refused') this.apply(transaction)
      close()
      if (outcome !== 'applied') throw new Error(`commit ${outcome}`)
      return { rows: [] }
    }
    return Object.assign(new EventEmitter(), { query, release: () => undefined })
  }

  private apply(transaction: Transaction): void {
    const commit: GrantCommit = {
      added: [],
      removed: [],
      events: transaction.events,
      createdUsers: transaction.createdUsers,
      retiredUsers: transaction.retiredUsers,
    }
    for (const [key, present] of transaction.grants) {
      if (present === this.committed.has(key)) continue
      if (present) this.committed.add(key)
      else this.committed.delete(key)
      commit[present ? 'added' : 'removed'].push(parseRow(key))
    }
    for (const id of commit.createdUsers) this.users.set(id, 'active')
    for (const id of commit.retiredUsers) this.users.set(id, 'retired')
    this.onCommit(commit)
  }

  private async lock(transaction: Transaction, name: string, mode: LockMode): Promise<void> {
    const holders = this.locks.get(name) ?? new Map<Transaction, LockMode>()
    this.locks.set(name, holders)
    const conflicts = () =>
      [...holders].some(
        ([holder, held]) => holder !== transaction && (mode === 'exclusive' || held === 'exclusive')
      )
    while (conflicts()) await new Promise<void>(wake => this.waiting.push(wake))
    if (holders.get(transaction) !== 'exclusive') holders.set(transaction, mode)
  }

  private has(transaction: Transaction | null, key: string): boolean {
    return transaction?.grants.get(key) ?? this.committed.has(key)
  }

  private isActive(transaction: Transaction | null, userId: string): boolean {
    if (transaction?.createdUsers.includes(userId)) return true
    return this.users.get(userId) === 'active'
  }

  private isUser(transaction: Transaction | null, userId: string): boolean {
    return this.users.has(userId) || this.isActive(transaction, userId)
  }

  /** The items of a subject, or the subjects of an item, in order. */
  private linked(transaction: Transaction | null, table: string, side: 0 | 1, value: string) {
    const keys = new Set([...this.committed, ...(transaction?.grants.keys() ?? [])])
    return [...keys]
      .filter(key => key.startsWith(`${table} `) && this.has(transaction, key))
      .map(key => key.split(' ').slice(1))
      .filter(pair => pair[side] === value)
      .map(pair => pair[1 - side]!)
      .sort()
  }

  /** `INSERT … ON CONFLICT DO NOTHING`; returns the subjects of the new rows. */
  private async insert(
    transaction: Transaction,
    table: string,
    pairs: Array<{ subject: string; item: string }>
  ): Promise<string[]> {
    await this.lock(transaction, table, 'shared')
    const inserted: string[] = []
    for (const { subject, item } of pairs) {
      const key = rowKey(table, subject, item)
      // Waits for another transaction that is inserting the same row.
      await this.lock(transaction, `row ${key}`, 'exclusive')
      if (this.has(transaction, key)) {
        this.locks.get(`row ${key}`)!.delete(transaction)
        continue
      }
      if (table.startsWith('user_')) {
        await this.lock(transaction, `user ${subject}`, 'shared')
        if (!this.isUser(transaction, subject)) throw new Error(`no user ${subject}`)
      } else if (!this.teams.has(subject)) {
        throw new Error(`no team ${subject}`)
      }
      transaction.grants.set(key, true)
      inserted.push(subject)
    }
    return inserted
  }

  private async run(
    transaction: Transaction | null,
    text: string,
    values: unknown[]
  ): Promise<{ rows: Row[] }> {
    const sql = text.replace(/\s+/g, ' ').trim()
    const inTransaction = (): Transaction => {
      if (!transaction) throw new Error(`statement needs a transaction: ${sql}`)
      return transaction
    }
    const ids = (list: string[]) => ({ rows: list.map(id => ({ id })) })
    let match: RegExpMatchArray | null

    // Reads.
    if (sql === `SELECT id::text AS id FROM users WHERE lifecycle_state = 'active'`) {
      await this.beforeStatement('read')
      const active = [...this.users.keys()].filter(id => this.isActive(transaction, id)).sort()
      this.onSubjectsRead('active users', active)
      return ids(active)
    }
    if (
      /^SELECT id::text AS id FROM users WHERE id = ANY\(\$1::uuid\[\]\) AND lifecycle_state = 'active'( ORDER BY id)?$/.test(
        sql
      )
    ) {
      await this.beforeStatement('read')
      return ids((values[0] as string[]).filter(id => this.isActive(transaction, id)).sort())
    }
    if (
      /^SELECT id::text AS id FROM teams WHERE id = ANY\(\$1::uuid\[\]\)( ORDER BY id)?$/.test(sql)
    ) {
      await this.beforeStatement('read')
      return ids((values[0] as string[]).filter(id => this.teams.has(id)).sort())
    }
    match = sql.match(
      /^SELECT (u|t)\.id::text AS id FROM (users|teams) \1 WHERE \1\.id = ANY\(\$1::uuid\[\]\) AND NOT EXISTS \( SELECT 1 FROM (user_agents|team_agents) (?:ua|ta) WHERE .* = \$2 \) ORDER BY \1\.id$/
    )
    if (match) {
      await this.beforeStatement('read')
      const [, , subjects, table] = match
      const exists = (id: string) =>
        subjects === 'users' ? this.isUser(transaction, id) : this.teams.has(id)
      const lacking = (values[0] as string[])
        .filter(id => exists(id) && !this.has(transaction, rowKey(table!, id, String(values[1]))))
        .sort()
      this.onSubjectsRead('subjects without the agent', lacking)
      return ids(lacking)
    }
    if (
      /^SELECT agent_name FROM user_agents ua JOIN users u .* u\.lifecycle_state = 'active'/.test(
        sql
      )
    ) {
      await this.beforeStatement('read')
      const userId = String(values[0])
      const agents = this.isActive(transaction, userId)
        ? this.linked(transaction, 'user_agents', 0, userId)
        : []
      return { rows: agents.map(agent_name => ({ agent_name })) }
    }
    if (/^SELECT agent_name FROM team_agents WHERE team_id = \$1 /.test(sql)) {
      await this.beforeStatement('read')
      const agents = this.linked(transaction, 'team_agents', 0, String(values[0]))
      return { rows: agents.map(agent_name => ({ agent_name })) }
    }
    if (
      /^SELECT t\.id, t\.name, tm\.role FROM team_members tm .* u\.lifecycle_state = 'active'/.test(
        sql
      )
    ) {
      await this.beforeStatement('read')
      const userId = String(values[0])
      const teams = this.isActive(transaction, userId) ? (this.members.get(userId) ?? []) : []
      return { rows: [...teams].map(id => ({ id, name: id, role: 'member' })) }
    }

    // No request of the model excludes a person from the external channels.
    if (
      /^SELECT id, scope_kind .* FROM external_channel_exclusions WHERE user_id = \$1 /.test(sql)
    ) {
      await this.beforeStatement('read')
      return { rows: [] }
    }

    // The setters.
    if (/^SELECT pg_advisory_xact_lock\(hashtext\(\$1\)::bigint\)$/.test(sql)) {
      await this.lock(inTransaction(), `advisory ${String(values[0])}`, 'exclusive')
      return { rows: [] }
    }
    match = sql.match(new RegExp(`^LOCK TABLE (${GRANT_TABLES}) IN SHARE ROW EXCLUSIVE MODE$`))
    if (match) {
      await this.beforeStatement('lock')
      await this.lock(inTransaction(), match[1]!, 'exclusive')
      return { rows: [] }
    }
    match = sql.match(
      new RegExp(
        `^SELECT (?:agent_name|context_id)::text AS item FROM (${GRANT_TABLES}) WHERE (?:user|team)_id = \\$1.* FOR UPDATE$`
      )
    )
    if (match) {
      const items = this.linked(inTransaction(), match[1]!, 0, String(values[0]))
      return { rows: items.map(item => ({ item })) }
    }
    match = sql.match(new RegExp(`^DELETE FROM (${GRANT_TABLES}) WHERE (?:user|team)_id = \\$1`))
    if (match) {
      await this.beforeStatement('delete')
      const own = inTransaction()
      const table = match[1]!
      // Without the table lock, a delete also waits for each row; no caller here does that.
      if (this.locks.get(table)?.get(own) !== 'exclusive') {
        throw new Error('a delete without the table lock is not modelled')
      }
      for (const item of this.linked(own, table, 0, String(values[0]))) {
        own.grants.set(rowKey(table, String(values[0]), item), false)
      }
      return { rows: [] }
    }
    match = sql.match(
      new RegExp(
        `^INSERT INTO (${GRANT_TABLES})\\((?:user|team)_id, (?:agent_name|context_id)\\) SELECT (.*) ON CONFLICT \\(.*\\) DO NOTHING( RETURNING .*)?$`
      )
    )
    if (match) {
      await this.beforeStatement('insert')
      const [, table, , returning] = match
      // The additive writer sends many subjects and one item; a setter sends one
      // subject and its items.
      const pairs = returning
        ? [...(values[0] as string[])].sort().map(subject => ({ subject, item: String(values[1]) }))
        : (values[1] as string[]).map(item => ({ subject: String(values[0]), item }))
      const inserted = await this.insert(inTransaction(), table!, pairs)
      return { rows: returning ? inserted.map(subject_id => ({ subject_id })) : [] }
    }

    // The carrier.
    if (/^SELECT set_config\('idle_in_transaction_session_timeout', \$1, true\)$/.test(sql)) {
      return { rows: [] }
    }
    if (sql === 'SELECT 1') {
      await this.beforeStatement('carrier check')
      return { rows: [] }
    }

    // Permission events. Every event has a new identity, so none exists yet.
    if (/^SELECT pg_advisory_xact_lock\(hashtextextended\(lock_identity, 0\)\)/.test(sql)) {
      return { rows: [] }
    }
    if (/^WITH requested AS .* JOIN administrative_events f /.test(sql)) return { rows: [] }
    match = sql.match(/^WITH batch_values \(([^)]*)\) AS .* INSERT INTO administrative_events /)
    if (match) return { rows: this.appendEvents(inTransaction(), match[1]!.split(', '), values) }

    // Users.
    if (sql === 'INSERT INTO users(id) VALUES ($1)') {
      await this.beforeStatement('insert')
      inTransaction().createdUsers.push(String(values[0]))
      return { rows: [] }
    }
    if (sql === `UPDATE users SET lifecycle_state = 'retired' WHERE id = $1`) {
      await this.beforeStatement('lock')
      await this.lock(inTransaction(), `user ${String(values[0])}`, 'exclusive')
      inTransaction().retiredUsers.push(String(values[0]))
      return { rows: [] }
    }
    throw new Error(`the in-memory grant store does not know this statement: ${sql}`)
  }

  private appendEvents(transaction: Transaction, columns: string[], values: unknown[]): Row[] {
    const rows: Row[] = []
    // The last value is the event family.
    for (let start = 0; start + columns.length < values.length; start += columns.length) {
      const event = Object.fromEntries(columns.map((name, i) => [name, values[start + i]]))
      const subject = event.target_user_id ?? event.team_id
      transaction.events.push(`${event.action} ${event.target_ref} ${subject}`)
      this.eventSequence += 1
      rows.push({ ...event, stream_sequence: String(this.eventSequence) })
    }
    return rows
  }
}

let current: InMemoryGrantStore | null = null

/** The store that `src/db.js` uses from now on. */
export function useGrantStore(store: InMemoryGrantStore): void {
  current = store
}

/**
 * `src/db.js` with its pool on the current store. The real `withTransaction`
 * and carrier functions run against it. For `vi.mock('../src/db.js')`.
 */
export function onGrantStore(actual: Db): Db {
  const store = (): InMemoryGrantStore => {
    if (!current) throw new Error('no in-memory grant store is in use')
    return current
  }
  const pool = {
    query: (text: string, values?: unknown[]) => store().pool.query(text, values),
    connect: () => store().pool.connect(),
  } as unknown as Db['pool']
  return {
    ...actual,
    pool,
    withTransaction: ((work, _pool, options) =>
      actual.withTransaction(work, pool, options)) as Db['withTransaction'],
  }
}
