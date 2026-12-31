import type { SimClock } from './simClock.js'
import type { SimNetwork, SimProcess } from './simNetwork.js'

/** What the world and the oracle read of a store. */
export type ModelStore = Pick<
  SimTokenStore,
  'slots' | 'operations' | 'failing' | 'slowMs' | 'pending' | 'waitsForKeychain' | 'answerNow'
>

export type StoreOperation = {
  kind: 'save' | 'clear'
  env: number
  token: string | null
  done: boolean
  /** The token that stayed although the operation should have removed it. */
  kept: string | null
}

/**
 * What `TokenStore` guarantees, one slot per environment: a read gives the last token saved or
 * nothing, and a save or a clear that the keychain refuses leaves nothing to read. Only a keychain
 * that refuses to delete as well keeps the old token.
 */
export class SimTokenStore {
  readonly slots: [string | null, string | null] = [null, null]
  readonly operations: StoreOperation[] = []
  readonly failing = { save: false, read: false, remove: false }
  /** How long each keychain call takes: a keychain that waits to be unlocked. */
  slowMs = 0
  /** Operations not finished yet, by process. */
  readonly pending = new Map<Promise<unknown>, SimProcess>()
  private readonly waiting = new Set<() => void>()

  constructor(
    private readonly clock: SimClock,
    private readonly network: SimNetwork
  ) {}

  private run<T>(process: SimProcess, operation: () => T): Promise<T> {
    const call = (async () => {
      // A keychain or file step takes milliseconds.
      await this.network.step('keychain', 200)
      if (this.slowMs > 0) await this.unlocked()
      if (!process.alive) return new Promise<T>(() => {})
      return operation()
    })()
    this.pending.set(call, process)
    const settled = () => void this.pending.delete(call)
    call.then(settled, settled)
    return call
  }

  private unlocked(): Promise<void> {
    return new Promise(resolve => {
      const answer = () => {
        this.clock.clearTimeout(timer)
        this.waiting.delete(answer)
        resolve()
      }
      const timer = this.clock.setTimeout(answer, this.slowMs, 'keychain')
      this.waiting.add(answer)
    })
  }

  get waitsForKeychain(): boolean {
    return this.waiting.size > 0
  }

  answerNow(): void {
    this.slowMs = 0
    for (const answer of [...this.waiting]) answer()
  }

  save(process: SimProcess, env: 0 | 1, token: string): Promise<void> {
    const operation: StoreOperation = { kind: 'save', env, token, done: false, kept: null }
    this.operations.push(operation)
    return this.run(process, () => {
      operation.done = true
      if (!this.failing.save) {
        this.slots[env] = token
        return
      }
      if (this.failing.remove) operation.kept = this.slots[env]
      else this.slots[env] = null
      throw new Error('the token could not be saved')
    })
  }

  clear(process: SimProcess, env: 0 | 1): Promise<void> {
    const operation: StoreOperation = { kind: 'clear', env, token: null, done: false, kept: null }
    this.operations.push(operation)
    return this.run(process, () => {
      operation.done = true
      if (this.failing.remove) operation.kept = this.slots[env]
      else this.slots[env] = null
    })
  }

  read(process: SimProcess, env: 0 | 1): Promise<string | null> {
    return this.run(process, () => (this.failing.read ? null : this.slots[env]))
  }
}
