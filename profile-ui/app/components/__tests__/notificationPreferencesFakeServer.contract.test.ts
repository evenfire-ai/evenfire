import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ProfileApiError } from '@lib/api'
import type { NotificationPreferenceMedium } from '@/app/types/profile'
import {
  type FakeRow,
  type FakeServer,
  SERVER_ACCOUNT_ID_RE,
  applyPut,
} from './__fixtures__/notificationPreferencesFakeServer'

type TableRow = {
  medium: NotificationPreferenceMedium | null
  account: string | null
  fallback: boolean
}

type PutCase = {
  id: string
  stored: TableRow | null
  active: Array<{ ref: string; medium: NotificationPreferenceMedium }>
  body: Record<string, unknown>
  expect:
    | {
        status: 200
        stored: TableRow
        view: {
          preferredMedium: NotificationPreferenceMedium | null
          preferredAccountId: string | null
          channelFallbackEnabled: boolean
          verifiedMedia: NotificationPreferenceMedium[]
        }
      }
    | { status: 400 | 409; error: string }
}

// Read at runtime, not imported: the image build type-checks this file with
// only profile-ui/ in its context, where the repository contract is absent.
// jsdom gives import.meta.url a non-file scheme, so resolve from the package root.
const table = JSON.parse(
  readFileSync(
    resolve(process.cwd(), '../tests/contracts/notification-preferences-put-cases.json'),
    'utf8'
  )
) as { cases: PutCase[] }

// '@unknown' is a well-formed id that names no account of the user.
const UNKNOWN_ACCOUNT_ID = '7c6b0e8e-3f0a-4d55-9d0c-000000000000'

// Every other '@' ref of the table gets a UUID, as control-api requires of a
// preferredAccountId: the 12-digit index of the ref in the sorted list of refs,
// so the map does not depend on the order of the cases.
const REF_ACCOUNT_IDS = new Map(
  [
    ...new Set(
      table.cases.flatMap(testCase => [
        ...testCase.active.map(account => `@${account.ref}`),
        testCase.stored?.account,
        testCase.body.preferredAccountId,
        testCase.expect.status === 200 ? testCase.expect.stored.account : null,
        testCase.expect.status === 200 ? testCase.expect.view.preferredAccountId : null,
      ])
    ),
  ]
    .filter(
      (ref): ref is string => typeof ref === 'string' && ref.startsWith('@') && ref !== '@unknown'
    )
    .sort()
    .map((ref, index): [string, string] => [
      ref,
      `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    ])
)

function accountId(ref: string | null): string | null {
  if (ref === null || !ref.startsWith('@')) return ref
  if (ref === '@unknown') return UNKNOWN_ACCOUNT_ID
  const id = REF_ACCOUNT_IDS.get(ref)
  if (id === undefined) throw new Error(`no account id for ${ref}`)
  return id
}

function resolveBody(body: Record<string, unknown>): Record<string, unknown> {
  if (typeof body.preferredAccountId !== 'string') return { ...body }
  return { ...body, preferredAccountId: accountId(body.preferredAccountId) }
}

function toFakeRow(row: TableRow | null): FakeRow | null {
  return row && { medium: row.medium, accountId: accountId(row.account), fallback: row.fallback }
}

describe('Profile UI notification preferences fake server', () => {
  it('the fake answers every PUT case as the table says', () => {
    let checked = 0
    let idsChecked = 0
    for (const testCase of table.cases) {
      const server: FakeServer = {
        row: toFakeRow(testCase.stored),
        accounts: testCase.active.map(account => ({
          id: accountId(`@${account.ref}`)!,
          medium: account.medium,
          disabled: false,
        })),
      }
      for (const account of server.accounts) {
        expect(account.id, testCase.id).toMatch(SERVER_ACCOUNT_ID_RE)
        idsChecked += 1
      }
      if (server.row?.accountId) {
        expect(server.row.accountId, testCase.id).toMatch(SERVER_ACCOUNT_ID_RE)
        idsChecked += 1
      }
      const before = structuredClone(server.row)
      const expected = testCase.expect
      if (expected.status === 200) {
        const view = applyPut(server, resolveBody(testCase.body))
        expect(server.row, testCase.id).toStrictEqual(toFakeRow(expected.stored))
        expect(view, testCase.id).toStrictEqual({
          ...expected.view,
          preferredAccountId: accountId(expected.view.preferredAccountId),
        })
      } else {
        let thrown: unknown = null
        try {
          applyPut(server, resolveBody(testCase.body))
        } catch (err) {
          thrown = err
        }
        expect(thrown, testCase.id).toBeInstanceOf(ProfileApiError)
        expect((thrown as ProfileApiError).status, testCase.id).toBe(expected.status)
        expect((thrown as ProfileApiError).code, testCase.id).toBe(expected.error)
        expect(server.row, testCase.id).toStrictEqual(before)
      }
      checked += 1
    }
    expect(checked).toBeGreaterThan(0)
    expect(checked).toBe(table.cases.length)
    expect(idsChecked).toBeGreaterThan(0)
  })
})
