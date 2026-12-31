import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { ADA, BO, CLEO } from '../../../components/__tests__/fixtures/administrators'
import {
  held,
  stubControlApi,
  timedOut,
} from '../../../components/__tests__/fixtures/controlApiStub'
import { clearAdminAuthToken, setControlUIReadPrincipal } from '../../api'
import { subscribeRootToast } from '../../rootToast'
import { useOnboardingMail } from '../useOnboardingMail'

const MAIL = (id: string) => `POST /admin/control-admins/${id}/onboarding-email`
const bo = { userId: BO, generation: '9007199254740994', email: 'bo@example.com' }
const cleo = { userId: CLEO, generation: '3', email: 'cleo@example.com' }

// sendOnboardingEmail in control-api/src/routes/admin/administratorInvitations.ts.
const SENT = { body: { sent: true } }
const refusal = (error: string, status: number) => ({ status, body: { error } })
/** What control-api/src/http/errorHandler.ts makes of an error. */
const failed = (error: string, status: number) => ({
  status,
  body: { error, correlationId: 'fixture' },
})
const tooOld = {
  status: 501,
  body: {
    error: 'onboarding_email_not_supported',
    message:
      'The service that sends the emails does not have this one yet. It has to be updated ' +
      'first, so trying again does not help. The person is an administrator all the same.',
  },
}

let api: ReturnType<typeof stubControlApi>
const keysOf = (id: string) => api.sent(MAIL(id)).map(({ headers }) => headers['Idempotency-Key'])

beforeEach(() => {
  api = stubControlApi({ [MAIL(BO)]: SENT, [MAIL(CLEO)]: SENT })
})

afterEach(() => {
  cleanup()
  expect(api.unexpected).toEqual([])
  vi.unstubAllGlobals()
})

type Answer = Parameters<ReturnType<typeof stubControlApi>['on']>[1]

const ALL_THE_SAME = 'This person is an administrator all the same.'
const KEEPS: [string, Answer, RegExp][] = [
  [
    '503 member_registration_unavailable',
    failed('member_registration_unavailable', 503),
    /^The email could not be sent this time\..*the same email can arrive twice/,
  ],
  ['503 identity_busy', failed('identity_busy', 503), /^No email was sent this time\..*Try again/],
  ['a timeout', () => Promise.reject(timedOut()), /not certain.*the same email can arrive twice/],
  [
    'a broken connection',
    () => Promise.reject(new TypeError('Failed to fetch')),
    /not certain.*the same email can arrive twice/,
  ],
  ['502', { status: 502, body: { error: 'Bad gateway' } }, /not certain/],
  ['504', { status: 504, body: { error: 'Gateway timeout' } }, /not certain/],
]
const NEW_KEY: [string, Answer, RegExp][] = [
  ['500', failed('Internal Server Error', 500), /^No email was sent this time\..*daily limit/],
  [
    '503 member_registration_misconfigured',
    failed('member_registration_misconfigured', 503),
    /^No email was sent this time\..*not set up correctly/,
  ],
  [
    '501 onboarding_email_not_supported',
    tooOld,
    // Not the message of the answer, which formatApiError puts behind the status.
    /^No email was sent this time\. The service .*has to be updated first, so trying again does not help/,
  ],
  [
    '409 idempotency_key_reused',
    refusal('idempotency_key_reused', 409),
    /^No email was sent this time\..*Try again/,
  ],
  [
    '400 invalid_retirement_input',
    refusal('invalid_retirement_input', 400),
    /^No email was sent this time\. This person .* all the same\. 400 .*invalid_retirement_input$/,
  ],
]
// Whether they still administer is what nobody knows after these.
const NEW_KEY_AND_NOBODY_KNOWS: [string, Answer, RegExp][] = [
  [
    '409 target_changed',
    refusal('target_changed', 409),
    /^No email was sent this time\. This account was changed.*changes nothing about who is an administrator/,
  ],
  [
    '503 authority_unverifiable',
    refusal('authority_unverifiable', 503),
    /^No email was sent this time\..*cannot verify/,
  ],
  [
    '409 unified_accounts_required',
    refusal('unified_accounts_required', 409),
    /^No email was sent this time\..*Reload the page/,
  ],
]

/** Presses the button, gets the answer, and presses it again. */
async function twice(answer: Answer) {
  const { result } = renderHook(() => useOnboardingMail())
  api.on(MAIL(BO), answer)
  await act(async () => expect(await result.current.send(bo)).toBe(false))
  const text = result.current.failure?.text
  api.on(MAIL(BO), SENT)
  await act(async () => expect(await result.current.send(bo)).toBe(true))
  const [first, second] = keysOf(BO)
  return { text, first, second, result }
}

describe('the mail to a new administrator', () => {
  it('sends who was shown, and a key', async () => {
    const { result } = renderHook(() => useOnboardingMail())
    await act(async () => expect(await result.current.send(bo)).toBe(true))
    expect(api.sent(MAIL(BO))).toEqual([
      {
        route: MAIL(BO),
        body: { observedGeneration: '9007199254740994', observedEmail: 'bo@example.com' },
        headers: expect.objectContaining({ 'Idempotency-Key': expect.any(String) }),
      },
    ])
    expect(result.current).toMatchObject({ failure: null, sendingTo: null })
  })

  it.each(KEEPS)('%s: the next attempt sends the same mail', async (_name, answer, says) => {
    const { text, first, second, result } = await twice(answer)
    expect(second).toBe(first)
    expect(text).toMatch(says)
    expect(text).toContain(ALL_THE_SAME)
    expect(result.current.failure).toBeNull()
  })

  it.each(NEW_KEY)('%s: the next attempt is a new mail', async (_name, answer, says) => {
    const { text, first, second } = await twice(answer)
    expect(second).not.toBe(first)
    expect(text).toMatch(says)
    expect(text).toContain(ALL_THE_SAME)
  })

  it.each(NEW_KEY_AND_NOBODY_KNOWS)(
    '%s: a new mail, and no word that they still administer',
    async (_name, answer, says) => {
      const { text, first, second } = await twice(answer)
      expect(second).not.toBe(first)
      expect(text).toMatch(says)
      expect(text).not.toMatch(/all the same|invitation/i)
    }
  )

  it('no failure speaks of an invitation or of a change that was not made', async () => {
    for (const [, answer] of [...KEEPS, ...NEW_KEY, ...NEW_KEY_AND_NOBODY_KNOWS]) {
      expect((await twice(answer)).text).not.toMatch(/invitation|nothing was changed/i)
    }
  })

  describe('after an attempt whose mail may have gone out', () => {
    const LOST = [KEEPS[0], KEEPS[2], KEEPS[3], KEEPS[4], KEEPS[5]]
    const refusals = [KEEPS[0], KEEPS[1], ...NEW_KEY, ...NEW_KEY_AND_NOBODY_KNOWS]

    const textsOf = async (answers: Answer[]) => {
      const { result, unmount } = renderHook(() => useOnboardingMail())
      const texts: (string | undefined)[] = []
      for (const answer of answers) {
        api.on(MAIL(BO), answer)
        await act(async () => void (await result.current.send(bo)))
        texts.push(result.current.failure?.text)
      }
      unmount()
      return texts
    }

    it.each(refusals)('%s says that an earlier one may have arrived', async (_name, answer) => {
      for (const [, lost] of LOST) {
        const [first, second, third] = await textsOf([lost, answer, answer])
        expect(first).not.toContain('An earlier one')
        expect(second).toMatch(/sent this time\. An earlier one may have arrived\. /)
        // Also with a new key, which does not make the first mail undone.
        expect(third).toMatch(/sent this time\. An earlier one may have arrived\. /)
      }
    })

    it('nobody says it when none was, and after a success it is over', async () => {
      const refused = failed('Internal Server Error', 500)
      const texts = await textsOf([KEEPS[1][1], refused, refused, KEEPS[2][1], SENT, refused])
      for (const text of [texts[1], texts[2], texts[5]]) {
        expect(text).toMatch(/^No email was sent this time\. The service/)
      }
    })
  })

  describe('the key over several attempts', () => {
    const unavailable = failed('member_registration_unavailable', 503)
    const busy = failed('identity_busy', 503)
    const nobody = () => Promise.reject(timedOut())

    /** Each different key as a letter, in the order in which they were sent. */
    const pattern = () => {
      const keys = keysOf(BO)
      const different = [...new Set(keys)]
      return keys.map(key => 'ABCDE'[different.indexOf(key)]).join('')
    }

    it.each<[string, Answer[], string]>([
      ['a second member_registration_unavailable', [unavailable, unavailable, SENT], 'AAB'],
      ['the new key too', Array(5).fill(unavailable), 'AABBC'],
      ['not a lost answer', [nobody, nobody, nobody, SENT], 'AAAA'],
      ['not identity_busy', [busy, busy, busy, SENT], 'AAAA'],
      ['not one after other answers', [nobody, busy, unavailable, SENT], 'AAAA'],
      ['also with those in between', [unavailable, nobody, busy, unavailable, SENT], 'AAAAB'],
      ['not one before and one after a success', [unavailable, SENT, unavailable, SENT], 'AABB'],
    ])('is given up after: %s', async (_name, answers, expected) => {
      const { result } = renderHook(() => useOnboardingMail())
      for (const answer of answers) {
        api.on(MAIL(BO), answer)
        await act(async () => void (await result.current.send(bo)))
      }
      expect(pattern()).toBe(expected)
    })

    it('domain rejected, setting repaired, pressed again', async () => {
      // As administratorOnboarding.ts does: the receipt of a key keeps the address of Control UI
      // from its first request, and memberRegistrationEnrollment.ts makes a 503 of a rejected one.
      let configured = 'rejected'
      const receipts = new Map<string, string>()
      api.on(MAIL(BO), ({ headers }) => {
        const key = headers['Idempotency-Key']
        if (!receipts.has(key)) receipts.set(key, configured)
        return receipts.get(key) === 'rejected' ? unavailable : SENT
      })
      const { result } = renderHook(() => useOnboardingMail())
      const press = async () => {
        let sent: boolean | undefined
        await act(async () => {
          sent = await result.current.send(bo)
        })
        return sent
      }
      expect(await press()).toBe(false)
      configured = 'repaired'
      expect(await press()).toBe(false)
      expect(await press()).toBe(true)
    })
  })

  it('after a success the next one is a new mail', async () => {
    const { first, second } = await twice(tooOld)
    const { result } = renderHook(() => useOnboardingMail())
    await act(async () => expect(await result.current.send(bo)).toBe(true))
    await act(async () => expect(await result.current.send(bo)).toBe(true))
    expect(new Set([...keysOf(BO), first, second]).size).toBe(4)
  })

  it('a kept key is for one person and one address', async () => {
    const { result } = renderHook(() => useOnboardingMail())
    const nobody = () => Promise.reject(timedOut())
    api.on(MAIL(BO), nobody)
    api.on(MAIL(CLEO), nobody)
    await act(async () => void (await result.current.send(bo)))
    await act(async () => void (await result.current.send(cleo)))
    await act(async () => void (await result.current.send({ ...bo, email: 'bo@example.org' })))
    // Another number alone, after a demotion and a promotion, is the same mail.
    await act(async () => void (await result.current.send({ ...bo, generation: '7' })))
    const [first, elsewhere, again] = keysOf(BO)
    expect(again).toBe(first)
    expect(new Set([first, elsewhere, ...keysOf(CLEO)]).size).toBe(3)
  })

  it('sends one at a time and says to whom', async () => {
    const answer = held()
    api.on(MAIL(BO), answer.answer)
    const { result } = renderHook(() => useOnboardingMail())
    await act(async () => {
      void result.current.send(bo)
      void result.current.send(bo)
      void result.current.send(cleo)
    })
    expect(result.current.sendingTo).toBe(BO)
    await act(async () => answer.resolve(SENT))
    expect(result.current.sendingTo).toBeNull()
    expect(api.writes()).toHaveLength(1)
  })

  describe('an answer that comes after the page was left', () => {
    const toast = vi.fn()
    let unsubscribe = () => {}
    beforeEach(() => {
      toast.mockClear()
      unsubscribe = subscribeRootToast(toast)
      setControlUIReadPrincipal(ADA, 'admin')
    })
    afterEach(() => {
      unsubscribe()
      clearAdminAuthToken()
    })

    async function late(answer: { status?: number; body: unknown }, meanwhile = () => {}) {
      const open = held()
      const onFailure = vi.fn()
      api.on(MAIL(BO), open.answer)
      const { result, unmount } = renderHook(() => useOnboardingMail(onFailure))
      let sent: Promise<boolean> | undefined
      act(() => {
        sent = result.current.send(bo)
      })
      await waitFor(() => expect(api.writes()).toHaveLength(1))
      unmount()
      meanwhile()
      open.resolve(answer)
      // The page that is gone does nothing with it.
      expect(await sent).toBe(false)
      expect(onFailure).not.toHaveBeenCalled()
    }

    it('is a toast that names the address when it was sent', async () => {
      await late(SENT)
      expect(toast.mock.calls).toEqual([
        ['Email about admin access sent to bo@example.com.', { tone: 'success' }],
      ])
    })

    it('is a toast with the reason when it failed, long enough to read it', async () => {
      await late(refusal('target_changed', 409))
      expect(toast.mock.calls).toEqual([
        [
          expect.stringMatching(/^bo@example\.com: No email was sent this time\. This account was/),
          { tone: 'error', durationMs: 15_000 },
        ],
      ])
    })

    it.each([[SENT], [refusal('target_changed', 409)]])(
      'is not shown to whoever sees the page after signing out: %j',
      async answer => {
        await late(answer, clearAdminAuthToken)
        expect(toast).not.toHaveBeenCalled()
      }
    )

    const signInAs = (id: string) => () => {
      clearAdminAuthToken()
      setControlUIReadPrincipal(id, 'admin')
    }

    it.each([
      ['not the next one in the same tab', CLEO, SENT, 0],
      ['not the next one in the same tab', CLEO, refusal('target_changed', 409), 0],
      ['also after signing in again', ADA, SENT, 1],
      ['also after signing in again', ADA, refusal('target_changed', 409), 1],
    ])('is only for the person who asked, %s: %s, %j', async (_name, next, answer, times) => {
      await late(answer, signInAs(next))
      expect(toast).toHaveBeenCalledTimes(times)
    })

    it('is not shown twice when the session has ended', async () => {
      await late(refusal('admin_proof_stale', 401))
      expect(toast).not.toHaveBeenCalled()
    })

    it('belongs to the page as long as it is there', async () => {
      const { result } = renderHook(() => useOnboardingMail())
      await act(async () => expect(await result.current.send(bo)).toBe(true))
      api.on(MAIL(BO), refusal('target_changed', 409))
      await act(async () => expect(await result.current.send(bo)).toBe(false))
      expect(toast).not.toHaveBeenCalled()
    })
  })

  it('an ended session leads to the sign-in and shows no text', async () => {
    const { text } = await twice(refusal('admin_proof_stale', 401))
    expect(text).toBeUndefined()
  })
})
