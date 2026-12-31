// Stops a test before it changes the wrong system. The rules are those of
// require_safe_kube_context and require_local_address in scripts/e2e/e2e-lib.sh, and
// scripts/tests/e2e-safe-target.test.mjs holds the two together.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const BRANCH_CONTEXT = /^clerum-[a-z0-9][a-z0-9-]*-[0-9a-f]{8}$/

/** Returns the context, for `kubectl --context`. */
export function requireSafeKubeContext(context: string | null | undefined): string {
  if (!context) throw new Error('Refusing to run E2E: the Kubernetes context is empty.')
  const allowed = process.env.E2E_ALLOWED_CONTEXTS || 'minikube,clerum-test'
  const isBranch = BRANCH_CONTEXT.test(context) && !context.includes('prod')
  if (isBranch || allowed.split(',').includes(context)) return context
  throw new Error(
    `Refusing to run E2E on context "${context}". Allowed contexts: ${allowed}, and generated ` +
      'ones like clerum-*-<8hex>. Set E2E_ALLOWED_CONTEXTS only if this target is intentional.'
  )
}

/**
 * For every address that a test signs in at or sends changes to. A local address can be a
 * port-forward into any cluster; that is not seen here.
 */
export function requireLocalAddress(name: string, address: string): void {
  if (process.env.E2E_ALLOW_REMOTE === '1') return
  const url = URL.canParse(address) ? new URL(address) : null
  if (url && /^https?:$/.test(url.protocol) && LOCAL_HOSTS.has(url.hostname)) return
  throw new Error(
    `Refusing to run E2E: ${name} is ${url?.host || 'no address'}, which is not on this computer. ` +
      'Set E2E_ALLOW_REMOTE=1 only when everything there may be changed.'
  )
}
