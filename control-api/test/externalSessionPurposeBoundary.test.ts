import { describe, expect, it } from 'vitest'
import { placesCalling, placesNamingPurpose } from './helpers/externalSessionPurposes.js'

// An expired token may only renew a session or end it. A second caller of either would widen that
// without touching the verifier.

describe('external session operations that accept an expired token', () => {
  it('lets only the logout route ask for revoke_cleanup', () => {
    expect(placesNamingPurpose('revoke_cleanup')).toEqual(['POST /external/auth/session/logout'])
  })

  it('lets only the renewal route renew', () => {
    expect(placesCalling('renewExternalUserSession')).toEqual(['POST /external/auth/session/renew'])
  })
})
