import { HELPER_IMAGE_CONCURRENCY_OAUTH_BROKER, HELPER_MODEL_CONCURRENCY } from './limits'
import { Semaphore } from './semaphore'

/**
 * Bounds helper model calls in flight on this Host. An image call on an
 * oauth-broker chain takes the image slot first, then the model slot; the
 * fixed order cannot deadlock because model slots never wait on image slots.
 */
export class HelperModelGate {
  private readonly oauthBroker: Semaphore
  private readonly other: Semaphore
  private readonly oauthBrokerImage = new Semaphore(HELPER_IMAGE_CONCURRENCY_OAUTH_BROKER)

  /** `slots` defaults to the Host limits; tests pass fewer to make helpers queue. */
  constructor(slots: { oauthBroker: number; other: number } = HELPER_MODEL_CONCURRENCY) {
    this.oauthBroker = new Semaphore(slots.oauthBroker)
    this.other = new Semaphore(slots.other)
  }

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
