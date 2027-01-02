type Waiting = { run: () => void }

/** The exclusive lock of a browser, which jsdom lacks: first come, first served. */
export function installWebLocks() {
  let held = false
  const queue: Waiting[] = []
  const next = () => {
    held = false
    queue.shift()?.run()
  }
  const request = (
    _name: string,
    options: { signal?: AbortSignal; ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<unknown>
  ) =>
    new Promise((resolve, reject) => {
      const run = () => {
        held = true
        void Promise.resolve(callback({})).then(resolve, reject).finally(next)
      }
      // The browser attends each request after the task that made it, in order.
      queueMicrotask(() => {
        if (options.signal?.aborted) return reject(new DOMException('aborted', 'AbortError'))
        if (!held) return run()
        if (options.ifAvailable) return void callback(null).then(resolve, reject)
        const waiting = { run }
        queue.push(waiting)
        options.signal?.addEventListener('abort', () => {
          const at = queue.indexOf(waiting)
          if (at < 0) return
          queue.splice(at, 1)
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
    })
  Object.defineProperty(window.navigator, 'locks', { configurable: true, value: { request } })
  return {
    request,
    /** Another tab takes the lock and keeps it until the test says so. */
    async holdElsewhere() {
      let release!: () => void
      await new Promise<void>(taken => {
        void request('profile_session', {}, () => {
          taken()
          return new Promise<void>(done => (release = done))
        })
      })
      return release
    },
    remove: () => Reflect.deleteProperty(window.navigator, 'locks'),
  }
}
