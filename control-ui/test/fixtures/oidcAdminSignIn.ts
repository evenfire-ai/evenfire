/**
 * What control-api answers on `/admin/auth/oidc/*`, as recorded by
 * control-api/test/oidc.adminSignIn.realPostgres.integration.test.ts. An answer that
 * is missing here is added to that recording, never written by hand.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

type Answer = Readonly<{
  status: number
  body: Readonly<Record<string, unknown>>
  setCookie: readonly string[]
  retryAfter: string | null
}>

const ANSWERS = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../control-api/test/fixtures/wire/oidcAdminSignIn.wire.json'),
    'utf8'
  )
) as Record<string, Answer | undefined>

export function recordedAnswer(name: string): Answer {
  const answer = ANSWERS[name]
  if (!answer) throw new Error(`control-api has no recorded answer named ${name}`)
  return answer
}

export function toResponse({ status, body, setCookie, retryAfter }: Answer): Response {
  const headers = new Headers({ 'content-type': 'application/json' })
  for (const cookie of setCookie) headers.append('set-cookie', cookie)
  if (retryAfter !== null) headers.set('retry-after', retryAfter)
  return new Response(JSON.stringify(body), { status, headers })
}
