import { installControlApiJwtTestKeys } from '../../../scripts/testing/controlApiJwtTestKeys.js'
import type { AuthedRequest } from '../../src/middleware/auth.js'

type FixtureInput = Readonly<{
  /** The RPC access token control-api signed for the user. */
  rpcAccessToken: string
  hostRef: string
  /** The body control-api's Host access route answered. */
  hostAccess: Record<string, unknown>
}>

/**
 * Prints the claims rpc-proxy verifies in `rpcAccessToken` and the headers it sends to a Host for
 * a V1 request with that token. The token verifier, the route context and the Host resolver are
 * the real ones; only control-api's answer is given.
 */
async function main(): Promise<void> {
  installControlApiJwtTestKeys()
  // Imported after the keys are installed: rpc-proxy reads its config when it loads.
  const [{ verifyRpcToken }, { runtimeHostEdgeContext }, { resolveHostConnectionForUser }] =
    await Promise.all([
      import('../../src/authToken.js'),
      import('../../src/routeActionBindingV2.js'),
      import('../../src/services/mcpProxyService.js'),
    ])
  const { rpcAccessToken, hostRef, hostAccess } = JSON.parse(process.argv[2] ?? '') as FixtureInput
  const auth = verifyRpcToken(rpcAccessToken)
  if (!auth) throw new Error('rpc-proxy refused the RPC access token')
  globalThis.fetch = async () =>
    new Response(JSON.stringify(hostAccess), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })

  const connection = await resolveHostConnectionForUser(
    auth.sub,
    hostRef,
    rpcAccessToken,
    runtimeHostEdgeContext({ auth } as AuthedRequest)
  )
  if (!('headers' in connection)) {
    throw new Error(`rpc-proxy refused the Host connection: ${JSON.stringify(connection)}`)
  }
  process.stdout.write(`${JSON.stringify({ auth, headers: connection.headers })}\n`)
}

void main()
