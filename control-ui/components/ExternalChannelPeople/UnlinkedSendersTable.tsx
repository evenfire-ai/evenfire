import Link from 'next/link'
import { DataTable, TableStateRow, TableViewport } from '@clerum/frontend-components'
import { FormSection } from '@components/ui'
import { CONTROL_ROUTES } from '@constants/routes'
import { formatCommunicationChannelConfirmedAt } from '@lib/communicationChannels'
import type { ExternalChannelUnlinkedSender } from '@lib/externalChannelPeople'
import { ProviderAccount, accountColumnLabel, spanWorkspaces } from './ProviderAccount'
import type { UnlinkedSendersTableProps } from './types'

/** The columns of a table without rows: only rows can add the workspace column. */
const COLUMN_COUNT = 4

/**
 * The server records one outcome for all the reasons a provider's answer cannot
 * be used, so the text names every one of them.
 */
const NOT_ELIGIBLE_TEXTS: Record<ExternalChannelUnlinkedSender['medium'], string> = {
  slack:
    'Not eligible for email linking: not visible to the app, from another or an unknown workspace, a guest, a bot, deactivated or without an email',
  teams:
    'Not eligible for email linking: from another tenant, not a regular member (a guest, for example), without an email, or Teams gave incomplete or mismatched data',
}

function lastLookupText({ medium, outcome }: ExternalChannelUnlinkedSender): string {
  switch (outcome) {
    case 'provider_only':
      return NOT_ELIGIBLE_TEXTS[medium]
    case 'no_user_match':
      return 'No single active Evenfire user with this email'
    case 'match_denied':
      return 'Matched an Evenfire user who could not use this channel'
    case null:
      return 'Not recorded'
  }
}

function MatchedUser({ sender }: { sender: ExternalChannelUnlinkedSender }) {
  const { matchedUser, outcome } = sender
  if (matchedUser) {
    return (
      <Link
        className="cu-link"
        href={CONTROL_ROUTES.usersAndTeams.userTab(matchedUser.userId, 'linked-accounts')}
      >
        {matchedUser.name || matchedUser.email}
      </Link>
    )
  }
  return (
    <span className="cu-table__cell-muted">
      {outcome === 'match_denied' ? 'Deleted or not active' : 'None'}
    </span>
  )
}

export function UnlinkedSendersTable({ state, notice }: UnlinkedSendersTableProps) {
  const senders = state.status === 'loaded' ? state.value.items : []
  const showWorkspace = spanWorkspaces(senders)

  return (
    <FormSection
      title="Senders without a link"
      description="Slack and Microsoft Teams accounts recorded in the last 30 days that an email lookup did not link, with its result and the Evenfire user it matched, if any. Some senders are not listed: for example, when the Slack app lacks users:read.email, when the lookup fails, or after a link is removed. Telegram accounts are not listed here."
    >
      {notice}
      <TableViewport className="cu-table-wrap">
        <DataTable className="eft-table cu-table" aria-label="Senders without a link">
          <thead>
            <tr>
              <th>{accountColumnLabel(senders)}</th>
              {showWorkspace ? <th>Workspace or tenant</th> : null}
              <th>Last email lookup</th>
              <th>Evenfire user</th>
              <th>Last recorded</th>
            </tr>
          </thead>
          <tbody>
            {state.status === 'loading' ? (
              <TableStateRow
                colSpan={COLUMN_COUNT}
                kind="loading"
                message="Loading senders without a link…"
              />
            ) : state.status === 'failed' ? (
              <TableStateRow
                colSpan={COLUMN_COUNT}
                kind="error"
                message={`Could not load senders without a link: ${state.message}`}
              />
            ) : senders.length === 0 ? (
              <TableStateRow
                colSpan={COLUMN_COUNT}
                message="No unlinked senders recorded in the last 30 days."
              />
            ) : (
              senders.map(sender => (
                <tr
                  key={JSON.stringify([
                    sender.medium,
                    sender.providerWorkspaceId,
                    sender.providerAccountId,
                  ])}
                >
                  <td>
                    <ProviderAccount row={sender} rows={senders} />
                  </td>
                  {showWorkspace ? (
                    <td>
                      <span className="cu-code-text">{sender.providerWorkspaceId}</span>
                    </td>
                  ) : null}
                  <td>{lastLookupText(sender)}</td>
                  <td>
                    <MatchedUser sender={sender} />
                  </td>
                  <td>{formatCommunicationChannelConfirmedAt(sender.lastSeenAt)}</td>
                </tr>
              ))
            )}
          </tbody>
        </DataTable>
      </TableViewport>
      {state.status === 'loaded' && state.value.more ? (
        <p className="cu-muted cu-muted-note--compact">
          {`Only the first ${senders.length} senders are shown, newest first.`}
        </p>
      ) : null}
    </FormSection>
  )
}
