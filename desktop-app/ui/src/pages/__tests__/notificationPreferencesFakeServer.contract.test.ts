// @vitest-environment node
import { afterAll, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { STATUS_CODES } from 'node:http'
import { AuthClient } from '../../../../src/authClient'
import { ApiError } from '../../../../src/httpClient'
import type { UpdateNotificationPreferencesInput } from '../../../../src/types'
import { wrapLikeElectronIpc } from '../../hooks/domain/__tests__/__fixtures__/ipcErrors'
import {
  type FakeAccount,
  type FakeMedium,
  type FakeStoredRow,
  NOTIFICATION_PREFERENCES_UPDATE_CHANNEL,
  createNotificationPreferencesFakeServer,
  rejection,
} from './__fixtures__/notificationPreferencesFakeServer'

vi.mock('../../../../src/config.js', () => ({
  config: {
    externalRestApiBaseUrl: 'http://rest',
    requestTimeoutMs: 60000,
  },
}))

const SESSION_TOKEN = 'fixture-session-token'

/**
 * Pins the Desktop fake server to the shared PUT case table, which control-api
 * runs on real PostgreSQL. The fake takes no table; this test loads it, seeds
 * the fake with each case's stored row and active accounts, sends the case's
 * body and compares the answer and the stored row with the table.
 */

type CaseRow = { medium: FakeMedium | null; account: string | null; fallback: boolean }

type PutCase = {
  id: string
  stored: CaseRow | null
  active: Array<{ ref: string; medium: FakeMedium }>
  body: Record<string, unknown>
  expect:
    | {
        status: 200
        stored: CaseRow
        view: {
          preferredMedium: FakeMedium | null
          preferredAccountId: string | null
          channelFallbackEnabled: boolean
          verifiedMedia: FakeMedium[]
        }
      }
    | { status: 400 | 409; error: string }
}

const table = JSON.parse(
  readFileSync(
    new URL(
      '../../../../../tests/contracts/notification-preferences-put-cases.json',
      import.meta.url
    ),
    'utf8'
  )
) as { cases: PutCase[] }

const UNKNOWN_ACCOUNT_ID = '00000000-0000-4000-8000-00000000ffff'

function accountIds(testCase: PutCase): Map<string, string> {
  const ids = new Map<string, string>()
  testCase.active.forEach((account, index) => {
    ids.set(`@${account.ref}`, `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`)
  })
  ids.set('@unknown', UNKNOWN_ACCOUNT_ID)
  return ids
}

function resolveRef(value: unknown, ids: Map<string, string>): unknown {
  if (typeof value !== 'string' || !value.startsWith('@')) return value
  const id = ids.get(value)
  if (!id) throw new Error(`unknown account reference ${value}`)
  return id
}

function resolveRow(row: CaseRow, ids: Map<string, string>): FakeStoredRow {
  return { ...row, account: resolveRef(row.account, ids) as string | null }
}

/** Seeds a fake with the case's stored row and active accounts, and resolves its body. */
function seed(testCase: PutCase) {
  const ids = accountIds(testCase)
  const active: FakeAccount[] = testCase.active.map(account => ({
    id: ids.get(`@${account.ref}`)!,
    medium: account.medium,
  }))
  const storedBefore = testCase.stored ? resolveRow(testCase.stored, ids) : null
  const server = createNotificationPreferencesFakeServer({ stored: storedBefore, active })
  const body = Object.fromEntries(
    Object.entries(testCase.body).map(([key, value]) => [
      key,
      key === 'preferredAccountId' ? resolveRef(value, ids) : value,
    ])
  )
  return { ids, storedBefore, server, body }
}

let casesRun = 0

describe('Desktop notification preferences fake server', () => {
  afterAll(() => {
    // Every case of the table ran, none was filtered or skipped.
    expect(casesRun).toBe(table.cases.length)
  })

  it('loads a non-empty case table', () => {
    expect(table.cases.length).toBeGreaterThan(0)
  })

  it.each(table.cases.map(testCase => [testCase.id, testCase] as const))(
    'the Desktop fake answers every PUT case as the table says: %s',
    (_id, testCase) => {
      const { ids, storedBefore, server, body } = seed(testCase)

      const result = server.put(body)
      casesRun += 1

      if (testCase.expect.status === 200) {
        expect(result).toStrictEqual({
          status: 200,
          view: {
            ...testCase.expect.view,
            preferredAccountId: resolveRef(testCase.expect.view.preferredAccountId, ids),
          },
        })
        expect(server.storedRow()).toStrictEqual(resolveRow(testCase.expect.stored, ids))
      } else {
        expect(result).toStrictEqual({
          status: testCase.expect.status,
          error: testCase.expect.error,
        })
        // A rejected request leaves the row, or its absence, as it was.
        expect(server.storedRow()).toStrictEqual(storedBefore)
      }
    }
  )

  it('the fake rejects as the renderer receives a refused PUT', async () => {
    // The real producer: External REST relays control-api's refusal as the
    // status, its standard text and `{ "error": "<code>" }`; the real
    // AuthClient turns it into the main-process error, which Electron's
    // ipcRenderer.invoke wraps before the renderer sees it.
    const refusedCases = table.cases.filter(testCase => testCase.expect.status !== 200)
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)
    let refusedRun = 0
    try {
      for (const testCase of refusedCases) {
        const expected = testCase.expect as { status: 400 | 409; error: string }
        const { server, body } = seed(testCase)
        const fakeResult = server.put(body)
        if (fakeResult.status === 200) {
          throw new Error(`${testCase.id}: the fake accepted a PUT the table refuses`)
        }
        fetchMock.mockResolvedValueOnce(
          new Response(JSON.stringify({ error: expected.error }), {
            status: expected.status,
            statusText: STATUS_CODES[expected.status],
            headers: { 'content-type': 'application/json' },
          })
        )
        const mainProcessError = await new AuthClient()
          .updateNotificationPreferences(SESSION_TOKEN, body as UpdateNotificationPreferencesInput)
          .then(
            () => {
              throw new Error(`${testCase.id}: the real AuthClient resolved a refused PUT`)
            },
            (error: unknown) => error
          )
        expect(mainProcessError, testCase.id).toBeInstanceOf(ApiError)
        expect(rejection(fakeResult).message, testCase.id).toBe(
          wrapLikeElectronIpc(NOTIFICATION_PREFERENCES_UPDATE_CHANNEL, mainProcessError as ApiError)
            .message
        )
        refusedRun += 1
      }
    } finally {
      vi.unstubAllGlobals()
    }
    expect(refusedRun).toBeGreaterThan(0)
    expect(refusedRun).toBe(refusedCases.length)
    expect(fetchMock).toHaveBeenCalledTimes(refusedRun)
  })
})
