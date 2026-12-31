import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import pino from 'pino'
import { withTransaction } from '../src/db.js'
import { rootLogger } from '../src/observability/logger.js'
import { type AccountChange, logAccountChange } from '../src/services/identity/accountChangeLog.js'

// The root logger is silent under test unless a level is set before it is built.
const configuredLevel = vi.hoisted(() => {
  const level = process.env.LOG_LEVEL
  process.env.LOG_LEVEL = 'info'
  return level
})

const USER_ID = '3f0c1f4a-8d2e-4b8a-9a57-1c2d3e4f5a6b'
const ACTOR_ID = '9A8B7C6D-5E4F-4A3B-8C2D-1E0F9A8B7C6D'

/** The destination of the real root logger, so that redaction has run. */
const destination = (rootLogger as unknown as Record<symbol, { write: (line: string) => boolean }>)[
  pino.symbols.streamSym
]!

let lines: string[]
let events: string[]

beforeEach(() => {
  lines = []
  events = []
  vi.spyOn(destination, 'write').mockImplementation(line => {
    lines.push(line)
    events.push('line')
    return true
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(() => {
  if (configuredLevel === undefined) delete process.env.LOG_LEVEL
  else process.env.LOG_LEVEL = configuredLevel
})

const change: AccountChange = {
  action: 'promote',
  userId: USER_ID,
  actorKind: 'canonical_admin',
  actorId: ACTOR_ID,
  generation: '7',
}

function written(): Record<string, unknown> {
  expect(lines).toHaveLength(1)
  return JSON.parse(lines[0]!) as Record<string, unknown>
}

describe('the log of account changes', () => {
  it('writes one info line that the redaction of the root logger leaves whole', () => {
    logAccountChange(change)

    expect(written()).toMatchObject({
      level: 30,
      svc: 'control-api',
      event: 'account_authority_changed',
      action: 'promote',
      userId: USER_ID,
      actorKind: 'canonical_admin',
      actorId: ACTOR_ID,
      generation: '7',
    })
  })

  it.each([
    'promote',
    'demote',
    'retire',
    'restore',
    'password_change',
    'email_change',
    'first_setup',
    'invitation_accepted',
    'recovery',
    'recovery_with_new_credential',
    'activation',
    'channel_exclusion',
  ] as const)('writes the action %s', action => {
    logAccountChange({ ...change, action })

    expect(written().action).toBe(action)
  })

  it('says when it is not known whether the change was made', () => {
    logAccountChange({ ...change, outcome: 'unknown' })

    expect(written()).toMatchObject({
      level: 40,
      event: 'account_authority_changed',
      action: 'promote',
      userId: USER_ID,
      outcome: 'unknown',
    })
  })

  it.each(['control_admin', 'canonical_admin', 'platform_user'] as const)(
    'writes the actor %s with its id',
    actorKind => {
      logAccountChange({ ...change, actorKind, actorId: ACTOR_ID })

      expect(written()).toMatchObject({ actorKind, actorId: ACTOR_ID })
    }
  )

  it('writes a restored database without an account, also when one is forced in', () => {
    const restored = {
      action: 'database_restore',
      userId: null,
      actorKind: 'deployment_operator',
      actorId: null,
      generation: null,
    } as const
    logAccountChange(restored)
    logAccountChange({ ...restored, userId: USER_ID } as unknown as AccountChange)

    expect(lines).toHaveLength(2)
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ action: 'database_restore', userId: null })
    }
  })

  it('writes a deployment operator without an id, also when one is forced in', () => {
    logAccountChange({
      action: 'recovery',
      userId: USER_ID,
      actorKind: 'deployment_operator',
      actorId: null,
      generation: null,
    })
    logAccountChange({
      action: 'recovery',
      userId: USER_ID,
      actorKind: 'deployment_operator',
      actorId: ACTOR_ID,
      generation: null,
    } as unknown as AccountChange)

    expect(lines).toHaveLength(2)
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({
        actorKind: 'deployment_operator',
        actorId: null,
        generation: null,
      })
    }
  })

  it.each([
    ['an address', 'person@example.test'],
    ['a name', 'Fixture Person'],
    ['text around an id', `${USER_ID} fixture`],
    ['an id behind text', `fixture ${USER_ID}`],
    ['nothing', ''],
    ['a missing value', undefined],
    ['a list that prints as an id', [USER_ID]],
  ])('writes invalid_id in place of %s', (_, value) => {
    logAccountChange({ ...change, userId: value as string })
    logAccountChange({ ...change, actorId: value as string })

    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toMatchObject({ userId: 'invalid_id', actorId: ACTOR_ID })
    expect(JSON.parse(lines[1]!)).toMatchObject({ userId: USER_ID, actorId: 'invalid_id' })
    for (const line of lines) expect(line).not.toContain('fixture')
  })

  it.each([
    ['text', 'person@example.test'],
    ['digits with text behind', '7 fixture'],
    ['digits with text before', 'fixture 7'],
    ['a number', 7],
  ])('writes invalid_generation in place of %s', (_, value) => {
    logAccountChange({ ...change, generation: value as string })

    expect(written()).toMatchObject({ userId: USER_ID, generation: 'invalid_generation' })
  })

  it('writes no field that the change does not name', () => {
    // A field that the redaction does not know, so only the line can keep it out.
    logAccountChange({ ...change, displayName: 'Fixture Person' } as AccountChange)

    expect(Object.keys(written()).sort()).toEqual(
      [
        'action',
        'actorId',
        'actorKind',
        'event',
        'generation',
        'level',
        'module',
        'msg',
        'svc',
        'time',
        'userId',
      ].sort()
    )
  })

  it('does not throw when the logger does', () => {
    const write = vi.spyOn(destination, 'write').mockImplementation(() => {
      throw new Error('the log destination is gone')
    })

    expect(() => logAccountChange(change)).not.toThrow()
    expect(write).toHaveBeenCalledOnce()
  })

  it('has types without room for another action, actor or field', () => {
    const rejected: AccountChange[] = [
      // @ts-expect-error not one of the actions
      { ...change, action: 'rename' },
      // @ts-expect-error not one of the actor kinds
      { ...change, actorKind: 'system' },
      // @ts-expect-error a deployment operator has no id
      { ...change, actorKind: 'deployment_operator' },
      // @ts-expect-error every other actor has one
      { ...change, actorId: null },
      // @ts-expect-error every other action has an account
      { ...change, userId: null },
      {
        ...change,
        // @ts-expect-error there is no field for an address
        email: 'person@example.test',
      },
    ]

    expect(rejected).toHaveLength(6)
  })
})

// A writer logs after its transaction has committed. These cases run the real
// transaction helper over a pool that only records the statements.
describe('the order of a change and its line', () => {
  function recordingPool() {
    const client = Object.assign(new EventEmitter(), {
      query: async (text: string) => {
        events.push(text)
        return { rows: [], rowCount: 0 }
      },
      release: () => {},
    })
    return { connect: async () => client } as unknown as Parameters<typeof withTransaction>[1]
  }

  async function writer(work: () => Promise<void>): Promise<void> {
    await withTransaction(work, recordingPool())
    logAccountChange(change)
  }

  it('writes the line after the commit', async () => {
    await writer(async () => {
      events.push('write')
    })

    expect(events).toEqual(['BEGIN', 'write', 'COMMIT', 'line'])
  })

  it('leaves no line for a change that was rolled back', async () => {
    await expect(
      writer(async () => {
        events.push('write')
        throw new Error('refused')
      })
    ).rejects.toThrow('refused')

    expect(events).toEqual(['BEGIN', 'write', 'ROLLBACK'])
    expect(lines).toEqual([])
  })
})
