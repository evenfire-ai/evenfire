import type { TestProject } from 'vitest/node'
import { generateKeyPairSync } from 'node:crypto'
import { installControlApiJwtTestKeys } from '../../scripts/testing/controlApiJwtTestKeys.js'

declare module 'vitest' {
  export interface ProvidedContext {
    externalRestJwtTestKeys: ReturnType<typeof installControlApiJwtTestKeys> & {
      EXTERNAL_REST_API_JWT_PUBLIC_KEY: string
    }
  }
}

export default function setup(project: TestProject): void {
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  // Share synthetic defaults for this run without copying configured keys.
  project.provide('externalRestJwtTestKeys', {
    ...installControlApiJwtTestKeys({}),
    EXTERNAL_REST_API_JWT_PUBLIC_KEY: publicKey,
  })
}
