'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { AuthGate } from '@components/AuthGate'
import { FormSectionsSkeleton } from '@components/BodyLoadingSkeleton'
import { ChannelCredentialsPanel } from '@components/ChannelCredentialsPanel'
import type { CredentialEditStates, CredentialKey } from '@components/ChannelCredentialsPanel/types'
import { CommunicationChannelAccessSelector } from '@components/CommunicationChannelAccessSelector'
import { CommunicationChannelConversationsTable } from '@components/CommunicationChannelConversations'
import type { CommunicationChannelConversation } from '@components/CommunicationChannelConversations/types'
import { CommunicationChannelIdentity } from '@components/CommunicationChannelIdentity'
import { CommunicationChannelProviderSetup } from '@components/CommunicationChannelProviderSetup'
import { CommunicationChannelCredentialsBadge } from '@components/CommunicationChannelsTable'
import { useConfirmDialog } from '@components/ConfirmDialog'
import { CreateFlowPanel } from '@components/CreateFlowPanel'
import { CreatePageHeader } from '@components/CreatePageHeader'
import { CreateStepFlow } from '@components/CreateStepFlow'
import { DashboardLayout } from '@components/DashboardLayout'
import { IconBroadcast } from '@components/Sidebar/icons'
import { useToast } from '@components/Toast'
import { CHANNEL_STEP_DETAILS, CHANNEL_STEP_LABELS } from '@constants/communicationChannelFlow'
import { CONTROL_ROUTES } from '@constants/routes'
import { apiGet, apiSend, isSilentApiError } from '@lib/api'
import {
  type CredentialOperation,
  buildCredentialOperationPlan,
  cleanCredentialStates,
  credentialStateIsDirty,
} from '@lib/channelCredentialSave'
import type { ChannelType } from '@lib/channelTypes'
import {
  type CommunicationChannelDraftState,
  buildCommunicationChannelSpec,
  communicationChannelInitialTab,
  createCommunicationChannelDraft,
  hasSlackProviderConfig,
  hasSlackSpecConfig,
  hasTeamsConfigForRequestUrl,
} from '@lib/communicationChannelEdit'
import { type CommunicationChannelProvider } from '@lib/communicationChannelProviders'
import {
  type CommunicationChannelCondition,
  type CommunicationChannelItem,
  slackWebhookUrlForChannelName,
  teamsWebhookUrlForChannelName,
} from '@lib/communicationChannels'
import { teamsAppNameError } from '@lib/teamsSetup'
import {
  SlackEmailPermissionNotice,
  type SlackEmailPermissionView,
  readSlackEmailPermissionState,
} from './SlackEmailPermissionNotice'

type ChannelProvider = CommunicationChannelProvider
type DraftState = CommunicationChannelDraftState

type HostItem = {
  metadata?: { name?: string; namespace?: string }
}

type HostsResponse = {
  hosts?: HostItem[]
  items?: HostItem[]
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

/** Detail shown under the panel's read-failed banner when the request itself
 *  succeeded but the body did not carry a usable key list. */
const CREDENTIALS_SHAPE_ERROR = 'The credentials response did not list the stored keys.'
/** Same, when the request threw something that is not an Error. */
const CREDENTIALS_REQUEST_ERROR = 'The credentials request failed.'
/** Reasons shown under "cannot verify" when the permission read itself failed. */
const SLACK_EMAIL_PERMISSION_SHAPE_ERROR = 'The permission response did not carry a state.'
const SLACK_EMAIL_PERMISSION_REQUEST_ERROR = 'The permission request failed.'

/** Copy of the "Confirmed conversations" panel and its Delete confirm. */
const CONFIRMED_CONVERSATIONS_SUBTITLE =
  'Conversations are connected from Profile UI and can be removed here.'
const SLACK_CONFIRMED_CONVERSATIONS_SUBTITLE =
  'Conversations confirmed with a code from Profile UI. This list no longer decides who receives Slack approvals, and removing a conversation here does not unlink anyone.'
const DELETE_CONVERSATION_MESSAGE =
  'Delete this confirmed conversation from the communication channel?'
const SLACK_DELETE_CONVERSATION_MESSAGE =
  'Delete this confirmed conversation from the communication channel? It removes the conversation from this list only: no one is unlinked, and the list does not decide who receives Slack approvals.'

/**
 * Key names from `GET .../credentials`, or `undefined` when the answer is not
 * usable. Undefined is never "nothing stored": callers turn it into the panel's
 * read-failed state, which says so and offers a retry.
 */
function extractCredentialKeys(response: unknown): string[] | undefined {
  if (!response || typeof response !== 'object') return undefined
  const keys = (response as { keys?: unknown }).keys
  if (!Array.isArray(keys)) return undefined
  return keys.filter((key): key is string => typeof key === 'string')
}

/** The provider types a channel spec configures, as the credential plan reads them. */
function credentialChannelTypesOfSpec(
  spec: ReturnType<typeof buildCommunicationChannelSpec>
): ChannelType[] {
  return [
    ...(spec.telegram || spec.telegramSettings ? (['telegram'] as const) : []),
    ...(spec.slack || spec.slackSettings ? (['slack'] as const) : []),
    ...(spec.teams || spec.teamsSettings ? (['teams'] as const) : []),
    ...(spec.email ? (['email'] as const) : []),
  ]
}

/**
 * What one Save learned about its channel spec `PUT`.
 * - `accepted`: a 2xx answer.
 * - `refused`: an answer the route gives before it writes the channel: any 4xx
 *   other than `communication_channel_crd_outdated`, and the 503
 *   `slack_app_check_unavailable` of the Slack app check.
 * - `unknown`: no answer arrived (a timeout or a network error throws without
 *   a `status`), a 5xx other than that 503, or the 409
 *   `communication_channel_crd_outdated`, which the route sends after the write.
 * - `notSent`: the spec was not dirty.
 */
type SpecOutcome = 'accepted' | 'refused' | 'unknown' | 'notSent'

function specPutFailureOutcome(error: unknown): 'refused' | 'unknown' {
  const answer =
    error && typeof error === 'object' ? (error as { status?: unknown; code?: unknown }) : {}
  if (typeof answer.status !== 'number') return 'unknown'
  if (
    answer.status >= 400 &&
    answer.status <= 499 &&
    answer.code !== 'communication_channel_crd_outdated'
  ) {
    return 'refused'
  }
  if (answer.status === 503 && answer.code === 'slack_app_check_unavailable') return 'refused'
  return 'unknown'
}

/** The two one-app refusal codes of control-api's save check. */
function isSlackAppRefusal(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return code === 'slack_app_shared' || code === 'slack_bot_token_rejected'
}

/**
 * The server's refusal sentence: the response body's `error` string, which the
 * error thrown by `apiSend` keeps as `body.error`. It is not `error.message`,
 * which starts with the status. Both refusal bodies carry the string.
 */
function slackAppRefusalText(error: unknown): string {
  const body = error && typeof error === 'object' ? (error as { body?: unknown }).body : undefined
  const text = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined
  if (typeof text !== 'string') {
    throw new Error('A one-app refusal response must carry its error text.')
  }
  return text
}

function saveErrorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Failed to save communication channel'
}

/** An error text as a sentence: one final period, never two. */
function asSentence(text: string): string {
  return text.endsWith('.') ? text : `${text}.`
}

function conversationsForProvider(
  provider: ChannelProvider,
  draft: DraftState
): CommunicationChannelConversation[] {
  const conversations =
    provider === 'telegram' ? draft.telegram : provider === 'slack' ? draft.slack : draft.teams
  return conversations.map(group => ({
    ...group,
    provider,
  }))
}

export default function EditCommunicationChannelPage() {
  const router = useRouter()
  const params = useParams<{ name: string }>()
  const name = decodeURIComponent(params?.name ?? '')
  const { confirm, confirmDialog } = useConfirmDialog()
  const { showToast } = useToast()

  const [item, setItem] = useState<CommunicationChannelItem | null>(null)
  const [draft, setDraft] = useState<DraftState | null>(null)
  const [savedDraft, setSavedDraft] = useState<DraftState | null>(null)
  const [credentialEditStates, setCredentialEditStates] = useState<CredentialEditStates>({})
  const [step, setStep] = useState(0)
  const [activeTab, setActiveTab] = useState<ChannelProvider>('telegram')
  const [hosts, setHosts] = useState<HostItem[]>([])
  // Which credential keys the channel's Secret actually holds. Undefined until
  // the read lands, so the panel renders pending instead of "nothing stored".
  const [storedCredentialKeys, setStoredCredentialKeys] = useState<string[] | undefined>(undefined)
  // Why that read failed, when it did. Undefined keys ALONE cannot say whether
  // the read is still running or is over and broken, and the panel disables
  // itself while it believes a read is in flight — so swallowing the error left
  // every credential control dead until a page reload, with no way to tell.
  const [credentialKeysError, setCredentialKeysError] = useState('')
  // Drops a stale credentials response when the read is retried or `name` changes.
  const credentialsRequestId = useRef(0)
  // Whether the Slack app holds users:read.email. Read once per load, only for
  // a stored Slack channel; its own state, so a failure never fails the page.
  const [slackEmailPermission, setSlackEmailPermission] = useState<SlackEmailPermissionView>({
    kind: 'none',
  })
  const slackEmailPermissionRequestId = useRef(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [saveRefreshPending, setSaveRefreshPending] = useState(false)
  // The channel's status conditions, kept apart from `item`: the status poll
  // must never rebuild the draft, the step or the provider tab, which `load()`
  // resets. `statusError` is set while the newest status read has failed.
  const [statusConditions, setStatusConditions] = useState<
    CommunicationChannelCondition[] | undefined
  >(undefined)
  const [statusError, setStatusError] = useState('')
  // Counts the polls that brought a status, so a page load that answers after
  // one of them does not replace it with an older status.
  const statusPollsApplied = useRef(0)

  function backToChannels() {
    router.push(CONTROL_ROUTES.externalChannels.root)
  }

  // Key names only — the API never returns values. A failure here must not take
  // the whole page down, must not be read as "no credentials", and must not be
  // read as "still loading" either: it is its own state, with a retry.
  const loadCredentialKeys = useCallback(async (channelName: string) => {
    if (!channelName) return
    const id = ++credentialsRequestId.current
    setStoredCredentialKeys(undefined)
    setCredentialKeysError('')
    try {
      const response = await apiGet(
        `/api/v1/admin/communication-channels/${encodeURIComponent(channelName)}/credentials`
      )
      if (id !== credentialsRequestId.current) return
      const keys = extractCredentialKeys(response)
      if (!keys) {
        setCredentialKeysError(CREDENTIALS_SHAPE_ERROR)
        return
      }
      setStoredCredentialKeys(keys)
      return keys
    } catch (error) {
      // A silent error is an expired session: the app is already redirecting,
      // so a banner about credentials would just be noise on the way out.
      if (id !== credentialsRequestId.current || isSilentApiError(error)) return
      setCredentialKeysError(error instanceof Error ? error.message : CREDENTIALS_REQUEST_ERROR)
    }
  }, [])

  // One auth.test per call on the server, so it runs once per page load and
  // never from the channels table. A failed read is shown as "cannot verify"
  // with its reason, never as granted.
  const loadSlackEmailPermission = useCallback(async (channelName: string) => {
    const id = ++slackEmailPermissionRequestId.current
    setSlackEmailPermission({ kind: 'none' })
    try {
      const response = await apiGet(
        `/api/v1/admin/communication-channels/${encodeURIComponent(channelName)}/slack-email-permission`
      )
      if (id !== slackEmailPermissionRequestId.current) return
      const state = readSlackEmailPermissionState(response)
      setSlackEmailPermission(
        state
          ? { kind: 'answered', state }
          : { kind: 'failed', reason: SLACK_EMAIL_PERMISSION_SHAPE_ERROR }
      )
    } catch (error) {
      // An expired session: the app is already redirecting (as above).
      if (id !== slackEmailPermissionRequestId.current || isSilentApiError(error)) return
      setSlackEmailPermission({
        kind: 'failed',
        reason: error instanceof Error ? error.message : SLACK_EMAIL_PERMISSION_REQUEST_ERROR,
      })
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      setLoadError('')
      const pollsAppliedAtStart = statusPollsApplied.current
      try {
        const [channelResponse, hostsResponse] = await Promise.all([
          apiGet(`/api/v1/admin/communication-channels/${encodeURIComponent(name)}`).catch(
            async error => {
              if (isSilentApiError(error)) return null
              return apiGet('/api/v1/admin/communication-channels')
            }
          ),
          apiGet('/api/v1/admin/hosts') as Promise<HostsResponse | HostItem[]>,
          // Runs alongside the other two, but owns its own state: a credentials
          // failure is reported in the panel, not by failing the page load.
          loadCredentialKeys(name),
        ])
        if (cancelled || channelResponse === null) return
        const nextItem = extractChannel(channelResponse, name)
        if (!nextItem) {
          setLoadError(`Communication channel ${name} was not found.`)
          return
        }
        const nextHosts = Array.isArray(hostsResponse)
          ? hostsResponse
          : hostsResponse.items || hostsResponse.hosts || []
        setItem(nextItem)
        if (pollsAppliedAtStart === statusPollsApplied.current) {
          setStatusConditions(nextItem.status?.conditions)
          setStatusError('')
        }
        const nextDraft = createCommunicationChannelDraft(nextItem)
        setDraft(nextDraft)
        setSavedDraft(nextDraft)
        setCredentialEditStates({})
        setSaveRefreshPending(false)
        setActiveTab(communicationChannelInitialTab(nextItem))
        setHosts(nextHosts)
        // Keyed on the stored channel, not the draft: editing the draft never
        // re-reads it or hides its answer.
        if (hasSlackSpecConfig(nextDraft)) {
          void loadSlackEmailPermission(name)
        } else {
          slackEmailPermissionRequestId.current += 1
          setSlackEmailPermission({ kind: 'none' })
        }
      } catch (error) {
        if (isSilentApiError(error)) return
        if (!cancelled) {
          setLoadError(
            error instanceof Error ? error.message : 'Failed to load communication channel'
          )
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    if (name) void load()
    return () => {
      cancelled = true
    }
  }, [name, loadCredentialKeys, loadSlackEmailPermission])

  // Every 10 s, re-read the channel for its status conditions only. The poll
  // passes a signal: `apiGet` shares an in-flight read only between reads
  // without one, so the read after a save never gets a poll's older answer.
  // A tick that finds the previous poll still pending does nothing.
  useEffect(() => {
    if (!name) return
    const controller = new AbortController()
    let pending = false
    async function pollStatus() {
      if (pending) return
      pending = true
      try {
        const response = await apiGet(
          `/api/v1/admin/communication-channels/${encodeURIComponent(name)}`,
          {},
          { signal: controller.signal }
        )
        if (controller.signal.aborted) return
        const polled = extractChannel(response, name)
        if (!polled) {
          setStatusError(`Communication channel ${name} was not found.`)
          return
        }
        statusPollsApplied.current += 1
        setStatusConditions(polled.status?.conditions)
        setStatusError('')
      } catch (error) {
        // A silent error is an expired session: the app is already redirecting.
        if (controller.signal.aborted || isSilentApiError(error)) return
        setStatusError(error instanceof Error ? error.message : 'The status request failed.')
      } finally {
        pending = false
      }
    }
    const timer = setInterval(() => void pollStatus(), 10_000)
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [name])

  const visibleChannelTypes = useMemo<ChannelType[]>(() => [activeTab], [activeTab])
  const validCredentialChannelTypes = useMemo<ChannelType[]>(() => {
    if (!draft) return []
    return credentialChannelTypesOfSpec(buildCommunicationChannelSpec(draft))
  }, [draft])
  const specDirty = useMemo(
    () =>
      Boolean(
        draft &&
        savedDraft &&
        JSON.stringify(buildCommunicationChannelSpec(draft)) !==
          JSON.stringify(buildCommunicationChannelSpec(savedDraft))
      ),
    [draft, savedDraft]
  )
  const credentialsDirty = Object.values(credentialEditStates).some(credentialStateIsDirty)
  const formDirty = specDirty || credentialsDirty || saveRefreshPending
  const activeConversations = draft ? conversationsForProvider(activeTab, draft) : []
  // Gated on the DRAFT, not the persisted item. Slack's own order is manifest
  // first, credentials second: the bot token only exists after the app has been
  // created and installed, so a manifest that needed a saved Slack spec could
  // only ever appear after the operator had already done the step it describes.
  // The URL depends only on namespace/name, both fixed at create time, and the
  // reader resolves that id regardless of slackSettings, so a draft-derived URL
  // is already server-truthful. The guard against a copyable dead end on a
  // non-Slack channel is kept: no Slack config in the draft, no URL. A bot
  // handle the draft only inherited from the clerum.io/slack-bot-label
  // annotation is not Slack config, which is why this is not hasSlackConfig.
  // It is not hasSlackSpecConfig either: that one counts the annotation when the
  // spec carries Slack settings, so the save keeps them; this gate does not.
  const slackRequestUrl =
    draft && hasSlackProviderConfig(draft)
      ? slackWebhookUrlForChannelName(
          item?.metadata?.name?.trim() || name,
          item?.metadata?.namespace
        )
      : null
  // Gated on the DRAFT, not the persisted item, for the same reason as Slack
  // above: the Teams bot credentials only exist after `teams app create` has
  // run, and that command needs this URL. A URL that required a saved
  // teamsSettings could only appear after the operator had already done the
  // step it describes. The URL depends only on namespace/name, both fixed at
  // create time, and the reader resolves that id regardless of teamsSettings.
  const teamsRequestUrl =
    draft && hasTeamsConfigForRequestUrl(draft)
      ? teamsWebhookUrlForChannelName(
          item?.metadata?.name?.trim() || name,
          item?.metadata?.namespace
        )
      : null

  /** Both Save and conversation deletion validate before writing a full spec. */
  function draftValidationError(nextDraft: DraftState): string | null {
    const spec = buildCommunicationChannelSpec(nextDraft)
    const teamsAppName = spec.teamsSettings?.appName
    const nameError = teamsAppName === undefined ? null : teamsAppNameError(teamsAppName)
    if (nameError) return nameError

    // Legacy email-only/providerless records remain editable through their URL.
    // Once a record has a supported provider, an edit must not remove its last
    // one: that would make it unreachable through all three provider tabs.
    // "Has a provider" is read from the spec a save would write, so the guard
    // and the PUT body cannot disagree: a provider the save would drop does not
    // count, so a stale Slack label on a spec without Slack settings is not one.
    const hasProvider = (value: DraftState) => {
      const providerSpec = buildCommunicationChannelSpec(value)
      return Boolean(providerSpec.telegram || providerSpec.slack || providerSpec.teams)
    }
    return savedDraft && hasProvider(savedDraft) && !hasProvider(nextDraft)
      ? 'Keep at least one channel provider configured before saving.'
      : null
  }

  /**
   * Conversation deletion persists a full spec independently of handleSave.
   * Keep its validation aligned with Save through draftValidationError, so a
   * conversation action cannot persist a value Save would refuse.
   *
   * After the PUT the channel is read back, as handleSave does, and the draft
   * and saved draft are rebuilt from what the server now stores. Copying
   * nextDraft instead kept the flags createCommunicationChannelDraft derived
   * from the spec loaded with the page (slackSettingsPersisted,
   * slackBotHandleFromAnnotation): on a channel whose Slack handle comes from
   * the clerum.io/slack-bot-label annotation, the first delete writes
   * slackSettings, but a second delete in the same page session still read the
   * handle as a leftover label and dropped Slack from the CR.
   *
   * Returns false when nothing was persisted, so callers do not navigate away
   * from an unsaved page -- neither on a rejected value nor on a failed PUT.
   * When the PUT succeeded and only the read-back failed it returns true, says
   * so, and leaves a refresh pending that Save performs.
   */
  async function persistDraft(nextDraft: DraftState, successMessage: string): Promise<boolean> {
    const spec = buildCommunicationChannelSpec(nextDraft)
    const validationError = draftValidationError(nextDraft)
    if (validationError) {
      setSaveError(validationError)
      return false
    }
    setSaving(true)
    setSaveError('')
    let persisted = false
    try {
      await apiSend('PUT', `/api/v1/admin/communication-channels/${encodeURIComponent(name)}`, {
        spec,
      })
      persisted = true
      const channelResponse = await apiGet(
        `/api/v1/admin/communication-channels/${encodeURIComponent(name)}`
      )
      const storedItem = extractChannel(channelResponse, name)
      if (!storedItem) throw new Error(`Communication channel ${name} was not found.`)
      const storedDraft = createCommunicationChannelDraft(storedItem)
      setItem(storedItem)
      setDraft(storedDraft)
      setSavedDraft(storedDraft)
      showToast(successMessage, { tone: 'success' })
      return true
    } catch (error) {
      if (persisted) {
        // The write landed; only the read-back failed. Show the change that was
        // written and leave the refresh to Save, which re-reads the channel.
        setDraft(nextDraft)
        setSavedDraft(nextDraft)
        setSaveRefreshPending(true)
        setSaveError(
          'Channel settings were saved, but the authoritative refresh failed. Retry Save to refresh before changing the channel again.'
        )
        return true
      }
      setSaveError(error instanceof Error ? error.message : 'Failed to save communication channel')
      return false
    } finally {
      setSaving(false)
    }
  }

  async function handleSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!draft || saving) return
    const spec = buildCommunicationChannelSpec(draft)
    const plan = buildCredentialOperationPlan(
      credentialEditStates,
      validCredentialChannelTypes,
      storedCredentialKeys ?? null
    )
    const validationError = draftValidationError(draft)
    if (validationError || plan.invalidLabels.length) {
      setSaveError(
        validationError ||
          `Credential changes are no longer valid for: ${plan.invalidLabels.join(', ')}.`
      )
      return
    }
    if (!specDirty && plan.operations.length === 0 && !saveRefreshPending) return

    setSaving(true)
    setSaveError('')
    const channelPath = `/api/v1/admin/communication-channels/${encodeURIComponent(name)}`
    // Facts of this submit only. No message is chosen from what an earlier
    // submit or a conversation delete did: `saveRefreshPending` says that the
    // page owes a refresh, never what this submit saved.
    let specOutcome: SpecOutcome = 'notSent'
    let specError: unknown = undefined
    let credentialsSaved = false
    const failedLabels: string[] = []
    const refusedCredentials: { label: string; text: string }[] = []
    const successful: CredentialKey[] = []
    const replacements = plan.operations.filter(operation => operation.kind === 'replace')
    let clears: CredentialOperation[] = plan.operations.filter(
      operation => operation.kind === 'clear'
    )

    /** Appends every refused credential's sentence to the base message, one space apart. */
    function withRefusalSentences(message: string): string {
      const refusals = refusedCredentials
        .map(refusal => `${refusal.label} was not saved: ${asSentence(refusal.text)}`)
        .join(' ')
      if (!refusals) return message
      return message ? `${message} ${refusals}` : refusals
    }

    async function readStoredChannel() {
      const storedItem = extractChannel(await apiGet(channelPath), name)
      if (!storedItem) throw new Error(`Communication channel ${name} was not found.`)
      const storedDraft = createCommunicationChannelDraft(storedItem)
      return {
        storedItem,
        storedDraft,
        storedTypes: credentialChannelTypesOfSpec(buildCommunicationChannelSpec(storedDraft)),
      }
    }

    async function sendCredentialOperation(operation: CredentialOperation) {
      try {
        if (operation.kind === 'replace') {
          await apiSend('PUT', `${channelPath}/credentials`, { [operation.key]: operation.value })
        } else {
          await apiSend('DELETE', `${channelPath}/credentials/${encodeURIComponent(operation.key)}`)
        }
        successful.push(operation.key)
        credentialsSaved = true
      } catch (error) {
        if (isSlackAppRefusal(error)) {
          // A final refusal: the server sentence is shown apart from the
          // retryable failures, and the field stays dirty.
          refusedCredentials.push({
            label: operation.label,
            text: slackAppRefusalText(error),
          })
        } else {
          // Not dropped: the label is named in this submit's message, and the
          // field stays dirty so the next Save sends it again.
          failedLabels.push(operation.label)
        }
      }
    }

    function cleanSavedCredentials() {
      const saved = [...successful]
      setCredentialEditStates(current => cleanCredentialStates(current, saved))
      setSaveRefreshPending(true)
    }

    let storedItem: CommunicationChannelItem | null = null
    try {
      if (!specDirty) {
        // A clean spec writes no provider, so every operation is checked
        // against the providers the channel stores now, before any write.
        const stored = await readStoredChannel()
        storedItem = stored.storedItem
        const storedPlan = buildCredentialOperationPlan(
          credentialEditStates,
          stored.storedTypes,
          storedCredentialKeys ?? null
        )
        if (storedPlan.invalidLabels.length) {
          setItem(stored.storedItem)
          setDraft(stored.storedDraft)
          setSavedDraft(stored.storedDraft)
          setSaveError(
            `credential changes are no longer valid for: ${storedPlan.invalidLabels.join(', ')}.`
          )
          return
        }
      }

      // Replacements go before the spec: the server checks a spec against the
      // stored Secret (the one-Slack-app check, the keys of a newly enabled
      // provider), so a key the spec depends on must be stored first. A failed
      // replacement does not stop the spec; the server refuses the spec when it
      // depended on that key.
      for (const operation of replacements) await sendCredentialOperation(operation)
      if (successful.length) cleanSavedCredentials()

      if (specDirty) {
        try {
          await apiSend('PUT', channelPath, { spec })
          specOutcome = 'accepted'
          setSavedDraft(draft)
          setSaveRefreshPending(true)
        } catch (error) {
          // Not dropped: the outcome and the error choose this submit's message.
          specOutcome = specPutFailureOutcome(error)
          specError = error
        }
      }

      if (specOutcome === 'refused' || specOutcome === 'unknown') {
        // No clear and no read back: the spec may not be stored, and a clear
        // could leave a provider the stored spec keeps without its key. The
        // spec stays dirty, so the next Save sends the same PUT again. A
        // replacement stored here is read back into the key list, so the panel
        // and the next plan see it; a failure of that read shows in the panel.
        if (successful.length) await loadCredentialKeys(name)
        const errorText = saveErrorText(specError)
        const errorSentence = asSentence(errorText)
        const labels = failedLabels.join(', ')
        if (specOutcome === 'refused') {
          const slackAppRefusal = isSlackAppRefusal(specError)
          setSaveError(
            withRefusalSentences(
              failedLabels.length
                ? `Some credential changes failed: ${labels}, and channel settings were not saved: ${errorSentence}${slackAppRefusal ? '' : ' Retry Save to apply the remaining changes.'}`
                : credentialsSaved
                  ? `Credential changes were saved, but channel settings were not: ${errorSentence}${slackAppRefusal ? '' : ' Retry Save to apply the channel settings.'}`
                  : errorText
            )
          )
        } else {
          setSaveError(
            withRefusalSentences(
              failedLabels.length
                ? `Some credential changes failed: ${labels}, and channel settings may not have been saved: ${errorSentence} Retry Save to apply the remaining changes.`
                : credentialsSaved
                  ? `Credential changes were saved, but channel settings may not have been saved: ${errorSentence} Retry Save to send the channel settings again.`
                  : `Channel settings may not have been saved: ${errorSentence} Retry Save to send them again.`
            )
          )
        }
        return
      }

      const settingsPrefix = specOutcome === 'accepted' ? 'Channel settings were saved, but ' : ''
      if (specOutcome === 'accepted') {
        // The channel is read back after the accepted spec, which may have
        // removed a provider: each clear of this submit is checked against the
        // providers now stored. The replacements were already sent and are not
        // checked or sent again. The key list is the page's list when this
        // submit started; a key this submit clears is never one it replaced.
        const stored = await readStoredChannel()
        storedItem = stored.storedItem
        const clearStates: CredentialEditStates = Object.fromEntries(
          clears.map(operation => [operation.key, { status: 'cleared' as const }])
        )
        const clearPlan = buildCredentialOperationPlan(
          clearStates,
          stored.storedTypes,
          storedCredentialKeys ?? null
        )
        if (clearPlan.invalidLabels.length) {
          setItem(stored.storedItem)
          setDraft(stored.storedDraft)
          setSavedDraft(stored.storedDraft)
          setSaveError(
            withRefusalSentences(
              `${settingsPrefix}credential changes are no longer valid for: ${clearPlan.invalidLabels.join(', ')}.`
            )
          )
          return
        }
        clears = clearPlan.operations
      }

      const savedBeforeClears = successful.length
      for (const operation of clears) await sendCredentialOperation(operation)
      if (successful.length > savedBeforeClears) cleanSavedCredentials()

      const [refreshedChannel, refreshedKeys] = await Promise.all([
        apiGet(channelPath),
        loadCredentialKeys(name),
      ])
      if (!refreshedKeys) {
        throw new Error('Could not refresh authoritative credential presence after saving.')
      }
      const refreshedItem = extractChannel(refreshedChannel, name) ?? storedItem
      if (!refreshedItem) throw new Error(`Communication channel ${name} was not found.`)
      const refreshedDraft = createCommunicationChannelDraft(refreshedItem)
      setItem(refreshedItem)
      setDraft(refreshedDraft)
      setSavedDraft(refreshedDraft)
      setSaveRefreshPending(false)

      if (failedLabels.length) {
        setSaveError(
          withRefusalSentences(
            `${settingsPrefix}some credential changes failed: ${failedLabels.join(', ')}. Retry Save to apply the remaining changes.`
          )
        )
        return
      }
      if (refusedCredentials.length) {
        setSaveError(
          specOutcome === 'accepted'
            ? withRefusalSentences('Channel settings were saved, but')
            : withRefusalSentences('')
        )
        return
      }
      setCredentialEditStates({})
      showToast(`Communication channel ${name} updated.`, { tone: 'success' })
      backToChannels()
    } catch (error) {
      // A read of the stored channel or of the key list failed: before any
      // write, after the accepted spec, or in the final refresh. Not dropped:
      // the error is named in the message.
      const settingsPrefix = specOutcome === 'accepted' ? 'Channel settings were saved, but ' : ''
      if (failedLabels.length) {
        const refreshError = error instanceof Error ? error.message : 'refresh failed'
        setSaveError(
          withRefusalSentences(
            `${settingsPrefix}credential changes failed for: ${failedLabels.join(', ')}. The authoritative refresh also failed: ${refreshError}. Retry Save to apply remaining changes and refresh.`
          )
        )
      } else if (specOutcome === 'accepted') {
        setSaveRefreshPending(true)
        setSaveError(
          withRefusalSentences(
            'Channel settings were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes.'
          )
        )
      } else if (credentialsSaved) {
        setSaveRefreshPending(true)
        setSaveError(
          withRefusalSentences(
            'Credential changes were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes.'
          )
        )
      } else {
        // Nothing was written by this submit. `saveRefreshPending` keeps the
        // value an earlier write left, so the form stays dirty when a refresh
        // is still owed.
        setSaveError(withRefusalSentences(saveErrorText(error)))
      }
    } finally {
      setSaving(false)
    }
  }

  async function deleteConversation(conversation: CommunicationChannelConversation) {
    if (!draft || saving) return
    const shouldDelete = await confirm({
      title: 'Delete Conversation',
      message:
        conversation.provider === 'slack'
          ? SLACK_DELETE_CONVERSATION_MESSAGE
          : DELETE_CONVERSATION_MESSAGE,
      confirmLabel: 'Delete conversation',
      tone: 'danger',
    })
    if (!shouldDelete) return
    const nextDraft =
      conversation.provider === 'telegram'
        ? {
            ...draft,
            telegram: draft.telegram.filter(group => group.channelId !== conversation.channelId),
          }
        : conversation.provider === 'slack'
          ? {
              ...draft,
              slack: draft.slack.filter(group => group.channelId !== conversation.channelId),
            }
          : {
              ...draft,
              teams: draft.teams.filter(group => group.channelId !== conversation.channelId),
            }
    await persistDraft(nextDraft, 'Conversation deleted.')
  }

  return (
    <AuthGate>
      <DashboardLayout isDetailPage>
        <CreateFlowPanel
          header={
            <CreatePageHeader
              icon={<IconBroadcast />}
              title={`Edit Communication Channel: ${name}`}
              subtitle="Update agent access, provider settings, and write-only credentials."
              backLabel="Back to channels"
              onBack={backToChannels}
            />
          }
        >
          {loading ? (
            <FormSectionsSkeleton
              className="cu-channel-edit-form"
              label="Communication channel"
              primaryActionLabel="Save channel"
              sections={3}
            />
          ) : loadError ? (
            <div className="cu-create-content cu-channel-edit-form">
              <div className="cu-banner cu-banner--error" role="alert">
                {loadError}
              </div>
            </div>
          ) : item && draft ? (
            <form className="cu-channel-create-panel" onSubmit={handleSave}>
              <SlackEmailPermissionNotice view={slackEmailPermission} />
              <p className="cu-muted">
                Credentials:{' '}
                {statusError ? (
                  <span
                    className="cu-connector-badge cu-connector-badge--status-unknown"
                    title={statusError}
                  >
                    Status unavailable
                  </span>
                ) : (
                  <CommunicationChannelCredentialsBadge conditions={statusConditions} />
                )}
              </p>
              <CreateStepFlow
                ariaLabel="Channel details steps"
                currentStep={step}
                onStepChange={setStep}
                canSelectStep={() => !saving}
                steps={CHANNEL_STEP_DETAILS}
                stepLabels={CHANNEL_STEP_LABELS}
                titleId="edit-channel-title"
              >
                <div hidden={step !== 0}>
                  <CommunicationChannelIdentity
                    channelName={item.metadata?.name || name}
                    agentName={draft.hostRef}
                    onAgentChange={hostRef =>
                      setDraft(current =>
                        current
                          ? {
                              ...current,
                              hostRef,
                              accessTeamIds:
                                current.hostRef === hostRef ? current.accessTeamIds : [],
                              accessUserIds:
                                current.hostRef === hostRef ? current.accessUserIds : [],
                            }
                          : current
                      )
                    }
                    agentOptions={hosts.map(host => ({
                      value: host.metadata?.name || '',
                      label: host.metadata?.name || '-',
                    }))}
                    disabled={saving}
                  />
                </div>
                <div hidden={step !== 1}>
                  <CommunicationChannelProviderSetup
                    channelName={item.metadata?.name || name}
                    activeProvider={activeTab}
                    draft={draft}
                    onChange={(next, field) =>
                      setDraft(current =>
                        current
                          ? {
                              ...current,
                              ...next,
                              slackBotHandleFromAnnotation:
                                field === 'slackBotHandle'
                                  ? false
                                  : current.slackBotHandleFromAnnotation,
                              teamsAppNameFromAnnotation:
                                field === 'teamsAppName'
                                  ? false
                                  : current.teamsAppNameFromAnnotation,
                            }
                          : current
                      )
                    }
                    onProviderChange={setActiveTab}
                    saving={saving}
                    slackRequestUrlOverride={slackRequestUrl}
                    teamsRequestUrlOverride={teamsRequestUrl}
                    showRequestUrls
                    credentials={
                      <ChannelCredentialsPanel
                        ccName={item.metadata?.name || name}
                        presentation="inline"
                        visibleChannelTypes={visibleChannelTypes}
                        storedKeys={storedCredentialKeys}
                        storedKeysError={credentialKeysError}
                        onRetryStoredKeys={() => void loadCredentialKeys(name)}
                        editStates={credentialEditStates}
                        onEditStateChange={(key, state) =>
                          setCredentialEditStates(current => ({ ...current, [key]: state }))
                        }
                        saving={saving}
                      />
                    }
                  />

                  <section className="cu-channel-provider-panel">
                    <div className="cu-channel-provider-panel__head">
                      <div>
                        <p className="cu-section-title">Confirmed conversations</p>
                        <p className="cu-muted">
                          {activeTab === 'slack'
                            ? SLACK_CONFIRMED_CONVERSATIONS_SUBTITLE
                            : CONFIRMED_CONVERSATIONS_SUBTITLE}
                        </p>
                      </div>
                    </div>
                    <CommunicationChannelConversationsTable
                      conversations={activeConversations}
                      onDelete={deleteConversation}
                    />
                  </section>
                </div>
                <div hidden={step !== 2}>
                  <CommunicationChannelAccessSelector
                    showHeader={false}
                    agentName={draft.hostRef}
                    disabled={saving}
                    inlineDropdowns
                    selectedTeamIds={draft.accessTeamIds}
                    selectedUserIds={draft.accessUserIds}
                    onSelectedTeamIdsChange={accessTeamIds =>
                      setDraft(current => (current ? { ...current, accessTeamIds } : current))
                    }
                    onSelectedUserIdsChange={accessUserIds =>
                      setDraft(current => (current ? { ...current, accessUserIds } : current))
                    }
                  />
                </div>

                {saveError ? (
                  <div className="cu-banner cu-banner--error" role="alert">
                    {saveError}
                  </div>
                ) : null}

                <div className="cu-create-actions">
                  <button
                    type="button"
                    className="cu-btn cu-btn--ghost"
                    onClick={backToChannels}
                    disabled={saving}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="cu-btn cu-btn--secondary"
                    onClick={() => setStep(step < 2 ? step + 1 : step - 1)}
                    disabled={saving}
                  >
                    {step < 2 ? 'Continue' : 'Back'}
                  </button>
                  <button
                    type="submit"
                    className="cu-btn cu-btn--primary"
                    disabled={saving || !formDirty}
                  >
                    {saving ? 'Saving...' : 'Save changes'}
                  </button>
                </div>
              </CreateStepFlow>
            </form>
          ) : null}
        </CreateFlowPanel>
      </DashboardLayout>
      {confirmDialog}
    </AuthGate>
  )
}
