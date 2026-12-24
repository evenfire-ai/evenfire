'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { DataTable, TableStateRow, TableViewport } from '@clerum/frontend-components'
import { DetailPageShell } from '@components/DetailPageShell'
import { IconBroadcast } from '@components/Sidebar/icons'
import { SlackEmailPermissionNotice } from '@components/SlackEmailPermissionNotice'
import { useSlackEmailPermission } from '@components/SlackEmailPermissionNotice/hooks'
import { TableHeaderRow } from '@components/TableHeaderRow'
import type { TableHeaderColumn } from '@components/TableHeaderRow/types'
import { TablePanelHeader } from '@components/TablePanelHeader'
import { Button } from '@components/ui'
import {
  REFUSALS_BY_DAY_SUBTITLE,
  REFUSAL_REASON_LABELS,
  REFUSED_MESSAGES_SUBTITLE,
} from '@constants/externalChannelRefusals'
import { CONTROL_ROUTES } from '@constants/routes'
import { isSilentApiError } from '@lib/api'
import { communicationChannelProviderLabel } from '@lib/communicationChannelProviders'
import {
  type ExternalChannelRefusalDay,
  type ExternalChannelRefusals,
  getExternalChannelRefusals,
} from '@lib/externalChannelRefusals'
import type {
  ExternalChannelRefusalDayRow,
  ExternalChannelRefusalsPageProps,
  ExternalChannelRefusalsRead,
} from './types'

function reasonLabel(reason: string): string {
  return REFUSAL_REASON_LABELS.get(reason) ?? reason
}

/** The reasons present in the counts: those with a label in their order, then the codes. */
function reasonsPresent(days: ExternalChannelRefusalDay[]): string[] {
  const present = new Set(days.map(({ reason }) => reason))
  const labelled = [...REFUSAL_REASON_LABELS.keys()].filter(reason => present.has(reason))
  const codes = [...present].filter(reason => !REFUSAL_REASON_LABELS.has(reason)).sort()
  return [...labelled, ...codes]
}

/** One row per day and provider, in the order of the answer (newest day first). */
function dayRows({
  days,
  dailyLimit,
}: Pick<ExternalChannelRefusals, 'days' | 'dailyLimit'>): ExternalChannelRefusalDayRow[] {
  // The limit counts the messages of the channel, so it is compared with the
  // sum of the day over every provider, not with the total of one row.
  const channelTotals = new Map<string, number>()
  for (const { day, count } of days) {
    channelTotals.set(day, (channelTotals.get(day) ?? 0) + count)
  }
  const rows = new Map<string, ExternalChannelRefusalDayRow>()
  for (const { day, medium, reason, count } of days) {
    const key = `${day}/${medium}`
    const row = rows.get(key) ?? {
      key,
      day,
      medium,
      counts: new Map<string, number>(),
      total: 0,
      limitReached: (channelTotals.get(day) ?? 0) >= dailyLimit,
    }
    row.counts.set(reason, (row.counts.get(reason) ?? 0) + count)
    row.total += count
    rows.set(key, row)
  }
  return [...rows.values()]
}

/** `2026-12-23T10:42:07.000Z` as `12-23 10:42`, in UTC like the days. */
function formatRefusedAt(refusedAt: string): string {
  return new Date(refusedAt).toISOString().slice(5, 16).replace('T', ' ')
}

/** Lists the messages one external channel refused, with their count per day. */
export function ExternalChannelRefusalsPage({ name }: ExternalChannelRefusalsPageProps) {
  const router = useRouter()
  const [read, setRead] = useState<ExternalChannelRefusalsRead | null>(null)
  const [attempt, setAttempt] = useState(0)

  // The rows of one channel must never appear under another. The cleanup drops
  // an answer or an error that arrives after the name changed, and `current`
  // hides the stored one until the read of the new name ends.
  useEffect(() => {
    let dropped = false
    getExternalChannelRefusals(name).then(
      answer => {
        if (!dropped) setRead({ name, attempt, answer })
      },
      (reason: unknown) => {
        // A silent error is an expired session: the app is already redirecting.
        if (dropped || isSilentApiError(reason)) return
        setRead({
          name,
          attempt,
          error: reason instanceof Error ? reason.message : String(reason),
        })
      }
    )
    return () => {
      dropped = true
    }
  }, [name, attempt])

  const current = read?.name === name ? read : null
  const answer = current && 'answer' in current ? current.answer : null
  const error = current && 'error' in current ? current.error : null
  // The error stays while Retry reads again, so its button keeps the focus.
  const retrying = current !== null && current.attempt !== attempt

  const rows = useMemo(() => (answer ? dayRows(answer) : []), [answer])
  const reasons = useMemo(() => (answer ? reasonsPresent(answer.days) : []), [answer])
  // The counts cover 30 days, so the reason stays after the permission was
  // added: the notice says what the app holds now.
  const slackEmailPermission = useSlackEmailPermission(
    reasons.includes('lookup_permission_missing') ? name : null
  )
  const messages = answer ? answer.messages : []
  const mediums = [...new Set([...rows, ...messages].map(({ medium }) => medium))]
  const severalProviders = mediums.length > 1

  const dayColumns: TableHeaderColumn[] = [
    { key: 'day', label: 'Day' },
    ...(severalProviders ? [{ key: 'provider', label: 'Provider' }] : []),
    ...reasons.map(reason => ({
      key: `reason-${reason}`,
      label: reasonLabel(reason),
      align: 'right' as const,
    })),
    { key: 'total', label: 'Total', align: 'right' },
  ]
  const messageColumns: TableHeaderColumn[] = [
    { key: 'time', label: 'Time (UTC)' },
    {
      key: 'account',
      label:
        mediums.length === 1
          ? `${communicationChannelProviderLabel(mediums[0])} account`
          : 'Account',
    },
    { key: 'user', label: 'Evenfire user' },
    { key: 'conversation', label: 'Conversation' },
    { key: 'reason', label: 'Reason' },
    { key: 'message', label: 'Message' },
  ]

  /**
   * The full-width row of a table that has no rows to show. One read fills both
   * tables, so the first one carries its error and the Retry button.
   */
  function stateRow(colSpan: number, loadingMessage: string, carriesError: boolean) {
    if (error !== null) {
      return carriesError ? (
        <TableStateRow
          colSpan={colSpan}
          kind="error"
          message={`Refused messages could not be loaded: ${error}`}
          action={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-disabled={retrying || undefined}
              onClick={retrying ? undefined : () => setAttempt(value => value + 1)}
            >
              {retrying ? 'Loading...' : 'Retry'}
            </Button>
          }
        />
      ) : (
        <TableStateRow colSpan={colSpan} message="Not loaded." />
      )
    }
    if (!answer) return <TableStateRow colSpan={colSpan} kind="loading" message={loadingMessage} />
    return <TableStateRow colSpan={colSpan} />
  }

  return (
    <DetailPageShell
      title={`Refusals: ${name}`}
      subtitle="Messages this channel refused: who sent them, what they wrote and why."
      icon={<IconBroadcast />}
      backLabel="Back to channels"
      onBack={() => router.push(CONTROL_ROUTES.externalChannels.root)}
      contentMode="plain"
      contentClassName="cu-detail-content-stack--panel-continuation"
    >
      <SlackEmailPermissionNotice {...slackEmailPermission} />
      <section className="cu-card">
        <TablePanelHeader title="Refused messages by day" subtitle={REFUSALS_BY_DAY_SUBTITLE} />
        <TableViewport className="cu-table-wrap">
          <DataTable
            aria-label="Refused messages by day"
            className="cu-table cu-table--header-band cu-table--static-rows cu-refusals-days-table"
          >
            <thead>
              <TableHeaderRow columns={dayColumns} />
            </thead>
            <tbody>
              {rows.length === 0
                ? stateRow(dayColumns.length, 'Loading refused messages by day…', true)
                : rows.map(row => (
                    <tr key={row.key}>
                      <td className="cu-refusals-days-table__day">
                        {row.day}
                        {row.limitReached && answer ? (
                          <span className="cu-refusals-limit">
                            {`The limit of ${answer.dailyLimit.toLocaleString('en-US')} messages was reached. Later ones are not listed.`}
                          </span>
                        ) : null}
                      </td>
                      {severalProviders ? (
                        <td>{communicationChannelProviderLabel(row.medium)}</td>
                      ) : null}
                      {reasons.map(reason => (
                        <td key={reason} className="cu-table__cell-numeric">
                          {row.counts.get(reason) ?? 0}
                        </td>
                      ))}
                      <td className="cu-table__cell-numeric">{row.total}</td>
                    </tr>
                  ))}
            </tbody>
          </DataTable>
        </TableViewport>
      </section>

      <section className="cu-card">
        <TablePanelHeader title="Refused messages" subtitle={REFUSED_MESSAGES_SUBTITLE} />
        <TableViewport className="cu-table-wrap">
          <DataTable
            aria-label="Refused messages"
            className="cu-table cu-table--header-band cu-table--static-rows cu-refusals-messages-table"
          >
            <thead>
              <TableHeaderRow columns={messageColumns} />
            </thead>
            <tbody>
              {messages.length === 0
                ? stateRow(messageColumns.length, 'Loading refused messages…', false)
                : messages.map((message, index) => (
                    // The answer carries no message id, and its list is replaced as a whole.
                    <tr key={index}>
                      <td className="cu-refusals-messages-table__time">
                        <time dateTime={message.refusedAt}>
                          {formatRefusedAt(message.refusedAt)}
                        </time>
                      </td>
                      <td className="cu-refusals-messages-table__id">
                        {severalProviders ? (
                          <span className="cu-table__cell-muted">
                            {`${communicationChannelProviderLabel(message.medium)} `}
                          </span>
                        ) : null}
                        <span className="cu-code-text">{message.providerAccountId}</span>
                      </td>
                      <td>
                        {message.user ? (
                          <Link
                            className="cu-link"
                            href={CONTROL_ROUTES.usersAndTeams.userTab(
                              message.user.userId,
                              'linked-accounts'
                            )}
                          >
                            {message.user.name || message.user.email}
                          </Link>
                        ) : (
                          <span className="cu-table__cell-muted">Not linked</span>
                        )}
                      </td>
                      <td className="cu-refusals-messages-table__id">
                        {message.conversationTitle || (
                          <span className="cu-code-text">{message.conversationId}</span>
                        )}
                      </td>
                      <td>{reasonLabel(message.reason)}</td>
                      <td className="cu-refusals-messages-table__text">
                        {message.text === '' ? (
                          <span className="cu-table__cell-muted">No text</span>
                        ) : (
                          message.text
                        )}
                      </td>
                    </tr>
                  ))}
            </tbody>
          </DataTable>
        </TableViewport>
        {answer?.more ? (
          <p className="cu-subtitle cu-refusals-more">
            Older messages are not listed here. The counts by day include them.
          </p>
        ) : null}
      </section>
    </DetailPageShell>
  )
}
