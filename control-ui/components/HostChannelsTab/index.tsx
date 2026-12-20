'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Image from 'next/image'
import { useRouter } from 'next/navigation'
import { DataTable, TableRow, TableViewport } from '@clerum/frontend-components'
import { CommunicationChannelCredentialsBadge } from '@components/CommunicationChannelsTable'
import { useConfirmDialog } from '@components/ConfirmDialog'
import { RowActionsMenu } from '@components/RowActionsMenu'
import { useToast } from '@components/Toast'
import { CONTROL_ROUTES } from '@constants/routes'
import { apiGet, apiSend, isSilentApiError } from '@lib/api'
import {
  type CommunicationChannelProvider,
  communicationChannelProviderLabel,
} from '@lib/communicationChannelProviders'
import type { CommunicationChannelItem } from '@lib/communicationChannels'
import type { HostChannelsTabProps } from './types'

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function hasConversationEntries(
  conversations: NonNullable<CommunicationChannelItem['spec']>['telegram']
): boolean {
  return Array.isArray(conversations) && conversations.length > 0
}

function configuredProviders(item: CommunicationChannelItem): CommunicationChannelProvider[] {
  const spec = item.spec || {}
  const providers: CommunicationChannelProvider[] = []
  if (
    Array.isArray(spec.telegram) ||
    hasConversationEntries(spec.telegram) ||
    hasNonEmptyString(spec.telegramSettings?.botHandle)
  ) {
    providers.push('telegram')
  }
  if (
    Array.isArray(spec.slack) ||
    hasConversationEntries(spec.slack) ||
    hasNonEmptyString(spec.slackSettings?.botHandle) ||
    hasNonEmptyString(spec.slackSettings?.workspaceId)
  ) {
    providers.push('slack')
  }
  if (
    Array.isArray(spec.teams) ||
    hasConversationEntries(spec.teams) ||
    hasNonEmptyString(spec.teamsSettings?.appName) ||
    hasNonEmptyString(spec.teamsSettings?.appId) ||
    hasNonEmptyString(spec.teamsSettings?.tenantId)
  ) {
    providers.push('teams')
  }
  return providers
}

export function HostChannelsTab({ hostName, onActionsChange }: HostChannelsTabProps) {
  const router = useRouter()
  const { confirm, confirmDialog } = useConfirmDialog()
  const { showToast } = useToast()
  const mountedRef = useRef(true)
  const listRequestId = useRef(0)
  const listReadsPending = useRef(0)

  const [channels, setChannels] = useState<CommunicationChannelItem[]>([])
  const [initialLoading, setInitialLoading] = useState(true)
  const [deletingName, setDeletingName] = useState<string | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refreshChannels = useCallback(async (signal?: AbortSignal) => {
    const id = ++listRequestId.current
    listReadsPending.current += 1
    try {
      const response = (await apiGet(
        '/api/v1/admin/communication-channels',
        {},
        { signal }
      )) as { items?: CommunicationChannelItem[] }
      if (!mountedRef.current || id !== listRequestId.current) return
      setChannels(Array.isArray(response.items) ? response.items : [])
      setError('')
    } catch (nextError) {
      if (
        signal?.aborted ||
        !mountedRef.current ||
        id !== listRequestId.current ||
        isSilentApiError(nextError)
      ) {
        return
      }
      setError(
        nextError instanceof Error ? nextError.message : 'Failed to load external channels'
      )
    } finally {
      listReadsPending.current -= 1
    }
  }, [])

  const loadChannels = useCallback(async () => {
    setInitialLoading(true)
    setError('')
    try {
      await refreshChannels()
    } finally {
      if (mountedRef.current) {
        setInitialLoading(false)
      }
    }
  }, [refreshChannels])

  useEffect(() => {
    void loadChannels()
    return () => {
      listRequestId.current += 1
    }
  }, [loadChannels])

  useEffect(() => {
    const controller = new AbortController()
    const id = setInterval(() => {
      if (listReadsPending.current === 0) void refreshChannels(controller.signal)
    }, 10_000)
    return () => {
      clearInterval(id)
      controller.abort()
    }
  }, [refreshChannels])

  const openAddExternalChannel = useCallback(() => {
    router.push(CONTROL_ROUTES.externalChannels.new({ host: hostName }))
  }, [hostName, router])

  useEffect(() => {
    if (!onActionsChange) return
    onActionsChange(
      <button
        type="button"
        className="cu-btn cu-btn--primary cu-btn--sm"
        onClick={openAddExternalChannel}
        disabled={Boolean(deletingName)}
      >
        Add external channel
      </button>
    )
    return () => {
      onActionsChange(null)
    }
  }, [deletingName, onActionsChange, openAddExternalChannel])

  const linkedChannels = useMemo(
    () =>
      channels
        .filter(item => item.spec?.hostRef === hostName)
        .sort((a, b) => (a.metadata?.name || '').localeCompare(b.metadata?.name || '')),
    [channels, hostName]
  )

  async function deleteChannel(name: string) {
    const ok = await confirm({
      title: `Delete external channel "${name}"?`,
      message: 'Messages from this channel will no longer be routed to this agent.',
      confirmLabel: 'Delete channel',
      tone: 'danger',
    })
    if (!ok) return

    setDeletingName(name)
    setError('')
    try {
      await apiSend('DELETE', `/api/v1/admin/communication-channels/${encodeURIComponent(name)}`)
      showToast(`Deleted external channel "${name}".`, { tone: 'success' })
      await refreshChannels()
    } catch (deleteError) {
      const message =
        deleteError instanceof Error ? deleteError.message : 'Failed to delete external channel'
      setError(message)
      showToast(message, { tone: 'error' })
    } finally {
      if (mountedRef.current) {
        setDeletingName(null)
      }
    }
  }

  return (
    <>
      <div className="cu-agent-detail-heading">
        <p className="cu-muted" style={{ fontSize: '0.875rem', margin: 0 }}>
          External channels linked to this agent.
        </p>
      </div>
      {error ? (
        <div className="cu-banner cu-banner--error" role="alert">
          {error}
        </div>
      ) : null}
      <TableViewport className="cu-table-wrap">
        <DataTable className="eft-table cu-table cu-table--header-band cu-agent-channels-table">
          <thead>
            <tr>
              <th>Channel</th>
              <th>Provider</th>
              <th>Credentials</th>
              <th className="cu-table__col-actions">Actions</th>
            </tr>
          </thead>
          <tbody>
            {initialLoading ? (
              <tr>
                <td colSpan={4} className="cu-empty">
                  Loading…
                </td>
              </tr>
            ) : linkedChannels.length === 0 ? (
              <tr>
                <td colSpan={4} className="cu-empty">
                  No external channels linked to this agent yet.
                </td>
              </tr>
            ) : (
              linkedChannels.map(item => {
                const name = item.metadata?.name || ''
                const key = `${item.metadata?.namespace || 'default'}/${name || 'unknown'}`
                const providers = configuredProviders(item)
                const isDeleting = deletingName === name
                return (
                  <TableRow
                    key={key}
                    onNavigate={
                      name
                        ? () => router.push(CONTROL_ROUTES.externalChannels.edit(name))
                        : undefined
                    }
                  >
                    <td>
                      <span className="cu-table__cell-name">{name || '-'}</span>
                    </td>
                    <td>
                      {providers.length === 0 ? (
                        <span className="cu-muted">Not configured</span>
                      ) : (
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.625rem',
                            flexWrap: 'wrap',
                          }}
                        >
                          {providers.map(provider => (
                            <span key={provider} className="cu-channel-provider-tabs__label">
                              <Image
                                src={`/brand/${provider}.svg`}
                                alt=""
                                width={16}
                                height={16}
                                aria-hidden="true"
                              />
                              {communicationChannelProviderLabel(provider)}
                            </span>
                          ))}
                        </span>
                      )}
                    </td>
                    <td>
                      <CommunicationChannelCredentialsBadge
                        conditions={item.status?.conditions}
                      />
                    </td>
                    <td className="cu-table__cell-actions">
                      <div className="cu-table-actions">
                        <RowActionsMenu
                          ariaLabel={`Actions for external channel ${name}`}
                          horizontalTrigger
                          actions={[
                            {
                              key: 'edit',
                              label: 'Edit channel',
                              disabled: !name || isDeleting,
                              onClick: () => {
                                if (name) router.push(CONTROL_ROUTES.externalChannels.edit(name))
                              },
                            },
                            {
                              key: 'delete',
                              label: isDeleting ? 'Deleting…' : 'Delete channel',
                              danger: true,
                              disabled: !name || Boolean(deletingName),
                              onClick: () => {
                                if (name) void deleteChannel(name)
                              },
                            },
                          ]}
                        />
                      </div>
                    </td>
                  </TableRow>
                )
              })
            )}
          </tbody>
        </DataTable>
      </TableViewport>
      {confirmDialog}
    </>
  )
}
