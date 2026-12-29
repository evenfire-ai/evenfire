import { describe, expect, it } from 'vitest'
import { placesCalling, placesNamingPurpose } from './helpers/externalSessionPurposes.js'

// The renewal judges an expired token instead of refusing it. A second caller would widen that
// without touching the verifier.

describe('external session operations that accept an expired token', () => {
  it('lets only the renewal route renew', () => {
    expect(placesCalling('renewExternalUserSession')).toEqual(['POST /external/auth/session/renew'])
    // The renewal has its own entry point: asking for its purpose elsewhere would be a second one.
    expect(placesNamingPurpose('renew')).toEqual([])
  })
})
