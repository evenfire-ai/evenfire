/**
 * The name taken from a Slack user object and the label each id gets inside one
 * delivery. The user objects and their names are the table mcp-host reads too.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { SlackDeliveryNames, normalizeSlackName, slackPersonName } from '../slackNames'

const TABLE = JSON.parse(
  readFileSync(path.join(__dirname, '../../../tests/contracts/slack-readable-names.json'), 'utf8')
) as { names: Array<{ case: string; user: { id: string }; name: string | null }> }

const REMOVED = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}<>]/u

function names(users: Array<[string, string | null]>, order = users.map(([id]) => id)) {
  const facts = {
    users: new Map(users),
    userKinds: new Map(),
    channels: new Map(),
    selfUserId: null,
  }
  return new SlackDeliveryNames(order, facts, 'D0DIRECT001')
}

function codePoints(text: string): number {
  return [...text].length
}

describe('Slack names and labels', () => {
  it('the shared table has rows', () => {
    expect(TABLE.names.length).toBeGreaterThan(15)
  })

  it.each(TABLE.names)('shared table: $case', ({ user, name }) => {
    expect(slackPersonName(user)).toBe(name)
    const label = names([[user.id, slackPersonName(user)]]).labelOf(user.id)
    expect(label).toBe(name ?? 'unnamed account')
    expect(codePoints(label)).toBeGreaterThan(0)
    expect(codePoints(label)).toBeLessThanOrEqual(80)
    expect(label).not.toMatch(REMOVED)
  })

  it.each([null, undefined, 'Ana', 7, [], [{ real_name: 'Ana' }]])(
    'a value that is no user object has no name (%j)',
    user => {
      expect(slackPersonName(user)).toBeNull()
    }
  )

  it.each([
    ['a\r\nb', 'a b'],
    ['a\u2028b\u2029c', 'a b c'],
    ['a\u0085b', 'a b'],
    ['a\u0000b', 'ab'],
    ['\ufeffAna\u2060', 'Ana'],
    ['\u200b\u3164', null],
    ['<>', null],
    ['', null],
  ])('normalizes %j to %j', (raw, expected) => {
    expect(normalizeSlackName(raw)).toBe(expected)
  })

  it('two ids with one name get different labels, in request order', () => {
    const users: Array<[string, string | null]> = [
      ['U0PERSON001', 'Ana'],
      ['U0PERSON002', 'Ana'],
      ['U0PERSON003', 'Ana'],
    ]
    const first = names(users)
    expect(users.map(([id]) => first.labelOf(id))).toEqual(['Ana', 'Ana (2)', 'Ana (3)'])
    const reversed = names(users, ['U0PERSON003', 'U0PERSON002', 'U0PERSON001'])
    expect(users.map(([id]) => reversed.labelOf(id))).toEqual(['Ana (3)', 'Ana (2)', 'Ana'])
  })

  it('a person who named themself like a numbered or an unnamed label takes only that label', () => {
    const labels = names([
      ['U0PERSON001', 'Ana (2)'],
      ['U0PERSON002', 'Ana'],
      ['U0PERSON003', 'Ana'],
      ['U0PERSON004', 'unnamed account'],
      ['U0PERSON005', null],
      ['U0PERSON006', 'Ana (2)'],
    ])
    expect([1, 2, 3, 4, 5, 6].map(number => labels.labelOf(`U0PERSON00${number}`))).toEqual([
      'Ana (2)',
      'Ana',
      'Ana (3)',
      'unnamed account',
      'unnamed account (2)',
      'Ana (2) (2)',
    ])
  })

  it('an id the lookup did not answer gets the unnamed label', () => {
    const labels = names([], ['U0PERSON001', 'U0PERSON002'])
    expect(labels.labelOf('U0PERSON001')).toBe('unnamed account')
    expect(labels.labelOf('U0PERSON002')).toBe('unnamed account (2)')
  })

  it('a label with its number has at most 80 code points, cut between characters', () => {
    const long = '😀'.repeat(80)
    const ids = Array.from({ length: 12 }, (_, index) => `U0PERSON${index}`)
    const labels = names(ids.map(id => [id, long]))
    const given = ids.map(id => labels.labelOf(id))
    expect(given[0]).toBe(long)
    expect(given[1]).toBe(`${'😀'.repeat(76)} (2)`)
    expect(given[11]).toBe(`${'😀'.repeat(75)} (12)`)
    expect(new Set(given).size).toBe(ids.length)
    for (const label of given) {
      expect(codePoints(label)).toBeLessThanOrEqual(80)
      expect(label).not.toMatch(REMOVED)
    }
  })

  it('Slackbot and a person named Slackbot get different labels, by request order', () => {
    const person: Array<[string, string | null]> = [['U0PERSON001', 'Slackbot']]
    const personFirst = names(person, ['U0PERSON001', 'USLACKBOT'])
    expect(personFirst.labelOf('U0PERSON001')).toBe('Slackbot')
    expect(personFirst.labelOf('USLACKBOT')).toBe('Slackbot (2)')
    const slackbotFirst = names(person, ['USLACKBOT', 'U0PERSON001'])
    expect(slackbotFirst.labelOf('USLACKBOT')).toBe('Slackbot')
    expect(slackbotFirst.labelOf('U0PERSON001')).toBe('Slackbot (2)')
  })
})
