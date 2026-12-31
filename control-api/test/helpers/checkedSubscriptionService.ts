import type { SubscriptionWork } from '../../src/services/subscriptionAdmin.js'

type Service = (work: never, ...rest: never[]) => unknown

/**
 * Mocks of services that check the administrator. Like the services they stand for,
 * they call the check and the write that they are handed: the route is reported
 * otherwise.
 */
export function withChecks<T extends Record<string, Service>>(mocks: T): T {
  const checked = Object.entries(mocks).map(([name, mock]) => [
    name,
    async (work: SubscriptionWork, ...rest: unknown[]) => {
      await work.admin?.check()
      await work.admin?.write(async () => {})
      return (mock as unknown as (...args: unknown[]) => unknown)(work, ...rest)
    },
  ])
  return Object.fromEntries(checked) as T
}
