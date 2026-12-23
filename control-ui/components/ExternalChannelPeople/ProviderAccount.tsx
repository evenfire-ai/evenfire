import { communicationChannelProviderLabel } from '@lib/communicationChannelProviders'
import type { ProviderAccountRow } from './types'

const haveOneMedium = (rows: ProviderAccountRow[]) =>
  new Set(rows.map(row => row.medium)).size === 1

/** Names the provider in the heading when all the rows share it. */
export function accountColumnLabel(rows: ProviderAccountRow[]): string {
  return haveOneMedium(rows)
    ? `${communicationChannelProviderLabel(rows[0].medium)} account`
    : 'Account'
}

/** The account id, with its provider when the heading does not name it. */
export function ProviderAccount({
  row,
  rows,
}: {
  row: ProviderAccountRow
  rows: ProviderAccountRow[]
}) {
  return (
    <>
      {haveOneMedium(rows) ? null : `${communicationChannelProviderLabel(row.medium)} `}
      <span className="cu-code-text">{row.providerAccountId}</span>
    </>
  )
}
