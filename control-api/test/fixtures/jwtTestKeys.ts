import { generateKeyPairSync } from 'node:crypto'

function generateTestKeyPair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
}

/** Create separate synthetic keys for the three signers and the RPC Proxy verifier. */
export function createJwtTestKeys() {
  return {
    CONTROL_API_RPC_JWT_PRIVATE_KEY: generateTestKeyPair().privateKey,
    CONTROL_API_SESSION_JWT_PRIVATE_KEY: generateTestKeyPair().privateKey,
    CONTROL_API_ADMIN_JWT_PRIVATE_KEY: generateTestKeyPair().privateKey,
    RPC_PROXY_JWT_PUBLIC_KEY: generateTestKeyPair().publicKey,
  }
}

export function installJwtTestKeys(keys: ReturnType<typeof createJwtTestKeys>) {
  for (const [name, value] of Object.entries(keys)) {
    if (!process.env[name]) process.env[name] = value
  }
}
