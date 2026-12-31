/** Nothing has moved in a file transfer for longer than its idle limit. */
export class TransferIdleError extends Error {
  readonly status = 504
  readonly code = 'transfer_idle'

  constructor() {
    super('transfer_idle')
    this.name = 'TransferIdleError'
  }
}
