'use client'

import React, { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { HostEnvTable } from '@components/HostEnvTable'
import { HostGuardrailsSection } from '@components/HostGuardrailsSection'
import { GUARDRAIL_MARKETPLACE_ROUTE } from '@components/HostGuardrailsSection/constants'
import { TabBar } from '@components/TabBar'
import { CONTROL_ROUTES } from '@constants/routes'
import type { AdvancedSubTab, HostAdvancedTabProps } from './types'

const ADVANCED_SUB_TABS: { key: AdvancedSubTab; label: string }[] = [
  { key: 'hooks', label: 'Hooks' },
  { key: 'env', label: 'Env vars' },
  { key: 'lifecycle', label: 'Agent type' },
]

const DEFAULT_SUB_TAB: AdvancedSubTab = 'hooks'

export function HostAdvancedTab({
  busy,
  alwaysOnReason,
  typeUnavailable,
  agentType,
  onSaveAgentType,
  hostName,
  initialGuardrails,
  initialLoading,
  onSaveGuardrails,
  onActionsChange,
}: HostAdvancedTabProps) {
  const router = useRouter()
  const routerRef = useRef(router)
  routerRef.current = router
  const [draftType, setDraftType] = useState(agentType)
  useEffect(() => setDraftType(agentType), [agentType])
  const [subTab, setSubTab] = useState<AdvancedSubTab>(DEFAULT_SUB_TAB)

  useEffect(() => {
    if (!onActionsChange || initialLoading || subTab !== 'hooks') return
    onActionsChange(
      <button
        type="button"
        className="cu-btn cu-btn--primary cu-btn--sm"
        onClick={() => routerRef.current.push(GUARDRAIL_MARKETPLACE_ROUTE)}
        disabled={busy}
      >
        Add hook
      </button>
    )
    return () => onActionsChange(null)
  }, [busy, initialLoading, onActionsChange, subTab])

  return (
    <section className="cu-advanced-tab" aria-label="Advanced">
      <TabBar<AdvancedSubTab>
        activeValue={subTab}
        ariaLabel="Advanced settings"
        className="cu-tabs--compact cu-advanced-tabs"
        onChange={setSubTab}
        options={ADVANCED_SUB_TABS.map(tab => ({ label: tab.label, value: tab.key }))}
      />

      <div className="cu-advanced-section">
        {subTab === 'hooks' && (
          <>
            {/* In the Hooks panel, where Advanced opens: per-tool approval was
                the sub-tab beside it. */}
            <p className="cu-muted">
              Per-tool approval moved to the{' '}
              <Link
                className="cu-link"
                href={CONTROL_ROUTES.agents.tab(hostName, 'approval-settings')}
              >
                Approvals tab
              </Link>
              .
            </p>
            {initialLoading ? (
              <div className="cu-empty" role="status" aria-label="Loading guardrail hooks">
                Loading…
              </div>
            ) : (
              <HostGuardrailsSection
                busy={busy}
                canWrite={
                  true /* TODO: wire to actual host:write check if/when per-field RBAC lands */
                }
                initialGuardrails={initialGuardrails}
                onSave={onSaveGuardrails}
                showAddAction={false}
              />
            )}
          </>
        )}

        {subTab === 'lifecycle' &&
          (initialLoading || typeUnavailable ? (
            <p role="status">{initialLoading ? 'Loading…' : 'Reload to view the agent type.'}</p>
          ) : (
            <div className="cu-form-stack">
              {alwaysOnReason && (
                <p role="status">This agent is running continuously. {alwaysOnReason}</p>
              )}
              <label htmlFor="agent-lifecycle-type">Agent type</label>
              <select
                id="agent-lifecycle-type"
                value={draftType}
                disabled={busy || initialLoading}
                onChange={event => setDraftType(event.target.value as typeof agentType)}
              >
                <option value="stateless">Stateless (suspends when idle)</option>
                <option value="stateful">Stateful (always on)</option>
              </select>
              <p className="cu-muted">
                Stateless agents suspend when idle and wake on demand. Desktop agents and agents
                with communication channels stay on even when configured as stateless. Changing the
                type restarts the agent. If scheduling is restricted, choose Stateful to create or
                enable scheduled tasks.
              </p>
              <button
                type="button"
                className="cu-btn cu-btn--primary"
                disabled={busy || initialLoading || draftType === agentType}
                onClick={() => void onSaveAgentType(draftType)}
              >
                Save
              </button>
            </div>
          ))}

        {subTab === 'env' && <HostEnvTable hostRef={hostName} onActionsChange={onActionsChange} />}
      </div>
    </section>
  )
}
