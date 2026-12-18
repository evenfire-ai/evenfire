# Real OIDC provider fixtures

Each provider directory holds two verbatim captures of public, unauthenticated
documents: `discovery.json` (the OpenID Connect discovery document) and
`jwks.json` (the document at that discovery document's `jwks_uri`).

- The files are byte-for-byte what the provider served: no substitutions and no
  reformatting. This directory is listed in `.prettierignore` so the
  pre-commit formatter leaves the files alone.
- Signing keys rotate. No test may depend on a `kid` or on any one key.
- `test/helpers/oidcRealProviderFixtures.ts` loads the files and
  `test/helpers/oidcDiscoveryScenario.ts` serves them to the real
  `OidcProtocolEngine` with only DNS and the pinned transport mocked.

## Provenance

Captured on 2026-12-03 (discovery documents at 15:53:19 UTC, JWKS at
15:53:30 UTC) with `curl -s <url> -o <file>`, one public HTTPS GET per file and
no credentials.

| Provider | Issuer | Discovery URL | JWKS URL (`jwks_uri`) |
| --- | --- | --- | --- |
| `google` | `https://accounts.google.com` | `https://accounts.google.com/.well-known/openid-configuration` | `https://www.googleapis.com/oauth2/v3/certs` |
| `entra` | `https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0` (Microsoft's public tenant) | `https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0/.well-known/openid-configuration` | `https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/discovery/v2.0/keys` |
| `auth0` | `https://samples.auth0.com/` (trailing slash is part of the issuer) | `https://samples.auth0.com/.well-known/openid-configuration` | `https://samples.auth0.com/.well-known/jwks.json` |
| `okta` | `https://okta.okta.com/oauth2/default` | `https://okta.okta.com/oauth2/default/.well-known/openid-configuration` | `https://okta.okta.com/oauth2/default/v1/keys` |

Commands, run from this directory:

```bash
curl -s https://accounts.google.com/.well-known/openid-configuration -o google/discovery.json
curl -s https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0/.well-known/openid-configuration -o entra/discovery.json
curl -s https://samples.auth0.com/.well-known/openid-configuration -o auth0/discovery.json
curl -s https://okta.okta.com/oauth2/default/.well-known/openid-configuration -o okta/discovery.json

curl -s https://www.googleapis.com/oauth2/v3/certs -o google/jwks.json
curl -s https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/discovery/v2.0/keys -o entra/jwks.json
curl -s https://samples.auth0.com/.well-known/jwks.json -o auth0/jwks.json
curl -s https://okta.okta.com/oauth2/default/v1/keys -o okta/jwks.json
```

SHA-256 of the captured files (`shasum -a 256 */*.json`):

```text
59232704514e7d4cf37d555dd8d267099d048dc5df350bef00e1c1993eb7832d  auth0/discovery.json
6ef2c6ba4b9edfa64165b1ed3c994259a96898f6e806cedf962b215b3e9fa0dd  auth0/jwks.json
11af797a5dca666be957c19c85225487d3e876f28fc741fd8535197402286e82  entra/discovery.json
f2080a7630b5758f2f1694af64baa66992087f64a8204f71742e6540a124a2fe  entra/jwks.json
f86b185fd428f81d7efaa83ec256693b3abedb57ddfcc6a826f5f396b4827f02  google/discovery.json
6b2d1f2a7a88e5a8eabae21f2937cce837064fe2c8dd1ccbebcadba1eb5c10a9  google/jwks.json
4eb773ece0aa58d7af75b2b27304f57244b0bd3fe1eb954cbd799e954b5f0ee7  okta/discovery.json
a680f2ca6421aeae6405b2e3858f245b4d7dd682af6bdb9243e9a1abb2b9779b  okta/jwks.json
```

## Re-capturing

Re-run the commands above, then update the capture time and the checksums
here in the same commit. If the engine refuses a re-captured provider for a
reason other than the issuer-site rule, keep the new capture: the test pins
that refusal, an issue is filed, and the provider is listed below with the
refusal and the issue.

Providers refused for a non-site reason: none.
