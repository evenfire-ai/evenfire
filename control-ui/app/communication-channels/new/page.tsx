'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useRouter, useSearchParams } from 'next/navigation'
import { AuthGate } from '@components/AuthGate'
import { ChannelCredentialsPanel } from '@components/ChannelCredentialsPanel'
import type { CredentialDraft } from '@components/ChannelCredentialsPanel/types'
import { useGrantEveryoneDialog } from '@components/ChannelGrantEveryoneDialog'
import { CommunicationChannelAccessSelector } from '@components/CommunicationChannelAccessSelector'
import { useChannelAccess } from '@components/CommunicationChannelAccessSelector/hooks'
import { CommunicationChannelIdentity } from '@components/CommunicationChannelIdentity'
import { CommunicationChannelProviderSetup } from '@components/CommunicationChannelProviderSetup'
import type { ProviderDraft } from '@components/CommunicationChannelProviderSetup/types'
import { CreateFlowPanel } from '@components/CreateFlowPanel'
import { CreatePageHeader } from '@components/CreatePageHeader'
import { CreateStepFlow } from '@components/CreateStepFlow'
import { DashboardLayout } from '@components/DashboardLayout'
import { IconBroadcast } from '@components/Sidebar/icons'
import { useToast } from '@components/Toast'
import { Button } from '@components/ui'
import {
  CHANNEL_NAME_TOO_LONG,
  CHANNEL_SAVE_TITLES,
  CREATE_AND_GIVE_ACCESS,
  CREATE_MAY_BE_INCOMPLETE,
  MEMBER_COUNT_UNAVAILABLE,
  grantedEveryoneText,
} from '@constants/communicationChannelAccess'
import { CHANNEL_STEP_DETAILS, CHANNEL_STEP_LABELS } from '@constants/communicationChannelFlow'
import { CONTROL_ROUTES } from '@constants/routes'
import { type HostResource, apiGet, apiSend } from '@lib/api'
import type { ChannelType } from '@lib/channelTypes'
import {
  type ChannelSaveAnswer,
  accessAfterAcceptedSave,
  buildAccessChange,
  changeAccessAgent,
  copiedChannelAccess,
  opensAgentToEveryone,
  storedChannelAccess,
} from '@lib/communicationChannelAccess'
import {
  slackReadableExternalBotIds,
  slackReadableExternalBotsError,
} from '@lib/communicationChannelEdit'
import {
  COMMUNICATION_CHANNEL_PROVIDERS,
  type CommunicationChannelProvider,
} from '@lib/communicationChannelProviders'
import {
  type ChannelSaveError,
  channelNameRefusalText,
  channelWriteErrorText,
  channelWriteFailure,
  unprocessedAccessText,
} from '@lib/communicationChannelSave'
import type { CommunicationChannelItem } from '@lib/communicationChannels'
import { isValidResourceSlug, toKebabCase } from '@lib/string'
import { teamsAppNameError } from '@lib/teamsSetup'

type ChannelProvider = CommunicationChannelProvider

/** Long enough to read a warning that the channels list does not repeat. */
const UNPROCESSED_ACCESS_TOAST_MS = 20_000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function requiredCredentialKeysForProvider(type: ChannelProvider): Array<keyof CredentialDraft> {
  if (type === 'telegram') return ['telegram-bot-token']
  if (type === 'teams') return ['teams-app-password']
  return ['slack-signing-secret', 'slack-bot-token']
}

function credentialLabel(key: keyof CredentialDraft): string {
  switch (key) {
    case 'telegram-bot-token':
      return 'Telegram bot token'
    case 'slack-signing-secret':
      return 'Slack signing secret'
    case 'slack-bot-token':
      return 'Slack Bot User OAuth token'
    case 'teams-app-password':
      return 'CLIENT_SECRET'
    default:
      return String(key)
  }
}

/**
 * Spec fields for the selected provider, and only that provider.
 *
 * This deliberately does not emit empty arrays for the providers that were not
 * selected. channel-reader guards its polling branches on the presence of the
 * provider array, and `[]` is truthy, so a Teams channel carrying `telegram: []`
 * entered the telegram branch, found no telegram adapter, and skipped every
 * remaining provider on that channel. Sending only the chosen provider keeps a
 * channel's spec an honest description of what it is.
 *
 * Slack sends only its settings: they turn Slack on, and nothing adds
 * conversations to `spec.slack`.
 *
 * This is the create payload, so there is nothing to clear: a POST builds a
 * fresh spec, and control-api validates each array only when it is present
 * (`if (Array.isArray(...))`). An edit flow that has to unset a previously
 * configured provider needs its own explicit empty array and must not rely on
 * this helper.
 */
function providerSettings(provider: ChannelProvider, draft: ProviderDraft) {
  if (provider === 'telegram') {
    return {
      telegram: [],
      telegramSettings: {
        botHandle: draft.telegramBotHandle.trim(),
        replyOnlyWhenMentioned: draft.telegramReplyOnlyWhenMentioned,
      },
    }
  }
  if (provider === 'slack') {
    const readableExternalBots = slackReadableExternalBotIds(draft.slackReadableExternalBots)
    return {
      slackSettings: {
        botHandle: draft.slackBotHandle.trim(),
        replyInThreads: draft.slackReplyInThreads,
        ...(readableExternalBots.length ? { readableExternalBots } : {}),
      },
    }
  }
  return {
    teams: [],
    teamsSettings: {
      appName: draft.teamsAppName.trim(),
      appId: draft.teamsAppId.trim(),
      tenantId: draft.teamsTenantId.trim(),
    },
  }
}

function providerFromParam(value: string | null): ChannelProvider | null {
  return COMMUNICATION_CHANNEL_PROVIDERS.find(provider => provider === value) ?? null
}

function extractChannel(response: unknown, name: string): CommunicationChannelItem | null {
  if (!response || typeof response !== 'object') return null
  const direct = response as CommunicationChannelItem
  if (direct.metadata || direct.spec) return direct
  const wrapped = response as {
    channel?: CommunicationChannelItem
    item?: CommunicationChannelItem
  }
  if (wrapped.item) return wrapped.item
  if (wrapped.channel) return wrapped.channel
  const list = response as { items?: CommunicationChannelItem[] }
  return list.items?.find(item => item.metadata?.name === name) ?? null
}

export default function CreateCommunicationChannelPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { showToast } = useToast()
  const copyFrom = searchParams.get('copyFrom')?.trim() || ''
  const copyProvider = providerFromParam(searchParams.get('provider'))
  const initialHost = searchParams.get('host')?.trim() || ''

  const [loadingHosts, setLoadingHosts] = useState(true)
  const [hosts, setHosts] = useState<HostResource[]>([])
  const [saving, setSaving] = useState(false)
  // A sentence, or the message of a create that failed.
  const [error, setError] = useState<string | ChannelSaveError>('')
  const [step, setStep] = useState(0)

  const [channelName, setChannelName] = useState('')
  const [activeProvider, setActiveProvider] = useState<ChannelProvider>(
    () => copyProvider || 'telegram'
  )
  const channelAccess = useChannelAccess(step === 2, initialHost)
  const { access, setAccess } = channelAccess
  const { confirmGrantEveryone, grantEveryoneDialog } =
    useGrantEveryoneDialog(CREATE_AND_GIVE_ACCESS)
  const formRef = useRef<HTMLFormElement | null>(null)
  const [draft, setDraft] = useState<ProviderDraft>({
    slackBotHandle: '',
    slackReplyInThreads: true,
    slackReadableExternalBots: [],
    teamsAppName: '',
    teamsAppId: '',
    teamsTenantId: '',
    telegramBotHandle: '',
    telegramReplyOnlyWhenMentioned: true,
  })
  const [pendingCredentials, setPendingCredentials] = useState<CredentialDraft>({})
  const appliedCopyKeyRef = useRef<string | null>(null)

  const visibleChannelTypes = useMemo<ChannelType[]>(() => [activeProvider], [activeProvider])
  const teamsBotNameError = teamsAppNameError(draft.teamsAppName)

  useEffect(() => {
    async function loadHosts() {
      setLoadingHosts(true)
      setError('')
      try {
        const response = (await apiGet('/api/v1/admin/hosts')) as { items?: HostResource[] }
        setHosts(response.items || [])
      } catch (loadError) {
        setError(loadError instanceof Error ? loadError.message : 'Failed to load hosts')
      } finally {
        setLoadingHosts(false)
      }
    }

    void loadHosts()
  }, [])

  useEffect(() => {
    if (!copyFrom || !copyProvider) return
    const copyKey = `${copyFrom}:${copyProvider}`
    if (appliedCopyKeyRef.current === copyKey) return
    appliedCopyKeyRef.current = copyKey

    async function loadCopySource() {
      setError('')
      try {
        const response = await apiGet(
          `/api/v1/admin/communication-channels/${encodeURIComponent(copyFrom)}`
        ).catch(async error => {
          if (error instanceof Error && error.message.includes('404')) {
            return apiGet('/api/v1/admin/communication-channels')
          }
          throw error
        })
        const source = extractChannel(response, copyFrom)
        if (!source) {
          setError(`Communication channel ${copyFrom} was not found.`)
          return
        }
        setChannelName('')
        setStep(0)
        setActiveProvider(copyProvider)
        setPendingCredentials({})
        setAccess(copiedChannelAccess(storedChannelAccess(source)))
      } catch (copyError) {
        setError(
          copyError instanceof Error
            ? copyError.message
            : 'Failed to load communication channel copy source'
        )
      }
    }

    void loadCopySource()
  }, [copyFrom, copyProvider, setAccess])

  function validateIdentityStep() {
    const normalizedChannelName = toKebabCase(channelName)
    if (!normalizedChannelName) {
      setError('Channel name is required.')
      return false
    }
    if (!isValidResourceSlug(normalizedChannelName)) {
      setError(CHANNEL_NAME_TOO_LONG)
      return false
    }
    if (normalizedChannelName !== channelName) setChannelName(normalizedChannelName)
    if (!access.hostRef.trim()) {
      setError('Agent is required.')
      return false
    }
    setError('')
    return true
  }

  function handleContinue() {
    if (validateIdentityStep()) setStep(1)
  }

  function handleProviderChange(nextProvider: ChannelProvider) {
    setActiveProvider(nextProvider)
    setPendingCredentials({})
    setError('')
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (step === 0) {
      handleContinue()
      return
    }
    if (step === 1) {
      if (validateProviderStep()) {
        setError('')
        setStep(2)
      }
      return
    }
    await handleCreateChannel()
  }

  function validateProviderStep() {
    for (const credentialKey of requiredCredentialKeysForProvider(activeProvider)) {
      const selectedValue = (pendingCredentials[credentialKey] || '').trim()
      if (!selectedValue) {
        setError(`${credentialLabel(credentialKey)} is required.`)
        return false
      }
    }
    if (
      activeProvider === 'telegram' &&
      !/^@?[A-Za-z0-9_]{5,32}$/.test(draft.telegramBotHandle.trim())
    ) {
      setError('A valid Telegram bot handle is required.')
      return false
    }
    if (activeProvider === 'slack' && !draft.slackBotHandle.trim()) {
      setError('Slack App Name is required.')
      return false
    }
    if (activeProvider === 'slack') {
      const readableBotsError = slackReadableExternalBotsError(draft.slackReadableExternalBots)
      if (readableBotsError) {
        setError(readableBotsError)
        return false
      }
    }
    if (activeProvider === 'teams') {
      if (teamsBotNameError) {
        setError(teamsBotNameError)
        return false
      }
      if (!UUID_RE.test(draft.teamsAppId.trim())) {
        setError('CLIENT_ID must be a valid UUID.')
        return false
      }
      if (!UUID_RE.test(draft.teamsTenantId.trim())) {
        setError('TENANT_ID must be a valid UUID.')
        return false
      }
    }

    return true
  }

  async function handleCreateChannel() {
    if (saving || !channelAccess.ready) return
    if (!validateIdentityStep()) {
      setStep(0)
      return
    }
    if (!validateProviderStep()) {
      setStep(1)
      return
    }

    setSaving(true)
    setError('')
    // Everything below uses the values of this press: the form is disabled
    // until the channel is created or the operator cancels.
    if (opensAgentToEveryone(access)) {
      const decision = await confirmGrantEveryone({ agent: access.hostRef, previousAgent: null })
      // The dialog has just read who has the agent, so that works again.
      if (decision !== 'countUnavailable') channelAccess.retryFailedHolders()
      if (decision !== 'confirmed') {
        // The button is disabled until now, so the dialog could not return the
        // focus to it.
        flushSync(() => {
          if (decision === 'countUnavailable') {
            setError({ outcome: 'notSaved', text: MEMBER_COUNT_UNAVAILABLE })
          }
          setSaving(false)
        })
        formRef.current?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus()
        return
      }
    }
    try {
      const normalizedChannelName = toKebabCase(channelName)
      const cleanedCredentials: CredentialDraft = {}
      for (const [key, value] of Object.entries(pendingCredentials) as Array<
        [keyof CredentialDraft, string | undefined]
      >) {
        const trimmed = (value || '').trim()
        if (trimmed.length > 0) cleanedCredentials[key] = trimmed
      }

      const created = accessAfterAcceptedSave(access)
      const answer = (await apiSend('POST', '/api/v1/admin/communication-channels', {
        metadata: {
          name: normalizedChannelName,
        },
        spec: {
          hostRef: created.hostRef.trim(),
          access: { mode: created.mode, users: created.users, teams: created.teams },
          ...providerSettings(activeProvider, draft),
        },
        accessChange: buildAccessChange(access),
        credentials: cleanedCredentials,
      })) as ChannelSaveAnswer | undefined
      const unprocessed = unprocessedAccessText(access, answer)
      if (unprocessed) {
        // The channel exists, so this form cannot be sent again.
        showToast(unprocessed, { tone: 'warning', durationMs: UNPROCESSED_ACCESS_TOAST_MS })
      } else {
        const granted = answer?.grantedEveryone
        showToast(
          granted
            ? `Communication channel created. ${grantedEveryoneText(granted)}`
            : 'Communication channel created.',
          { tone: 'success' }
        )
      }
      router.push(CONTROL_ROUTES.externalChannels.root)
    } catch (createError) {
      setError({
        outcome: channelWriteFailure(createError) === 'unknown' ? 'maybeCreated' : 'notSaved',
        text:
          channelNameRefusalText(createError, toKebabCase(channelName)) ??
          channelWriteErrorText(
            createError,
            channelAccess.nameOf,
            CREATE_MAY_BE_INCOMPLETE,
            false
          ) ??
          (createError instanceof Error
            ? createError.message
            : 'Failed to create communication channel'),
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <AuthGate>
      <DashboardLayout isDetailPage>
        <CreateFlowPanel
          header={
            <CreatePageHeader
              icon={<IconBroadcast />}
              title="Create communication channel"
              subtitle="Define a bot channel and choose who can talk to its agent."
              backLabel="Back to channels"
              onBack={() => router.push(CONTROL_ROUTES.externalChannels.root)}
              backDisabled={saving}
            />
          }
        >
          <form ref={formRef} className="cu-channel-create-panel" onSubmit={handleSubmit}>
            <CreateStepFlow
              ariaLabel="Create channel steps"
              currentStep={step}
              onStepChange={next => {
                if (saving) return
                if (next > 0 && !validateIdentityStep()) return
                if (next > 1 && !validateProviderStep()) return
                setError('')
                setStep(next)
              }}
              steps={CHANNEL_STEP_DETAILS}
              stepLabels={CHANNEL_STEP_LABELS}
              titleId="create-channel-title"
            >
              <div hidden={step !== 0}>
                <CommunicationChannelIdentity
                  channelName={channelName}
                  onNameChange={setChannelName}
                  agentName={access.hostRef}
                  onAgentChange={hostRef =>
                    setAccess(current => changeAccessAgent(current, hostRef))
                  }
                  agentOptions={hosts
                    .map(host => host.metadata?.name || '')
                    .filter(Boolean)
                    .map(value => ({ value, label: value }))}
                  loadingAgents={loadingHosts}
                  disabled={saving}
                />
              </div>
              <div hidden={step !== 1}>
                <div className="cu-form-stack cu-agent-form-stack--wide">
                  <CommunicationChannelProviderSetup
                    channelName={channelName}
                    activeProvider={activeProvider}
                    draft={draft}
                    onChange={next => setDraft(current => ({ ...current, ...next }))}
                    onProviderChange={handleProviderChange}
                    saving={saving}
                    credentials={
                      <ChannelCredentialsPanel
                        ccName={channelName.trim()}
                        pending
                        presentation="inline"
                        requiredKeys={requiredCredentialKeysForProvider(activeProvider)}
                        onPendingChange={setPendingCredentials}
                        visibleChannelTypes={visibleChannelTypes}
                      />
                    }
                  />
                </div>
              </div>
              {step === 2 ? (
                <CommunicationChannelAccessSelector
                  editor={channelAccess}
                  agentHost={hosts.find(host => host.metadata?.name === access.hostRef)}
                  disabled={saving}
                  provider={activeProvider}
                />
              ) : null}

              {typeof error === 'object' ? (
                <div className="cu-warning-card cu-warning-card--error" role="alert">
                  <strong>{CHANNEL_SAVE_TITLES[error.outcome]}</strong>
                  <span>{error.text}</span>
                </div>
              ) : error ? (
                <div className="cu-banner cu-banner--error">{error}</div>
              ) : null}

              <div className="cu-create-actions">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (step === 0) router.push(CONTROL_ROUTES.externalChannels.root)
                    else {
                      setError('')
                      setStep(step - 1)
                    }
                  }}
                  disabled={saving}
                >
                  {step === 0 ? 'Cancel' : 'Back'}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={saving || (step === 2 && !channelAccess.ready)}
                >
                  {step < 2 ? 'Continue' : saving ? 'Creating...' : 'Create channel'}
                </Button>
              </div>
            </CreateStepFlow>
          </form>
        </CreateFlowPanel>
      </DashboardLayout>
      {grantEveryoneDialog}
    </AuthGate>
  )
}
