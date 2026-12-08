import { inject } from 'vitest'
import { createPublicKey } from 'node:crypto'
import { installControlApiJwtTestKeys } from '../../scripts/testing/controlApiJwtTestKeys.js'

for (const [name, key] of Object.entries(inject('controlApiJwtTestPrivateKeys'))) {
  process.env[name] ??= key
}
const { CONTROL_API_RPC_JWT_PRIVATE_KEY: rpcPrivateKey } = installControlApiJwtTestKeys()

// Match the control-api RPC key that signs edge assertions, as deployed.
process.env.CLERUM_AUTH_JWT_PUBLIC_KEY = createPublicKey(rpcPrivateKey)
  .export({ type: 'spki', format: 'pem' })
  .toString()
