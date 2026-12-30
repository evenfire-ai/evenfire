export const EXTERNAL_REST_API_BASE_URL =
  process.env.NEXT_PUBLIC_EXTERNAL_REST_API_BASE_URL || '/external-rest-api'

/** Every request that may issue a session carries it: only a session of this contract can renew. */
export const SESSION_CONTRACT_HEADERS = { 'x-evenfire-session-contract': 'v2' }

export const EXTERNAL_SESSION_TOKEN_KEY = 'external_session_token'
export const EXTERNAL_SESSION_TOKEN_EXPIRES_AT_KEY = 'external_session_token_expires_at'
export const EXTERNAL_SESSION_TOKEN_TTL_SECONDS = 60 * 60 * 24

export const EVENFIRE_RELEASES_URL = 'https://github.com/evenfire-ai/evenfire/releases'
