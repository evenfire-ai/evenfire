import { describe, expect, it } from 'vitest'
import {
  RESTORED_DATABASE_USAGE,
  RestoredDatabaseUsageError,
  parseRestoredDatabaseCall,
} from '../src/prepareRestoredDatabaseInput.js'

/** What is wrong with the call, or null. */
function refusalOf(args: string[]): string | null {
  try {
    parseRestoredDatabaseCall(args)
    return null
  } catch (error) {
    if (!(error instanceof RestoredDatabaseUsageError)) throw error
    return error.message
  }
}

const DEPLOYMENT = ['--deployment', 'fixture-deployment']
const REASON = ['--reason', '  restored the backup ']
const REOPEN = ['--reopen', ...DEPLOYMENT, ...REASON]
const CHECK = ['--check-reactivation', ...DEPLOYMENT]

describe('the call after a restore', () => {
  it('reopens with a reason, and lists names only when it is asked to', () => {
    const call = {
      action: 'reopen',
      deploymentId: 'fixture-deployment',
      reason: 'restored the backup',
    }
    expect(parseRestoredDatabaseCall(REOPEN)).toEqual({ ...call, withNames: false })
    expect(parseRestoredDatabaseCall([...REOPEN, '--list'])).toEqual({ ...call, withNames: true })
  })

  it('or checks, without a reason', () => {
    expect(parseRestoredDatabaseCall(CHECK)).toEqual({
      action: 'check_reactivation',
      deploymentId: 'fixture-deployment',
    })
  })

  it.each([
    ['nothing', []],
    ['no action', [...DEPLOYMENT, ...REASON]],
    ['both actions', [...REOPEN, '--check-reactivation']],
    ['no installation', ['--reopen', ...REASON]],
    ['two installations', [...REOPEN, ...DEPLOYMENT]],
    ['no reason', ['--reopen', ...DEPLOYMENT]],
    ['a blank reason', ['--reopen', ...DEPLOYMENT, '--reason', '  ']],
    ['a reason for the check', [...CHECK, ...REASON]],
    ['a list of the check', [...CHECK, '--list']],
    ['an unknown option', [...REOPEN, '--force', 'fixture-zanzibar']],
    ['a value in no place', [...REOPEN, 'fixture-zanzibar']],
  ])('with %s gets the usage, and nothing of what was given', (_name, args) => {
    expect(refusalOf(args)).toBe(RESTORED_DATABASE_USAGE)
  })

  it.each([
    ['--deployment', ['--reopen', '--deployment', 'fixture zanzibar', ...REASON]],
    ['--deployment', ['--reopen', '--deployment', 'z'.repeat(129), ...REASON]],
    ['--reason', ['--reopen', ...DEPLOYMENT, '--reason', 'fixture\nzanzibar']],
    ['--reason', ['--reopen', ...DEPLOYMENT, '--reason', 'z'.repeat(501)]],
  ])('says what is wrong with %s, and does not repeat it', (option, args) => {
    const message = refusalOf(args)!
    expect(message).toMatch(new RegExp(`^${option} must be 1 to `))
    expect(message).toContain(RESTORED_DATABASE_USAGE)
    expect(message).not.toMatch(/zanzibar|zzz/)
  })

  it('says in the usage where names and addresses go, and which end is certain', () => {
    expect(RESTORED_DATABASE_USAGE).toMatch(/--list adds the names and addresses/)
    expect(RESTORED_DATABASE_USAGE).toMatch(/standard output and nowhere else/)
    expect(RESTORED_DATABASE_USAGE).toMatch(/Only exit code 0 is certain/)
  })
})
