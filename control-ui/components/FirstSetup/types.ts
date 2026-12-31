export type FirstSetupProps = {
  /** The first administrator exists and has a session. */
  onDone: (email: string) => Promise<void>
  /** Somebody did the setup before, and nothing of this request was stored. */
  onDoneBefore: () => void
  /** The setup may be done, because the answer was lost or said nothing about it. */
  onRecheck: (email: string) => void
}
