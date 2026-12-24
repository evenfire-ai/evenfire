'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useParams, useRouter } from 'next/navigation'
import { AuthGate } from '@components/AuthGate'
import { FormSectionsSkeleton } from '@components/BodyLoadingSkeleton'
import { ChannelCredentialsPanel } from '@components/ChannelCredentialsPanel'
import type { CredentialEditStates, CredentialKey } from '@components/ChannelCredentialsPanel/types'
import { useGrantEveryoneDialog } from '@components/ChannelGrantEveryoneDialog'
import { CommunicationChannelAccessSelector } from '@components/CommunicationChannelAccessSelector'
import { useChannelAccess } from '@components/CommunicationChannelAccessSelector/hooks'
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
import { SlackEmailPermissionNotice } from '@components/SlackEmailPermissionNotice'
import { useSlackEmailPermission } from '@components/SlackEmailPermissionNotice/hooks'
import { useToast } from '@components/Toast'
import {
  CHANNEL_SAVE_TITLES,
  EMAIL_CHANNEL_NEEDS_LIST,
  MEMBER_COUNT_UNAVAILABLE,
  SAVE_AND_GIVE_ACCESS,
  SAVE_MAY_BE_INCOMPLETE,
  grantedEveryoneText,
} from '@constants/communicationChannelAccess'
import { CHANNEL_STEP_DETAILS, CHANNEL_STEP_LABELS } from '@constants/communicationChannelFlow'
import { CONTROL_ROUTES } from '@constants/routes'
import { type HostResource, apiGet, apiSend, isSilentApiError } from '@lib/api'
import {
  type CredentialOperation,
  buildCredentialOperationPlan,
  cleanCredentialStates,
  credentialStateIsDirty,
} from '@lib/channelCredentialSave'
import type { ChannelType } from '@lib/channelTypes'
import {
  type ChannelSaveAnswer,
  type StoredChannelAccess,
  accessAfterAcceptedSave,
  accessListIsMissing,
  buildAccessChange,
  changeAccessAgent,
  hasAccessEdits,
  opensAgentToEveryone,
  resetChannelAccess,
  storedChannelAccess,
} from '@lib/communicationChannelAccess'
import {
  type CommunicationChannelDraftState,
  buildCommunicationChannelSettings,
  communicationChannelInitialTab,
  createCommunicationChannelDraft,
  hasSlackProviderConfig,
  hasSlackSpecConfig,
  hasTeamsConfigForRequestUrl,
  slackReadableExternalBotIds,
  slackReadableExternalBotsError,
} from '@lib/communicationChannelEdit'
import { type CommunicationChannelProvider } from '@lib/communicationChannelProviders'
import {
  type ChannelSaveError,
  asSentence,
  buildChannelSaveBody,
  buildConversationDeletionBody,
  channelRefusalText,
  channelWriteErrorText,
  channelWriteFailure,
  draftWithoutConversation,
  failedSaveOutcome,
  storedChannelOfAnswer,
  unprocessedAccessText,
} from '@lib/communicationChannelSave'
import {
  type CommunicationChannelCondition,
  type CommunicationChannelItem,
  communicationChannelCredentialsBadge,
  slackWebhookUrlForChannelName,
  teamsWebhookUrlForChannelName,
} from '@lib/communicationChannels'
import { teamsAppNameError } from '@lib/teamsSetup'

type ChannelProvider = CommunicationChannelProvider
type DraftState = CommunicationChannelDraftState

type HostsResponse = {
  hosts?: HostResource[]
  items?: HostResource[]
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

/** A save without Slack settings has no place for the bot list and would drop it. */
const READABLE_BOTS_NEED_SLACK_APP =
  'The bots in "Other bots the app may read" are saved only with a Slack App Name. Enter the Slack App Name, or clear that list.'
/** Shown on the Slack tab, which lists no conversations. */
const SLACK_CONVERSATIONS_TEXT = (
  <>
    Slack conversations are not listed: they do not decide who can use this channel. To stop a
    person, take away their access to the channel or its agent. <strong>Revoke</strong> (or{' '}
    <strong>Remove</strong>, when the account has no conversation), in the{' '}
    <strong>Linked accounts</strong> tab of their page under Users &amp; Teams, unlinks their Slack
    account and keeps the person out of every channel of that workspace until an administrator lets
    them in again.
  </>
)
/** What the "Confirmed conversations" panel lists, and what deleting an entry does not do. */
const CONFIRMED_CONVERSATIONS_SUBTITLE = {
  telegram: (
    <>
      Chats where someone confirmed a code. Apart from link codes, the bot reads no other chat.
      Deleting one does not unlink anyone or take away their access: do that in the channel&apos;s
      access, or with <strong>Revoke</strong> in the person&apos;s <strong>Linked accounts</strong>{' '}
      tab.
    </>
  ),
  teams: (
    <>
      Conversations where someone confirmed a code. Deleting one does not stop the people in it,
      unlink anyone or take away their access: do that in the channel&apos;s access, or with{' '}
      <strong>Revoke</strong> (or <strong>Remove</strong>, when the account has no conversation) in
      the person&apos;s <strong>Linked accounts</strong> tab.
    </>
  ),
}
const DELETE_CONVERSATION_MESSAGE = {
  telegram:
    'Delete this Telegram conversation? The bot stops answering everyone in that chat, and approvals in it are refused, until someone confirms a new code there. No one is unlinked and no one loses access to the channel.',
  teams:
    'Delete this Teams conversation? Its reply setting and its stored address are removed, and a notice may not reach it until someone writes there again. No one is unlinked and no one loses access to the channel.',
}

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

/**
 * The provider types a channel's settings configure, as the credential plan
 * reads them. A stored Slack list without `slackSettings` configures none.
 */
function credentialChannelTypesOfSettings(
  spec: ReturnType<typeof buildCommunicationChannelSettings>
): ChannelType[] {
  return [
    ...(spec.telegram || spec.telegramSettings ? (['telegram'] as const) : []),
    ...(spec.slackSettings ? (['slack'] as const) : []),
    ...(spec.teams || spec.teamsSettings ? (['teams'] as const) : []),
    ...(spec.email ? (['email'] as const) : []),
  ]
}

/**
 * What one Save learned about its channel spec `PUT`: a 2xx answer, one of the
 * two failures of `channelWriteFailure`, or nothing because the channel had no
 * change to send.
 */
type SpecOutcome = 'accepted' | 'refused' | 'unknown' | 'notSent'

function saveErrorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Failed to save communication channel'
}

function conversationsForProvider(
  provider: CommunicationChannelConversation['provider'],
  draft: DraftState
): CommunicationChannelConversation[] {
  return draft[provider].map(group => ({ ...group, provider }))
}

export default function EditCommunicationChannelPage() {
  const router = useRouter()
  const params = useParams<{ name: string }>()
  const name = decodeURIComponent(params?.name ?? '')
  const { confirm, confirmDialog } = useConfirmDialog()
  const { showToast } = useToast()

  // The channel object the server gave last and that `savedDraft` was built
  // from. A save sends its settings blocks as its base; the status poll never
  // replaces it.
  const [item, setItem] = useState<CommunicationChannelItem | null>(null)
  const [draft, setDraft] = useState<DraftState | null>(null)
  const [savedDraft, setSavedDraft] = useState<DraftState | null>(null)
  const [credentialEditStates, setCredentialEditStates] = useState<CredentialEditStates>({})
  const [step, setStep] = useState(0)
  // Agent, mode, list and marks, with the loaded copy they are compared with.
  // Only `setAccess(resetChannelAccess(...))` replaces that copy.
  const channelAccess = useChannelAccess(step === 2, '')
  const { access, setAccess } = channelAccess
  const { confirmGrantEveryone, grantEveryoneDialog } = useGrantEveryoneDialog(SAVE_AND_GIVE_ACCESS)
  const formRef = useRef<HTMLFormElement | null>(null)
  const [activeTab, setActiveTab] = useState<ChannelProvider>('telegram')
  const [hosts, setHosts] = useState<HostResource[]>([])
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
  // The loaded channel when it is stored with Slack, else null. Its email
  // permission is read once per load and on Retry; a failure never fails the page.
  const [storedSlackChannel, setStoredSlackChannel] = useState<string | null>(null)
  const slackEmailPermission = useSlackEmailPermission(storedSlackChannel)
  const emailLinkingNoticeShown = slackEmailPermission.view === 'missing'
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<ChannelSaveError | null>(null)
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
          apiGet('/api/v1/admin/hosts') as Promise<HostsResponse | HostResource[]>,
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
        setAccess(resetChannelAccess(storedChannelAccess(nextItem), nextDraft.email.length > 0))
        setCredentialEditStates({})
        setSaveRefreshPending(false)
        setActiveTab(communicationChannelInitialTab(nextItem))
        setHosts(nextHosts)
        // Keyed on the stored channel, not the draft: editing the draft never
        // re-reads it or hides its answer.
        setStoredSlackChannel(hasSlackSpecConfig(nextDraft) ? name : null)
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
  }, [name, loadCredentialKeys, setAccess])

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
    return credentialChannelTypesOfSettings(buildCommunicationChannelSettings(draft))
  }, [draft])
  const settingsDirty = useMemo(
    () =>
      Boolean(
        draft &&
        savedDraft &&
        JSON.stringify(buildCommunicationChannelSettings(draft)) !==
          JSON.stringify(buildCommunicationChannelSettings(savedDraft))
      ),
    [draft, savedDraft]
  )
  const specDirty = settingsDirty || hasAccessEdits(access)
  const credentialsDirty = Object.values(credentialEditStates).some(credentialStateIsDirty)
  const formDirty = specDirty || credentialsDirty || saveRefreshPending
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

  // Why the badge is not "Credentials ready", as text: its tooltip cannot be
  // reached with the keyboard.
  const credentialsBadge = communicationChannelCredentialsBadge(statusConditions)
  const credentialsReason = statusError
    ? 'The channel status could not be read. The page tries again every 10 seconds.'
    : credentialsBadge.tone === 'ready'
      ? undefined
      : credentialsBadge.title

  /** Both Save and conversation deletion validate before writing a full spec. */
  function draftValidationError(nextDraft: DraftState): string | null {
    const spec = buildCommunicationChannelSettings(nextDraft)
    const teamsAppName = spec.teamsSettings?.appName
    const nameError = teamsAppName === undefined ? null : teamsAppNameError(teamsAppName)
    if (nameError) return nameError
    // Read from the spec a save would write, not from the open tab: the list
    // travels in slackSettings whichever provider tab is showing.
    if (spec.slackSettings) {
      const botsError = slackReadableExternalBotsError(nextDraft.slackReadableExternalBots)
      if (botsError) return botsError
    } else if (slackReadableExternalBotIds(nextDraft.slackReadableExternalBots).length) {
      return READABLE_BOTS_NEED_SLACK_APP
    }

    // Legacy email-only/providerless records remain editable through their URL.
    // Once a record has a supported provider, an edit must not remove its last
    // one: that would make it unreachable through all three provider tabs.
    // "Has a provider" is read from the spec a save would write, so the guard
    // and the PUT body cannot disagree: a provider the save would drop does not
    // count, so a stale Slack label on a spec without Slack settings is not one.
    const hasProvider = (value: DraftState) => {
      const providerSpec = buildCommunicationChannelSettings(value)
      return Boolean(providerSpec.telegram || providerSpec.slackSettings || providerSpec.teams)
    }
    return savedDraft && hasProvider(savedDraft) && !hasProvider(nextDraft)
      ? 'Keep at least one channel provider configured before saving.'
      : null
  }

  /**
   * Shows a channel object the server gave. `item` is the base of the next save
   * and the drafts are what it is compared with, so the three move together.
   */
  function showStoredChannel(storedItem: CommunicationChannelItem) {
    const storedDraft = createCommunicationChannelDraft(storedItem)
    setItem(storedItem)
    setDraft(storedDraft)
    setSavedDraft(storedDraft)
  }

  /**
   * Shows what an accepted PUT stored, before the read back, which can fail. An
   * answer without a channel object leaves `item` to the read back.
   */
  function showAcceptedSave(answer: unknown, sentDraft: DraftState) {
    const storedItem = storedChannelOfAnswer(answer)
    if (storedItem) {
      showStoredChannel(storedItem)
      return
    }
    setDraft(sentDraft)
    setSavedDraft(sentDraft)
  }

  /**
   * Conversation deletion persists a full spec independently of handleSave.
   * Keep its validation aligned with Save through draftValidationError, so a
   * conversation action cannot persist a value Save would refuse.
   *
   * After the PUT the channel is read back, as handleSave does, and the draft
   * and saved draft are rebuilt from what the server now stores. Copying
   * nextDraft instead would keep the flags createCommunicationChannelDraft
   * derived from the spec loaded with the page: a name that this PUT wrote to
   * the settings would still read as a leftover annotation.
   *
   * The request names the deleted conversation: the server keeps every other
   * one it stores, also one confirmed after this page loaded.
   *
   * It changes no access: the request carries the loaded access and an empty
   * `accessChange`, so the server keeps the access it stores, and the access
   * fields of the page stay as they are, with their unsaved edits.
   *
   * Returns false when nothing was persisted, so callers do not navigate away
   * from an unsaved page -- neither on a rejected value nor on a failed PUT.
   * When the PUT succeeded and only the read-back failed it returns true, says
   * so, and leaves a refresh pending that Save performs.
   */
  async function persistDraft(
    nextDraft: DraftState,
    conversation: CommunicationChannelConversation,
    successMessage: string
  ): Promise<boolean> {
    if (!item || !access.loaded) return false
    const body = buildConversationDeletionBody({
      stored: item,
      draft: nextDraft,
      access: access.loaded,
      conversation,
    })
    const validationError = draftValidationError(nextDraft)
    if (validationError) {
      setSaveError({ outcome: 'notSaved', text: validationError })
      return false
    }
    setSaving(true)
    setSaveError(null)
    let persisted = false
    try {
      const answer = await apiSend(
        'PUT',
        `/api/v1/admin/communication-channels/${encodeURIComponent(name)}`,
        body
      )
      persisted = true
      showAcceptedSave(answer, nextDraft)
      const channelResponse = await apiGet(
        `/api/v1/admin/communication-channels/${encodeURIComponent(name)}`
      )
      const storedItem = extractChannel(channelResponse, name)
      if (!storedItem) throw new Error(`Communication channel ${name} was not found.`)
      showStoredChannel(storedItem)
      showToast(successMessage, { tone: 'success' })
      return true
    } catch (error) {
      if (persisted) {
        // The write landed; only the read-back failed. The page already shows
        // the change; leave the refresh to Save, which re-reads the channel.
        setSaveRefreshPending(true)
        setSaveError({
          outcome: 'notRefreshed',
          text: 'Channel settings were saved, but the authoritative refresh failed. Retry Save to refresh before changing the channel again.',
        })
        return true
      }
      setSaveError({
        outcome: failedSaveOutcome(false, channelWriteFailure(error) === 'unknown'),
        text:
          channelWriteErrorText(
            error,
            channelAccess.nameOf,
            SAVE_MAY_BE_INCOMPLETE,
            emailLinkingNoticeShown
          ) ?? saveErrorText(error),
      })
      return false
    } finally {
      setSaving(false)
    }
  }

  async function handleSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!item || !draft || saving) return
    // The access step shows the list a save would send: while it loads there is
    // nothing to send yet.
    if (step === 2 && !channelAccess.ready) return
    // What the server stores when it accepts this save, and what the page shows
    // when it accepts it and cannot be read back.
    const acceptedAccess = accessAfterAcceptedSave(access)
    const plan = buildCredentialOperationPlan(
      credentialEditStates,
      validCredentialChannelTypes,
      storedCredentialKeys ?? null
    )
    const validationError = draftValidationError(draft)
    if (validationError || plan.invalidLabels.length) {
      setSaveError({
        outcome: 'notSaved',
        text:
          validationError ||
          `Credential changes are no longer valid for: ${plan.invalidLabels.join(', ')}.`,
      })
      return
    }
    if (!specDirty && plan.operations.length === 0 && !saveRefreshPending) return
    if (accessListIsMissing(access)) {
      // The operator has not seen the list of the selected agent. The access
      // step starts it; the next Save sends it.
      setSaveError(null)
      setStep(2)
      return
    }

    setSaving(true)
    setSaveError(null)
    // Everything below uses the values of this press: the form is disabled
    // until the save ends or the operator cancels.
    if (opensAgentToEveryone(access)) {
      const previousAgent = access.loaded?.hostRef
      const decision = await confirmGrantEveryone({
        agent: access.hostRef,
        previousAgent: previousAgent && previousAgent !== access.hostRef ? previousAgent : null,
      })
      // The dialog has just read who has the agent, so that works again.
      if (decision !== 'countUnavailable') channelAccess.retryFailedHolders()
      if (decision !== 'confirmed') {
        // The button is disabled until now, so the dialog could not return the
        // focus to it.
        flushSync(() => {
          if (decision === 'countUnavailable') {
            setSaveError({ outcome: 'notSaved', text: MEMBER_COUNT_UNAVAILABLE })
          }
          setSaving(false)
        })
        formRef.current?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus()
        return
      }
    }
    const channelPath = `/api/v1/admin/communication-channels/${encodeURIComponent(name)}`
    // Facts of this submit only. No message is chosen from what an earlier
    // submit or a conversation delete did: `saveRefreshPending` says that the
    // page owes a refresh, never what this submit saved.
    let specOutcome: SpecOutcome = 'notSent'
    let specError: unknown = undefined
    let credentialsSaved = false
    // The stored access this submit learned last, from an accepted PUT or from
    // a read of the channel. The access fields are reset to it when the submit
    // ends; a refused or unanswered PUT teaches nothing and resets nothing.
    let knownAccess: StoredChannelAccess | null = null
    let answer: ChannelSaveAnswer | undefined
    let accessWarning = ''
    const failedCredentials: {
      label: string
      kind: 'replace' | 'clear'
      text: string
      unknown: boolean
    }[] = []
    const successful: CredentialKey[] = []
    const replacements = plan.operations.filter(operation => operation.kind === 'replace')
    let clears: CredentialOperation[] = plan.operations.filter(
      operation => operation.kind === 'clear'
    )

    /**
     * `head` followed by one sentence per failed credential write of this
     * submit, in send order, one space apart: the label, what failed, and the
     * error text. Only `head` when no write failed.
     */
    function withCredentialFailures(head: string): string {
      const failures = failedCredentials
        .map(
          failure =>
            `${failure.label} ${failure.kind === 'replace' ? 'save failed' : 'clear failed'}: ${asSentence(failure.text)}`
        )
        .join(' ')
      if (!failures) return head
      return head ? `${head} ${failures}` : failures
    }

    /** What this submit left when at least one of its writes failed. */
    function failedOutcome(): ChannelSaveError['outcome'] {
      const unknown =
        specOutcome === 'unknown' || failedCredentials.some(failure => failure.unknown)
      // Only credentials were sent, so the title names them and not the channel.
      if (specOutcome === 'notSent' && !credentialsSaved) {
        return unknown ? 'credentialsMaybeNotSaved' : 'credentialsNotSaved'
      }
      return failedSaveOutcome(credentialsSaved || specOutcome === 'accepted', unknown)
    }

    async function readStoredChannel() {
      const storedItem = extractChannel(await apiGet(channelPath), name)
      if (!storedItem) throw new Error(`Communication channel ${name} was not found.`)
      const storedDraft = createCommunicationChannelDraft(storedItem)
      knownAccess = storedChannelAccess(storedItem)
      return {
        storedItem,
        storedDraft,
        storedTypes: credentialChannelTypesOfSettings(
          buildCommunicationChannelSettings(storedDraft)
        ),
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
        // Not dropped: the failure is named in this submit's message, with what
        // to do or else with the error's own text, and the field stays dirty so the next Save sends
        // it again.
        failedCredentials.push({
          label: operation.label,
          kind: operation.kind,
          text: channelRefusalText(error, emailLinkingNoticeShown) ?? saveErrorText(error),
          unknown: channelWriteFailure(error) === 'unknown',
        })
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
          setSaveError({
            outcome: 'notSaved',
            text: `Credential changes are no longer valid for: ${storedPlan.invalidLabels.join(', ')}.`,
          })
          return
        }
      }

      // Replacements go before the spec: the server checks a spec that enables
      // a provider against the keys the stored Secret holds, so a key the spec
      // depends on must be stored first. A failed replacement does not stop the
      // spec; the server refuses the spec when it depended on that key.
      for (const operation of replacements) await sendCredentialOperation(operation)
      if (successful.length) cleanSavedCredentials()

      if (specDirty) {
        try {
          answer = (await apiSend(
            'PUT',
            channelPath,
            buildChannelSaveBody({
              stored: item,
              draft,
              access: acceptedAccess,
              accessChange: buildAccessChange(access),
            })
          )) as ChannelSaveAnswer | undefined
          specOutcome = 'accepted'
          knownAccess = acceptedAccess
          const unprocessed = unprocessedAccessText(access, answer)
          accessWarning = unprocessed ? `${unprocessed} ` : ''
          showAcceptedSave(answer, draft)
          setSaveRefreshPending(true)
        } catch (error) {
          // Not dropped: the outcome and the error choose this submit's message.
          specOutcome = channelWriteFailure(error)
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
        // A text that names the next step replaces the "Retry Save" advice,
        // which would contradict it.
        const nextStepText = channelWriteErrorText(
          specError,
          channelAccess.nameOf,
          SAVE_MAY_BE_INCOMPLETE,
          emailLinkingNoticeShown
        )
        const errorText = nextStepText ?? saveErrorText(specError)
        const errorSentence = asSentence(errorText)
        if (specOutcome === 'refused') {
          // The server answered before it wrote the channel, so this message
          // carries no Retry sentence: a refusal such as the 400 for a missing
          // required credential needs a change to the draft or the credentials
          // first. A 409 `resource_changed` can pass on a resend; the draft
          // stays dirty and Save stays enabled.
          setSaveError({
            outcome: failedOutcome(),
            text: credentialsSaved
              ? withCredentialFailures(
                  `Credential changes were saved, but channel settings were not: ${errorSentence}`
                )
              : failedCredentials.length
                ? withCredentialFailures(`Channel settings were not saved: ${errorSentence}`)
                : errorText,
          })
        } else {
          setSaveError({
            outcome: failedOutcome(),
            text: withCredentialFailures(
              credentialsSaved
                ? `Credential changes were saved, but channel settings may not have been saved: ${errorSentence}${nextStepText ? '' : ' Retry Save to send the channel settings again.'}`
                : (nextStepText ??
                    `Channel settings may not have been saved: ${errorSentence} Retry Save to send them again.`)
            ),
          })
        }
        return
      }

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
          setSaveError({
            outcome: failedOutcome(),
            text: withCredentialFailures(
              `${accessWarning}Channel settings were saved, but credential changes are no longer valid for: ${clearPlan.invalidLabels.join(', ')}.`
            ),
          })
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
      knownAccess = storedChannelAccess(refreshedItem)
      setItem(refreshedItem)
      setDraft(refreshedDraft)
      setSavedDraft(refreshedDraft)
      setSaveRefreshPending(false)

      if (failedCredentials.length) {
        setSaveError({
          outcome: failedOutcome(),
          text: withCredentialFailures(
            specOutcome === 'accepted' ? `${accessWarning}Channel settings were saved, but` : ''
          ),
        })
        return
      }
      setCredentialEditStates({})
      if (accessWarning) {
        setSaveError({ outcome: 'accessNotProcessed', text: accessWarning.trim() })
        return
      }
      const granted = answer?.grantedEveryone
      showToast(
        granted
          ? `Communication channel ${name} updated. ${grantedEveryoneText(granted)}`
          : `Communication channel ${name} updated.`,
        { tone: 'success' }
      )
      backToChannels()
    } catch (error) {
      // A read of the stored channel or of the key list failed: before any
      // write, after the accepted spec, or in the final refresh. Not dropped:
      // the error is named in the message.
      if (specOutcome === 'accepted') {
        setSaveRefreshPending(true)
        setSaveError({
          outcome: failedCredentials.length
            ? failedOutcome()
            : accessWarning
              ? 'accessNotProcessed'
              : 'notRefreshed',
          text: withCredentialFailures(
            `${accessWarning}Channel settings were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes.`
          ),
        })
      } else if (credentialsSaved) {
        setSaveRefreshPending(true)
        setSaveError({
          outcome: failedCredentials.length ? failedOutcome() : 'notRefreshed',
          text: withCredentialFailures(
            'Credential changes were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes.'
          ),
        })
      } else if (failedCredentials.length) {
        // Every write of this submit failed, so the read that threw is the
        // final refresh: it is named as such, then what the writes did.
        // `saveRefreshPending` keeps the value an earlier write left.
        setSaveError({
          outcome: failedOutcome(),
          text: withCredentialFailures(
            `The authoritative refresh failed: ${asSentence(saveErrorText(error))}`
          ),
        })
      } else {
        // Nothing was written by this submit. `saveRefreshPending` keeps the
        // value an earlier write left, so the form stays dirty when a refresh
        // is still owed. With no change to send, this submit was only that
        // refresh.
        setSaveError({
          outcome: specDirty || plan.operations.length ? 'notSaved' : 'notRefreshed',
          text: saveErrorText(error),
        })
      }
    } finally {
      if (knownAccess) setAccess(resetChannelAccess(knownAccess, draft.email.length > 0))
      setSaving(false)
    }
  }

  async function deleteConversation(conversation: CommunicationChannelConversation) {
    if (!draft || saving) return
    if (access.listOnly && access.loaded?.mode === 'workspace') {
      // The deletion keeps the stored access, which the server refuses here.
      setSaveError({ outcome: 'notSaved', text: EMAIL_CHANNEL_NEEDS_LIST })
      setStep(2)
      return
    }
    const shouldDelete = await confirm({
      title: 'Delete Conversation',
      message: DELETE_CONVERSATION_MESSAGE[conversation.provider],
      confirmLabel: 'Delete conversation',
      tone: 'danger',
    })
    if (!shouldDelete) return
    await persistDraft(
      draftWithoutConversation(draft, conversation),
      conversation,
      'Conversation deleted.'
    )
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
            <form ref={formRef} className="cu-channel-create-panel" onSubmit={handleSave}>
              <div className="cu-create-content cu-channel-edit-form">
                <SlackEmailPermissionNotice {...slackEmailPermission} />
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
                  )}{' '}
                  {credentialsReason ? (
                    <span className="cu-field__hint">{credentialsReason}</span>
                  ) : null}
                </p>
              </div>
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
                    agentName={access.hostRef}
                    onAgentChange={hostRef =>
                      setAccess(current => changeAccessAgent(current, hostRef))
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
                    {activeTab === 'slack' ? (
                      <p className="cu-muted">{SLACK_CONVERSATIONS_TEXT}</p>
                    ) : (
                      <>
                        <div className="cu-channel-provider-panel__head">
                          <div>
                            <p className="cu-section-title">Confirmed conversations</p>
                            <p className="cu-muted">
                              {CONFIRMED_CONVERSATIONS_SUBTITLE[activeTab]}
                            </p>
                          </div>
                        </div>
                        <CommunicationChannelConversationsTable
                          conversations={conversationsForProvider(activeTab, draft)}
                          onDelete={deleteConversation}
                        />
                      </>
                    )}
                  </section>
                </div>
                {step === 2 ? (
                  <CommunicationChannelAccessSelector
                    editor={channelAccess}
                    agentHost={hosts.find(host => host.metadata?.name === access.hostRef)}
                    disabled={saving}
                    provider={activeTab}
                  />
                ) : null}

                {saveError ? (
                  <div className="cu-warning-card cu-warning-card--error" role="alert">
                    <strong>{CHANNEL_SAVE_TITLES[saveError.outcome]}</strong>
                    <span>{saveError.text}</span>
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
                    disabled={saving || !formDirty || (step === 2 && !channelAccess.ready)}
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
      {grantEveryoneDialog}
    </AuthGate>
  )
}
