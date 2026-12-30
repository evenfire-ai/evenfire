import { config } from '../../src/config.js'
import type { DbClient, DbTransactionClient } from '../../src/db.js'
import {
  type CallbackDeps,
  type CallbackResult,
  handleOAuthCallback,
} from '../../src/oauth/callback.js'
import { deriveOAuthEncryptionKey } from '../../src/oauth/encryption.js'
import { resolveServerOAuthSubject } from '../../src/oauth/mcpServerOAuthSpec.js'
import { type SignStateInput, signOAuthState } from '../../src/oauth/state.js'

/**
 * Consents through the real callback, with a provider that always answers with
 * fresh tokens. Only Kubernetes and the provider are stand-ins.
 */

export const GRANT_KEY = deriveOAuthEncryptionKey(config.oauthEncryptionKey)
export const CONSENT_RECIPE = { recipeNamespace: 'sandbox-recipes', recipeName: 'consent-recipe' }
export const CONSENT_CLIENT = 'consent-client'
export const CONSENT_SERVER = 'consent-server'
const SERVER_UID = 'consent-server-uid'
const STATE_SECRET = 'consent-fixture-state-secret-0123456789'
const CREDENTIALS = {
  clientIdRef: { name: 'consent-fixture', key: 'client-id' },
  clientSecretRef: { name: 'consent-fixture', key: 'client-secret' },
}

export const consentRecipe = {
  spec: {
    oauthClients: [
      { id: CONSENT_CLIENT, provider: 'google', backgroundAccess: true, ...CREDENTIALS },
    ],
  },
}
export const consentSecretReader = {
  read: async () => ({ 'client-id': 'fixture-client', 'client-secret': 'fixture-secret' }),
}

export interface Consent {
  result: CallbackResult
  /** How often the code was exchanged at the provider. */
  exchanges: number
}

type CallbackDb = Pick<CallbackDeps, 'db' | 'runInTransaction'>

async function consent(
  database: CallbackDb,
  claims: SignStateInput,
  grantScope: 'user' | 'context' = 'user'
): Promise<Consent> {
  let exchanges = 0
  const subject = resolveServerOAuthSubject(
    {
      metadata: { name: CONSENT_SERVER, uid: SERVER_UID },
      spec: {
        enabled: true,
        auth: { type: 'oauth' },
        oauth: {
          id: CONSENT_CLIENT,
          provider: 'google',
          scopes: ['read'],
          grantScope,
          ...CREDENTIALS,
        },
      },
    },
    'consent'
  )
  if (!subject) throw new Error('the consent server did not resolve')
  const result = await handleOAuthCallback(
    {
      target: { kind: 'client', id: CONSENT_CLIENT, redirectUri: 'https://api.example.com/cb' },
      code: 'fixture-code',
      state: signOAuthState(STATE_SECRET, claims),
    },
    {
      ...database,
      recipeReader: { read: async () => consentRecipe },
      secretReader: consentSecretReader,
      mcpServerReader: {
        read: async () => ({ namespace: config.mcpServersNamespace, ...subject }),
      },
      contextAccessReader: async () => true,
      userServerAccessReader: async () => true,
      fetchFn: async () => {
        exchanges += 1
        return new Response(
          JSON.stringify({
            access_token: 'fixture-consent-access-token',
            refresh_token: 'fixture-consent-refresh-token',
            expires_in: 3600,
          }),
          { status: 200 }
        )
      },
      stateSecret: STATE_SECRET,
      encryptionKey: GRANT_KEY,
    }
  )
  return { result, exchanges }
}

/** A recipe consent; `userId` is the administrator for a `service` grant. */
export function consentToRecipe(
  database: CallbackDb,
  userId: string,
  options: { grantKind?: 'user' | 'service'; background?: boolean } = {}
): Promise<Consent> {
  return consent(database, {
    ...CONSENT_RECIPE,
    userId,
    oauthClientId: CONSENT_CLIENT,
    grantKind: options.grantKind ?? 'user',
    background: options.background ?? false,
  })
}

/** A connector consent: a personal one, or the shared one of `contextId`. */
export function consentToServer(
  database: CallbackDb,
  userId: string,
  contextId?: string
): Promise<Consent> {
  return consent(
    database,
    {
      subjectKind: 'mcp',
      mcpServerName: CONSENT_SERVER,
      userId,
      oauthClientId: CONSENT_CLIENT,
      grantKind: 'user',
      background: false,
      ...(contextId ? { contextId } : {}),
      crUid: SERVER_UID,
    },
    contextId ? 'context' : 'user'
  )
}

/**
 * The `runInTransaction` of a callback whose `db` stands in for a database
 * without accounts. The two reads before a personal grant is written answer "no
 * grant yet" and "an active account"; `db` gets every other statement.
 */
export function transactionOfActiveAccount(
  db: Pick<DbClient, 'query'>
): CallbackDeps['runInTransaction'] {
  return work =>
    work({
      query: async (text: string, values?: unknown[]) => {
        if (/^\s*SELECT 1 FROM oauth_grants\b[\s\S]*FOR UPDATE\s*$/.test(text)) {
          return { rows: [], rowCount: 0 }
        }
        if (/^\s*SELECT 1 FROM users\b[\s\S]*FOR SHARE\s*$/.test(text)) {
          return { rows: [{}], rowCount: 1 }
        }
        return db.query(text, values)
      },
    } as DbTransactionClient)
}
