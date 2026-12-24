import type {
  ExternalChannelRefusalDay,
  ExternalChannelRefusals,
} from '@lib/externalChannelRefusals'

export type ExternalChannelRefusalsPageProps = {
  /** The channel name in the URL. */
  name: string
}

/** What one read gave, kept with the channel name it was asked for and the number of its attempt. */
export type ExternalChannelRefusalsRead =
  | { name: string; attempt: number; answer: ExternalChannelRefusals }
  | { name: string; attempt: number; error: string }

/** One row of the table by day: a day, or a day and a provider when there are several. */
export type ExternalChannelRefusalDayRow = {
  key: string
  day: string
  medium: ExternalChannelRefusalDay['medium']
  counts: Map<string, number>
  total: number
  /** The counts of the whole day, over all providers and reasons, reach the daily limit. */
  limitReached: boolean
}
