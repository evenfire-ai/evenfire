'use client'

import React, { useEffect, useId, useState } from 'react'
import { RecordList, RecordListRow } from '@clerum/frontend-components'
import { RetryBanner } from '@components/PublisherView/RetryBanner'
import { SelectionDropdown } from '@components/SelectionDropdown'
import { TabBar } from '@components/TabBar'
import { Button } from '@components/ui'
import {
  ACCESS_LIST_NOTICE,
  ACCESS_MODE_EVERYONE,
  ACCESS_MODE_LABEL,
  ACCESS_MODE_MEMBERS,
  AGGRESSIVE_MODE_NOTICE,
  ALL_HOLDERS_SELECTED_NOTICE,
  APPROVAL_SETTINGS_NOTICE,
  EMPTY_ACCESS_LIST_NOTICE,
  NEW_CHANNEL_EVERYONE_HINT,
  NO_DIRECT_ACCESS_TITLE,
  OPEN_CHANNEL_CONNECTORS_NOTICE,
  RETIRED_ENTRY_NOTE,
  holdersUnavailableText,
  membersWithoutAgentNotice,
  newChannelEveryoneNotice,
  openChannelNotice,
} from '@constants/communicationChannelAccess'
import type { HostResource } from '@lib/api'
import { approvalBlockOf, effectiveApproval } from '@lib/approvalEffective'
import {
  type ChannelAccessSubject,
  giveAccessToSubject,
  opensAgentToEveryone,
  selectAccessSubjects,
} from '@lib/communicationChannelAccess'
import type { CommunicationChannelProvider } from '@lib/communicationChannelProviders'
import type {
  AccessListProps,
  CommunicationChannelAccessSelectorProps,
  CommunicationChannelAccessTab,
  OpenChannelNoticesProps,
} from './types'

/**
 * What to expect of approvals in the channel, from the Host's own settings. A
 * Host without them takes its approver policy from the cluster default, which
 * this page cannot read; it counts as open here.
 */
function approvalNotice(host: HostResource, provider: CommunicationChannelProvider): string {
  const approval = effectiveApproval(approvalBlockOf(host))
  return approval.ceilings[provider] === 'allow_all' &&
    approval.channels[provider].allowModeChange &&
    approval.policy === 'open'
    ? AGGRESSIVE_MODE_NOTICE
    : APPROVAL_SETTINGS_NOTICE
}

/** A consequence of the choice, set apart from the lines that only explain it. */
function AccessWarning({ children }: { children: string }) {
  return (
    <p className="cu-banner cu-banner--warning" role="status">
      {children}
    </p>
  )
}

function OpenChannelNotices({ editor }: OpenChannelNoticesProps) {
  const { access, holders } = editor
  const withoutAgent = holders.status === 'ready' ? holders.membersWithoutAgent : undefined
  const agentHasTeams = holders.status === 'ready' && holders.teams.length > 0
  return (
    <>
      {access.loaded === null ? (
        <AccessWarning>{newChannelEveryoneNotice(access.hostRef)}</AccessWarning>
      ) : opensAgentToEveryone(access) ? null : (
        <>
          <p className="cu-muted">{openChannelNotice(access.hostRef)}</p>
          {withoutAgent ? (
            <AccessWarning>{membersWithoutAgentNotice(withoutAgent, agentHasTeams)}</AccessWarning>
          ) : null}
        </>
      )}
      <p className="cu-muted">{OPEN_CHANNEL_CONNECTORS_NOTICE}</p>
    </>
  )
}

const TABS = {
  members: { subject: 'user', label: 'Members', noun: 'members', fieldId: 'channel-access-users' },
  teams: { subject: 'team', label: 'Teams', noun: 'teams', fieldId: 'channel-access-teams' },
} as const

function removeButtonId(subject: ChannelAccessSubject, id: string): string {
  return `channel-access-remove-${subject}-${id}`
}

/**
 * For a button that its own press takes away or disables: without a new place,
 * the focus would fall to the page.
 */
function moveFocusTo(elementId: string) {
  document.getElementById(elementId)?.focus()
}

function AccessList({ editor, disabled }: AccessListProps) {
  const { access, setAccess, holders, directory, candidates, searchMembers, nameOf } = editor
  const [activeTab, setActiveTab] = useState<CommunicationChannelAccessTab>('members')
  const { subject, label, noun, fieldId } = TABS[activeTab]
  // The list an open channel still stores is not the one a restriction starts
  // with, so nothing is listed before the start.
  const started = access.listStart !== 'notStarted'
  const listed = started ? { user: access.users, team: access.teams } : { user: [], team: [] }
  const marked = { user: access.grantUsers, team: access.grantTeams }
  const holderIds: Record<ChannelAccessSubject, string[]> =
    holders.status === 'ready'
      ? { user: holders.users, team: holders.teams }
      : { user: [], team: [] }
  // Without the holders nobody can tell whether a new entry needs the agent.
  const editable = !disabled && holders.status === 'ready'

  useEffect(() => () => searchMembers(''), [searchMembers])

  // The options of an inline dropdown stay clickable while it is disabled, so
  // the guard is here.
  function select(target: ChannelAccessSubject, next: string[]) {
    if (!editable) return
    setAccess(current => selectAccessSubjects(current, target, next, holderIds[target]))
  }

  const options = [
    ...new Set([...holderIds[subject], ...candidates[subject], ...listed[subject]]),
  ].map(id => ({
    value: id,
    label: nameOf(subject, id),
    description: directory[subject][id]?.description,
  }))
  const withoutAccess =
    holders.status === 'ready'
      ? (['user', 'team'] as const).flatMap(kind =>
          listed[kind].filter(id => !holderIds[kind].includes(id)).map(id => ({ kind, id }))
        )
      : []
  const empty = listed.user.length + listed.team.length === 0
  const allHoldersSelected =
    access.listStart === 'holders' &&
    holders.status === 'ready' &&
    !empty &&
    holderIds.user.every(id => listed.user.includes(id)) &&
    holderIds.team.every(id => listed.team.includes(id))

  return (
    <>
      {allHoldersSelected ? (
        <p className="cu-banner cu-banner--info" role="status">
          {ALL_HOLDERS_SELECTED_NOTICE}
        </p>
      ) : null}
      <p className="cu-muted">{ACCESS_LIST_NOTICE}</p>
      {started && empty ? (
        <p className="cu-banner cu-banner--warning" role="status">
          {EMPTY_ACCESS_LIST_NOTICE}
        </p>
      ) : null}
      <div className="cu-channel-access__content">
        <TabBar<CommunicationChannelAccessTab>
          activeValue={activeTab}
          ariaLabel="Communication channel access type"
          className="cu-tabs--flush"
          onChange={next => {
            searchMembers('')
            setActiveTab(next)
          }}
          options={[
            { value: 'members', label: `Members (${listed.user.length})` },
            { value: 'teams', label: `Teams (${listed.team.length})` },
          ]}
        />
        <div className="cu-field cu-field--compact">
          <div className="cu-channel-access__picker-head">
            <label htmlFor={fieldId}>{label}</label>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!editable || listed[subject].length === 0}
              onClick={() => {
                moveFocusTo(fieldId)
                select(subject, [])
              }}
            >
              Remove all
            </Button>
          </div>
          <SelectionDropdown
            key={activeTab}
            id={fieldId}
            value={listed[subject]}
            onChange={next => select(subject, next)}
            onSearchQueryChange={activeTab === 'members' ? searchMembers : undefined}
            options={options}
            placeholder={`Select ${noun}`}
            searchPlaceholder={`Search ${noun}...`}
            selectionLabel={`Selected ${noun}`}
            emptyLabel={holders.status === 'loading' ? `Loading ${noun}...` : `No ${noun} found.`}
            disabled={!editable}
            focusSearch={false}
            inline
          />
        </div>
        {editor.directoryError ? (
          <div className="cu-banner cu-banner--error" role="alert">
            {editor.directoryError}
          </div>
        ) : null}
        {withoutAccess.length ? (
          <section aria-label={NO_DIRECT_ACCESS_TITLE}>
            <p className="cu-section-title">{NO_DIRECT_ACCESS_TITLE}</p>
            <RecordList>
              {withoutAccess.map(({ kind, id }, index) => {
                const name = nameOf(kind, id)
                const neighbour = withoutAccess[index + 1] ?? withoutAccess[index - 1]
                return (
                  <RecordListRow className="cu-channel-access__entry" key={`${kind}:${id}`}>
                    <span className="cu-channel-access__entry-name">
                      {kind === 'team' ? `${name} (team)` : name}
                    </span>
                    {directory[kind][id]?.retired ? (
                      <span className="cu-muted">{RETIRED_ENTRY_NOTE}</span>
                    ) : marked[kind].includes(id) ? (
                      <span className="cu-muted">Gets the agent with this save</span>
                    ) : (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        aria-label={`Give access to ${name}`}
                        disabled={!editable}
                        onClick={() => {
                          moveFocusTo(removeButtonId(kind, id))
                          setAccess(current => giveAccessToSubject(current, kind, id))
                        }}
                      >
                        Give access
                      </Button>
                    )}
                    <Button
                      id={removeButtonId(kind, id)}
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove ${name} from this channel`}
                      disabled={!editable}
                      onClick={() => {
                        moveFocusTo(
                          neighbour ? removeButtonId(neighbour.kind, neighbour.id) : fieldId
                        )
                        select(
                          kind,
                          listed[kind].filter(entry => entry !== id)
                        )
                      }}
                    >
                      Remove
                    </Button>
                  </RecordListRow>
                )
              })}
            </RecordList>
          </section>
        ) : null}
      </div>
    </>
  )
}

/** The access step of a channel page: who can talk to the agent, and the list. */
export function CommunicationChannelAccessSelector({
  editor,
  agentHost,
  disabled,
  provider,
}: CommunicationChannelAccessSelectorProps) {
  const { access, setAccess, holders } = editor
  const id = useId()
  if (!access.hostRef.trim()) {
    return (
      <section className="cu-channel-access">
        <div className="cu-empty cu-empty--compact">
          Select an agent before granting chat access.
        </div>
      </section>
    )
  }
  const creating = access.loaded === null
  const approval = agentHost ? approvalNotice(agentHost, provider) : null
  return (
    <section className="cu-channel-access">
      {access.listOnly ? null : (
        <>
          <p className="cu-section-title" id={`${id}-mode`}>
            {ACCESS_MODE_LABEL}
          </p>
          <div className="cu-agent-radio-group" role="radiogroup" aria-labelledby={`${id}-mode`}>
            <label className="cu-agent-radio cu-agent-radio--card">
              <input
                type="radio"
                name={`${id}-mode`}
                checked={access.mode === 'workspace'}
                disabled={disabled}
                aria-label={ACCESS_MODE_EVERYONE}
                aria-describedby={creating ? `${id}-everyone` : undefined}
                onChange={() => setAccess(current => ({ ...current, mode: 'workspace' }))}
              />
              <span className="cu-agent-radio__copy">
                <span className="cu-agent-radio__title">{ACCESS_MODE_EVERYONE}</span>
                {creating ? (
                  <span className="cu-agent-radio__description" id={`${id}-everyone`}>
                    {NEW_CHANNEL_EVERYONE_HINT[provider]}
                  </span>
                ) : null}
              </span>
            </label>
            <label className="cu-agent-radio cu-agent-radio--card">
              <input
                type="radio"
                name={`${id}-mode`}
                checked={access.mode === 'members'}
                disabled={disabled}
                onChange={() => setAccess(current => ({ ...current, mode: 'members' }))}
              />
              <span className="cu-agent-radio__copy">
                <span className="cu-agent-radio__title">{ACCESS_MODE_MEMBERS}</span>
              </span>
            </label>
          </div>
        </>
      )}
      {holders.status === 'failed' ? (
        <div role="alert">
          <RetryBanner
            message={holdersUnavailableText(access.hostRef)}
            onRetry={editor.retryFailedHolders}
          />
        </div>
      ) : null}
      {access.mode === 'workspace' ? (
        <OpenChannelNotices editor={editor} />
      ) : (
        <AccessList editor={editor} disabled={disabled} />
      )}
      {approval === AGGRESSIVE_MODE_NOTICE ? (
        <AccessWarning>{approval}</AccessWarning>
      ) : approval ? (
        <p className="cu-muted">{approval}</p>
      ) : null}
    </section>
  )
}
