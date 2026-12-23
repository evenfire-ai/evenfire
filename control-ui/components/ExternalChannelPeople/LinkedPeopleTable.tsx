'use client'

import { useRouter } from 'next/navigation'
import { DataTable, TableRow, TableStateRow, TableViewport } from '@clerum/frontend-components'
import { FormSection } from '@components/ui'
import { CONTROL_ROUTES } from '@constants/routes'
import { formatCommunicationChannelConfirmedAt } from '@lib/communicationChannels'
import type { ExternalChannelLinkedPerson } from '@lib/externalChannelPeople'
import { ProviderAccount, accountColumnLabel } from './ProviderAccount'
import type { LinkedPeopleTableProps } from './types'

/** The columns of a table without rows: only rows can add the workspace column. */
const COLUMN_COUNT = 5
const LINKED_BY_LABELS: Record<NonNullable<ExternalChannelLinkedPerson['linkedBy']>, string> = {
  email: 'Email',
  code: 'Code',
}

/** Whether the accounts of one provider come from more than one workspace or tenant. */
function spanWorkspaces(people: ExternalChannelLinkedPerson[]): boolean {
  return people.some(person =>
    people.some(
      other =>
        other.medium === person.medium && other.providerWorkspaceId !== person.providerWorkspaceId
    )
  )
}

export function LinkedPeopleTable({ state }: LinkedPeopleTableProps) {
  const router = useRouter()
  const people = state.status === 'loaded' ? state.value.items : []
  const showWorkspace = spanWorkspaces(people)

  return (
    <FormSection
      title="Linked people"
      description="For Slack and Microsoft Teams, people who linked their account in this channel or, with a linked account, used the agent here. For Telegram, people who confirmed a conversation: other linked people can write in a confirmed group without being listed here. Open a person to see or revoke their linked accounts."
    >
      <TableViewport className="cu-table-wrap">
        <DataTable className="eft-table cu-table" aria-label="Linked people">
          <thead>
            <tr>
              <th>Person</th>
              <th>Email</th>
              <th>{accountColumnLabel(people)}</th>
              {showWorkspace ? <th>Workspace or tenant</th> : null}
              <th>Linked by</th>
              <th>Linked since</th>
            </tr>
          </thead>
          <tbody>
            {state.status === 'loading' ? (
              <TableStateRow
                colSpan={COLUMN_COUNT}
                kind="loading"
                message="Loading linked people…"
              />
            ) : state.status === 'failed' ? (
              <TableStateRow
                colSpan={COLUMN_COUNT}
                kind="error"
                message={`Could not load linked people: ${state.message}`}
              />
            ) : people.length === 0 ? (
              <TableStateRow colSpan={COLUMN_COUNT} message="No linked people in this channel." />
            ) : (
              people.map(person => (
                <TableRow
                  key={JSON.stringify([
                    person.userId,
                    person.medium,
                    person.providerWorkspaceId,
                    person.providerAccountId,
                  ])}
                  onNavigate={() =>
                    router.push(
                      CONTROL_ROUTES.usersAndTeams.userTab(person.userId, 'linked-accounts')
                    )
                  }
                >
                  <td>{person.name || person.email}</td>
                  <td>
                    <span className="cu-table__cell-muted">{person.email}</span>
                  </td>
                  <td>
                    <ProviderAccount row={person} rows={people} />
                  </td>
                  {showWorkspace ? (
                    <td>
                      <span className="cu-code-text">{person.providerWorkspaceId}</span>
                    </td>
                  ) : null}
                  <td>{person.linkedBy ? LINKED_BY_LABELS[person.linkedBy] : 'Not recorded'}</td>
                  <td>{formatCommunicationChannelConfirmedAt(person.linkedSince)}</td>
                </TableRow>
              ))
            )}
          </tbody>
        </DataTable>
      </TableViewport>
      {state.status === 'loaded' && state.value.more ? (
        <p className="cu-muted cu-muted-note--compact">
          {`Only the first ${people.length} linked accounts are shown.`}
        </p>
      ) : null}
    </FormSection>
  )
}
