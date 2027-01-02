// The configuration is fixed for the life of a process, and some suites need V2 issuance off in the
// middle of a run. Turned on, the policy is the one of the deployment, untouched.
export const v2Issuance = { on: true }

type RuntimePolicy = typeof import('../../src/services/access/userAccessRuntimePolicy.js')

/** The real runtime policy behind the switch, for `vi.mock` of that module. */
export async function switchableRuntimePolicy(
  importOriginal: () => Promise<unknown>
): Promise<RuntimePolicy> {
  const real = (await importOriginal()) as RuntimePolicy
  const { configuredUserAccessIntent } =
    await import('../../src/services/access/userAccessPolicy.js')
  return {
    ...real,
    resolveEffectiveUserAccessPolicy: options =>
      real.resolveEffectiveUserAccessPolicy(
        v2Issuance.on
          ? options
          : { ...options, intent: { ...configuredUserAccessIntent, sessionV2Issuance: false } }
      ),
  }
}
