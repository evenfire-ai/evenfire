import { HELPER_IMAGE_CONCURRENCY_OAUTH_BROKER, HELPER_MODEL_CONCURRENCY } from './limits'
import { Semaphore } from './semaphore'

/**
 * Bounds helper model calls in flight on this Host. An image call on an
 * oauth-broker chain takes the image slot first, then the model slot; the
 * fixed order cannot deadlock because model slots never wait on image slots.
 */
export class HelperModelGate {
  private readonly oauthBroker = new Semaphore(HELPER_MODEL_CONCURRENCY.oauthBroker)
  private readonly other = new Semaphore(HELPER_MODEL_CONCURRENCY.other)
  private readonly oauthBrokerImage = new Semaphore(HELPER_IMAGE_CONCURRENCY_OAUTH_BROKER)

  async run<T>(
    fn: () => Promise<T>,
    opts: { signal: AbortSignal; carriesImage: boolean; oauthBroker: boolean }
  ): Promise<T> {
    const releases: Array<() => void> = []
    try {
      if (opts.oauthBroker && opts.carriesImage) {
        releases.push(await this.oauthBrokerImage.acquire(opts.signal))
      }
      releases.push(await (opts.oauthBroker ? this.oauthBroker : this.other).acquire(opts.signal))
      return await fn()
    } finally {
      for (const release of releases.reverse()) release()
    }
  }
}
