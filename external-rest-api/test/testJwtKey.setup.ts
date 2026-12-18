import { inject } from 'vitest'
import { installControlApiJwtTestKeys } from '../../scripts/testing/controlApiJwtTestKeys.js'

const { EXTERNAL_REST_API_JWT_PUBLIC_KEY, ...signingKeys } = inject('externalRestJwtTestKeys')
for (const [name, value] of Object.entries(signingKeys)) {
  process.env[name] ??= value
}

// Validate the RPC verifier keys against the signer selected in this worker.
installControlApiJwtTestKeys()
if (!process.env.EXTERNAL_REST_API_JWT_PUBLIC_KEY) {
  process.env.EXTERNAL_REST_API_JWT_PUBLIC_KEY = EXTERNAL_REST_API_JWT_PUBLIC_KEY
}
