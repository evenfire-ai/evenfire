/**
 * The title decision table of the session list, written out for the model
 * tests. It must not import the resolver: it is the reference the resolver is
 * judged against.
 */

export type ExpectedTitleSource = 'pending' | 'settled' | 'server' | 'local' | 'placeholder'

export interface TitleTableInput {
  /** The newest page that listed the row in this feed: its title and issue sequence. */
  observation: { title: string | null; seq: number } | null
  /** The last title this device wrote for the row in this feed. */
  localTitle: string | null
  /** A rename waiting for the server. */
  pending: { title: string } | null
  /** The last rename the server confirmed, with the sequence of the confirmation. */
  settled: { title: string; seq: number } | null
  /** The local index's title, as the last applied read saw it. */
  indexTitle: string | null
  placeholder: string
}

const text = (value: string | null | undefined): value is string =>
  typeof value === 'string' && value !== ''

export function tableTitle(input: TitleTableInput): { title: string; source: ExpectedTitleSource } {
  if (input.pending && text(input.pending.title)) {
    return { title: input.pending.title, source: 'pending' }
  }
  const seq = input.observation?.seq ?? null
  if (input.settled && text(input.settled.title) && (seq === null || seq <= input.settled.seq)) {
    return { title: input.settled.title, source: 'settled' }
  }
  if (text(input.observation?.title)) return { title: input.observation.title, source: 'server' }
  const local = input.localTitle !== null ? input.localTitle : input.indexTitle
  if (text(local)) return { title: local, source: 'local' }
  return { title: input.placeholder, source: 'placeholder' }
}
