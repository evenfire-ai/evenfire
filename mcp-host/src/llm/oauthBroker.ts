/**
 * Providers that reach their model through the oauth broker. Shared by tool
 * presentation and the helper model gate so the two cannot drift apart.
 */
export function isOauthBrokerProvider(providerType: string): boolean {
  return providerType === 'codex-subscription' || providerType === 'grok-subscription'
}

/** True when the primary provider or any fallback in the chain uses the oauth broker. */
export function chainUsesOauthBroker(primary: string, fallbacks: readonly string[]): boolean {
  return isOauthBrokerProvider(primary) || fallbacks.some(isOauthBrokerProvider)
}
