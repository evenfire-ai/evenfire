export type SignInUnavailableProps = {
  /** False when control-api has not answered at all. */
  answered: boolean
  checking: boolean
  onRetry: () => void
}
