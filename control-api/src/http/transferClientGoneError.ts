/** A call for a client that is gone was given up. There is nobody to answer. */
export class TransferClientGoneError extends Error {
  constructor() {
    super('transfer_client_gone')
    this.name = 'TransferClientGoneError'
  }
}
