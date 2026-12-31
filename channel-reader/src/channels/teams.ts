import { config } from '../config'
import type { TeamsConversationReadRequest, TeamsConversationReader } from '../teamsContextTypes'
import {
  AdapterCredentials,
  Attachment,
  ChannelAdapter,
  ChannelAttachmentDownloadResult,
  DownloadAttachmentOptions,
  FetchMessagesOptions,
  Message,
  ProviderAttachmentDescriptorV1,
  SendMessageOptions,
} from '../types'
import { readBoundedResponseBytes } from './downloadStream'
import {
  TeamsConversationRead,
  TeamsMemberVerdicts,
  TeamsTokenRefusedError,
} from './teamsConversationRead'

type AccessToken = {
  accessToken: string
  expiresAtMs: number
}

export interface TeamsFileDownloadRequest {
  downloadUrl: string
  uniqueId?: string | null
  descriptor: ProviderAttachmentDescriptorV1
}

export interface TeamsFileDownloadAuthStrategy {
  prepareDownloadRequest(
    request: TeamsFileDownloadRequest
  ): Promise<
    | { ok: true; url: URL; headers: Record<string, string> }
    | { ok: false; code: string; message: string; retryable?: boolean }
  >
}

export class DefaultTeamsFileDownloadAuthStrategy implements TeamsFileDownloadAuthStrategy {
  async prepareDownloadRequest(
    request: TeamsFileDownloadRequest
  ): Promise<
    | { ok: true; url: URL; headers: Record<string, string> }
    | { ok: false; code: string; message: string; retryable?: boolean }
  > {
    const rawUrl = request.downloadUrl?.trim()
    if (!rawUrl) {
      return {
        ok: false,
        code: 'provider_scope_unsupported',
        message: 'Teams did not provide a downloadable file URL for this attachment.',
        retryable: false,
      }
    }
    if (!isAllowedTeamsFileUploadUrl(rawUrl)) {
      return {
        ok: false,
        code: 'provider_download_host_rejected',
        message: 'Teams file download URL host is not an allowlisted SharePoint or OneDrive host.',
        retryable: false,
      }
    }
    return {
      ok: true,
      url: new URL(rawUrl),
      headers: {},
    }
  }
}

export interface TeamsAdapterOptions {
  fileDownloadAuthStrategy?: TeamsFileDownloadAuthStrategy
}

type TeamsCredentialsSnapshot = {
  appId: string | null
  appPassword: string | null
  tenantId: string | null
  token: AccessToken | null
  connection: number
  fileDownloadAuthStrategy: TeamsFileDownloadAuthStrategy
}

type TeamsActivityResponse = {
  id?: string
}

/**
 * The request that posts an activity failed. `status` is the HTTP status Teams
 * answered, or null when no answer arrived (a timeout or a network error, kept
 * as `cause`): then Teams may have posted the activity. An error raised before
 * that request, such as a missing token or service URL, is never this class.
 * `providerCode` is the code of Teams' error answer, or null. The message of an
 * error object is not kept; an error that is a plain string is the message.
 */
export class TeamsActivityError extends Error {
  readonly status: number | null
  readonly providerCode: string | null
  /** `providerCode` under the name `caughtErrorSummary` logs; absent without one. */
  readonly code?: string

  constructor(
    message: string,
    status: number | null,
    providerCode: string | null,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'TeamsActivityError'
    this.status = status
    this.providerCode = providerCode
    if (providerCode !== null) this.code = providerCode
  }
}

/** Log fields of a failed Teams post: its HTTP status and provider code. None for any other error. */
export function teamsActivityErrorLogFields(
  error: unknown
): Record<string, string | number | null> {
  return error instanceof TeamsActivityError
    ? { httpStatus: error.status, providerCode: error.providerCode }
    : {}
}

/** Bot Connector's error codes are short identifiers such as `BotNotInConversationRoster`. */
const TEAMS_PROVIDER_ERROR_CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/

/**
 * The `error.code` of Bot Connector's error answer, `{ error: { code, message } }`, or null
 * when the answer has no code of that form. The answer's message is never read.
 */
function teamsProviderErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && TEAMS_PROVIDER_ERROR_CODE_RE.test(code) ? code : null
}

export type TeamsFileConsentContext = {
  workflowRunId: string
  artifactName: string
}

export type TeamsFileUploadInfo = {
  contentUrl: string
  uploadUrl: string
  uniqueId: string
  name?: string
  fileType?: string
}

const BOT_CONNECTOR_SCOPE = 'https://api.botframework.com/.default'
const GRAPH_SCOPE = 'https://graph.microsoft.com/.default'
const MICROSOFT_REQUEST_TIMEOUT_MS = 15_000
const TEAMS_DOWNLOAD_TIMEOUT_MS = 30_000
const TEAMS_MAX_REDIRECTS = 3
const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000
const TEXT_ATTACHMENT_MIME = new Set([
  'application/json',
  'text/plain',
  'text/markdown',
  'text/csv',
])

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '')
}

export function rootTeamsConversationId(value: string): string {
  return value.replace(/[;?&]messageid=[^;?&]+.*/i, '')
}

/**
 * Exact Teams service host rule: https, hostname exactly
 * `smba.trafficmanager.net`, no credentials and no port; any path.
 */
export function isAllowedTeamsServiceUrl(value: string): boolean {
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:') return false
    if (url.hostname.toLowerCase() !== 'smba.trafficmanager.net') return false
    if (url.username || url.password || url.port) return false
    return true
  } catch {
    return false
  }
}

export function isAllowedTeamsFileUploadUrl(value: string): boolean {
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:' || url.username || url.password) return false
    const hostname = url.hostname.toLowerCase()
    return [
      'sharepoint.com',
      'sharepoint-df.com',
      'sharepointonline.com',
      'onedrive.com',
      '1drv.com',
    ].some(suffix => hostname === suffix || hostname.endsWith(`.${suffix}`))
  } catch {
    return false
  }
}

/**
 * Strictly allow Bot Framework bearer tokens ONLY on the exact HTTPS origin of
 * the JWT-verified `serviceUrl` or explicitly pinned Microsoft attachment hosts
 * (`smba.trafficmanager.net`, `*.botframework.com`, `*.asm.skype.com`).
 * NEVER allows wildcard `*.trafficmanager.net` (R14, R15, SF4).
 */
export function isAllowedTeamsInlineContentUrl(
  contentUrl: string,
  verifiedServiceUrl?: string | null
): boolean {
  try {
    const parsedContent = new URL(contentUrl.trim())
    if (parsedContent.protocol !== 'https:' || parsedContent.username || parsedContent.password) {
      return false
    }
    const hostname = parsedContent.hostname.toLowerCase()
    if (
      hostname === 'smba.trafficmanager.net' ||
      hostname === 'botframework.com' ||
      hostname.endsWith('.botframework.com') ||
      hostname === 'asm.skype.com' ||
      hostname.endsWith('.asm.skype.com')
    ) {
      return true
    }
    if (verifiedServiceUrl?.trim() && isAllowedTeamsServiceUrl(verifiedServiceUrl)) {
      const parsedService = new URL(verifiedServiceUrl.trim())
      if (parsedService.protocol === 'https:' && parsedContent.origin === parsedService.origin) {
        return true
      }
    }
    return false
  } catch {
    return false
  }
}

function safeDocumentFilename(filename: string | undefined, fallback: string): string {
  const raw = (filename || fallback).replace(/\\/g, '/').split('/').pop() || fallback
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 160)
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback
}

function decodedAttachmentText(attachment: Attachment): string | null {
  const mime = attachment.mimeType.split(';', 1)[0]?.toLowerCase() || ''
  if (!TEXT_ATTACHMENT_MIME.has(mime)) return null
  const approxBytes = Math.floor((attachment.dataBase64.length * 3) / 4)
  if (approxBytes > Math.min(config.attachmentMaxBytes, 64 * 1024)) return null
  try {
    return Buffer.from(attachment.dataBase64, 'base64').toString('utf8')
  } catch {
    return null
  }
}

function codeFenceForAttachment(attachment: Attachment, text: string): string {
  const filename = safeDocumentFilename(attachment.filename, `${attachment.id}.txt`)
  const ext = filename.includes('.') ? filename.split('.').pop()?.toLowerCase() || '' : ''
  const info = ext === 'md' ? 'markdown' : ext === 'json' ? 'json' : ''
  return `Generated file: ${filename}\n\n\`\`\`${info}\n${text.slice(0, 4000)}\n\`\`\``
}

function adaptiveCard(
  content: string,
  options?: SendMessageOptions
): Record<string, unknown> | null {
  const actions = options?.teamsActions ?? []
  const plainText = options?.teamsPlainText === true
  if (actions.length === 0 && !plainText) return null
  return {
    contentType: 'application/vnd.microsoft.card.adaptive',
    content: {
      type: 'AdaptiveCard',
      $schema: 'https://adaptivecards.io/schemas/adaptive-card.json',
      version: '1.4',
      body: [
        {
          type: 'RichTextBlock',
          inlines: [{ type: 'TextRun', text: content }],
        },
      ],
      ...(actions.length > 0
        ? {
            actions: actions.map(action => ({
              type: 'Action.Submit',
              title: action.title,
              data: {
                action: action.value,
                msteams: {
                  type: 'messageBack',
                  displayText: action.title,
                  text: action.value,
                  value: { action: action.value },
                },
              },
              ...(action.style === 'destructive' ? { style: 'destructive' } : {}),
              ...(action.style === 'positive' ? { style: 'positive' } : {}),
            })),
          }
        : {}),
    },
  }
}

function isUsableToken(token: AccessToken | null): token is AccessToken {
  return token !== null && Date.now() < token.expiresAtMs - TOKEN_REFRESH_SKEW_MS
}

export class TeamsAdapter implements ChannelAdapter {
  readonly channelType = 'teams' as const

  private appId: string | null = null
  private appPassword: string | null = null
  private tenantId: string | null = null
  /** For the Bot Connector. */
  private token: AccessToken | null = null
  private graphToken: AccessToken | null = null
  private memberVerdicts = new TeamsMemberVerdicts()
  /**
   * Changes with every `connect` and `disconnect`, equal credentials included. A
   * token or a verdict asked for on another connection is not stored.
   */
  private connection = 0
  private serviceUrlByConversationId = new Map<string, string>()
  private fileDownloadAuthStrategy: TeamsFileDownloadAuthStrategy

  constructor(options: TeamsAdapterOptions = {}) {
    this.fileDownloadAuthStrategy =
      options.fileDownloadAuthStrategy ?? new DefaultTeamsFileDownloadAuthStrategy()
  }

  setFileDownloadAuthStrategy(strategy: TeamsFileDownloadAuthStrategy): void {
    this.fileDownloadAuthStrategy = strategy
  }

  async connect(credentials?: AdapterCredentials): Promise<void> {
    this.startConnection()
    this.appId = credentials?.teamsAppId?.trim() || null
    this.appPassword = credentials?.teamsAppPassword?.trim() || null
    this.tenantId = credentials?.teamsTenantId?.trim() || null
    this.serviceUrlByConversationId = new Map(credentials?.teamsServiceUrlsByConversationId ?? [])
    if (!this.appId || !this.appPassword || !this.tenantId) {
      console.warn('[Teams] App id, tenant id, or client secret is missing, skipping')
      return
    }
    console.log('[Teams] Adapter configured')
  }

  async disconnect(): Promise<void> {
    this.startConnection()
    this.appId = null
    this.appPassword = null
    this.tenantId = null
    this.serviceUrlByConversationId.clear()
  }

  private startConnection(): void {
    this.connection += 1
    this.token = null
    this.graphToken = null
    this.memberVerdicts = new TeamsMemberVerdicts()
  }

  /**
   * True when `connect` set the app id, password and tenant id that every
   * token request needs; `disconnect` clears them. A wrong but non-empty
   * secret is not seen here: the token is requested on the first send.
   */
  canDeliver(): boolean {
    return Boolean(this.appId && this.appPassword && this.tenantId)
  }

  /** The adapter's own app id in lower case, or null without credentials. */
  ownAppId(): string | null {
    return this.canDeliver() && this.appId ? this.appId.toLowerCase() : null
  }

  /**
   * Starts one read of a conversation: its connection, its time limit and its
   * place among the reads of the same conversation are taken now. Without
   * credentials the read fails when it is used.
   */
  beginConversationRead(request: TeamsConversationReadRequest): TeamsConversationReader {
    const { connection } = this
    const appId = this.ownAppId()
    const serviceUrl = request.serviceUrl?.trim() ?? ''
    return new TeamsConversationRead(
      request,
      isAllowedTeamsServiceUrl(serviceUrl) ? trimTrailingSlash(serviceUrl) : null,
      {
        appId: appId ?? '',
        tenantId: appId === null ? null : this.tenantId,
        memberVerdicts: this.memberVerdicts,
        isCurrent: () => this.connection === connection,
        graphToken: signal => this.graphAccessToken(signal),
        botToken: signal => this.accessToken(signal),
        dropGraphToken: token => {
          if (this.graphToken?.accessToken === token) this.graphToken = null
        },
        dropBotToken: token => {
          if (this.token?.accessToken === token) this.token = null
        },
      }
    )
  }

  rememberConversation(conversationId: string, serviceUrl: string): void {
    const normalizedConversationId = conversationId.trim()
    const normalizedServiceUrl = serviceUrl.trim()
    if (!normalizedConversationId || !normalizedServiceUrl) return
    if (!isAllowedTeamsServiceUrl(normalizedServiceUrl)) {
      console.warn(`[Teams] Ignoring unsupported serviceUrl host for ${normalizedConversationId}`)
      return
    }
    this.serviceUrlByConversationId.set(normalizedConversationId, normalizedServiceUrl)
  }

  async fetchMessages(
    _channelId: string,
    _allowedSenders: Set<string>,
    _options?: FetchMessagesOptions
  ): Promise<Message[]> {
    return []
  }

  private credentialsSnapshot(): TeamsCredentialsSnapshot {
    return {
      appId: this.appId,
      appPassword: this.appPassword,
      tenantId: this.tenantId,
      token: this.token,
      connection: this.connection,
      fileDownloadAuthStrategy: this.fileDownloadAuthStrategy,
    }
  }

  private async accessToken(signal?: AbortSignal): Promise<string> {
    return this.accessTokenWithSnapshot(this.credentialsSnapshot(), signal)
  }

  private async accessTokenWithSnapshot(
    snapshot: TeamsCredentialsSnapshot,
    signal?: AbortSignal
  ): Promise<string> {
    if (isUsableToken(snapshot.token)) return snapshot.token.accessToken
    const nextToken = await this.requestAccessToken(snapshot, BOT_CONNECTOR_SCOPE, signal)
    if (this.connection === snapshot.connection) this.token = nextToken
    return nextToken.accessToken
  }

  private async graphAccessToken(signal: AbortSignal): Promise<string> {
    if (isUsableToken(this.graphToken)) return this.graphToken.accessToken
    const snapshot = this.credentialsSnapshot()
    const nextToken = await this.requestAccessToken(snapshot, GRAPH_SCOPE, signal)
    if (this.connection === snapshot.connection) this.graphToken = nextToken
    return nextToken.accessToken
  }

  /** Asks the login service for a token. Without a `signal` it waits 15 s. */
  private async requestAccessToken(
    snapshot: TeamsCredentialsSnapshot,
    scope: string,
    signal: AbortSignal = AbortSignal.timeout(MICROSOFT_REQUEST_TIMEOUT_MS)
  ): Promise<AccessToken> {
    if (!snapshot.appId || !snapshot.appPassword || !snapshot.tenantId) {
      throw new Error('teams_credentials_missing')
    }
    const body = new URLSearchParams()
    body.set('client_id', snapshot.appId)
    body.set('client_secret', snapshot.appPassword)
    body.set('grant_type', 'client_credentials')
    body.set('scope', scope)
    const response = await fetch(
      `https://login.microsoftonline.com/${encodeURIComponent(snapshot.tenantId)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        redirect: 'manual',
        signal,
      }
    )
    const payload = (await response.json().catch(() => ({}))) as {
      access_token?: string
      expires_in?: number
      error?: string
      error_description?: string
    }
    if (!response.ok || !payload.access_token) {
      const aadErrorCode = payload.error_description?.match(/\bAADSTS\d+\b/)?.[0]
      throw new TeamsTokenRefusedError(
        ['teams_token_failed', payload.error, aadErrorCode || String(response.status)]
          .filter(Boolean)
          .join(':'),
        response.status
      )
    }
    return {
      accessToken: payload.access_token,
      expiresAtMs: Date.now() + Math.max(60, Number(payload.expires_in || 3600)) * 1000,
    }
  }

  async verifyCredentials(): Promise<void> {
    await this.accessToken()
  }

  private serviceUrlForConversation(channelId: string): string {
    const serviceUrl =
      this.serviceUrlByConversationId.get(channelId) ||
      this.serviceUrlByConversationId.get(rootTeamsConversationId(channelId))
    if (!serviceUrl) {
      throw new Error(`teams_service_url_missing:${channelId}`)
    }
    if (!isAllowedTeamsServiceUrl(serviceUrl)) {
      throw new Error(`teams_service_url_unsupported:${channelId}`)
    }
    return trimTrailingSlash(serviceUrl)
  }

  private async postActivity(
    channelId: string,
    activity: Record<string, unknown>,
    replyToActivityId?: string
  ): Promise<string | undefined> {
    return this.postToActivities(
      channelId,
      activity,
      replyToActivityId ? `/${encodeURIComponent(replyToActivityId)}` : ''
    )
  }

  /** `suffix` is what follows `/activities` in the URL: a reply's activity id, or a query. */
  private async postToActivities(
    channelId: string,
    activity: Record<string, unknown>,
    suffix: string
  ): Promise<string | undefined> {
    const token = await this.accessToken()
    const serviceUrl = this.serviceUrlForConversation(channelId)
    const url = `${serviceUrl}/v3/conversations/${encodeURIComponent(channelId)}/activities${suffix}`
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(activity),
        signal: AbortSignal.timeout(MICROSOFT_REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new TeamsActivityError(message, null, null, { cause: error })
    }
    const payload = (await response.json().catch(() => ({}))) as TeamsActivityResponse & {
      error?: unknown
    }
    if (!response.ok) {
      const { error } = payload
      throw new TeamsActivityError(
        typeof error === 'string' && error ? error : `teams_activity_failed_${response.status}`,
        response.status,
        teamsProviderErrorCode(error)
      )
    }
    return payload.id
  }

  /**
   * Post a text only `userId` sees, in a channel, a channel thread (`channelId`
   * with `;messageid=`) or a group chat. Rejects when it was not posted.
   * `channelId` names the thread, so `_threadTs` is not read.
   */
  async sendEphemeral(
    channelId: string,
    userId: string,
    content: string,
    _threadTs: string | null
  ): Promise<void> {
    await this.postToActivities(
      channelId,
      { type: 'message', text: content, recipient: { id: userId } },
      '?isTargetedActivity=true'
    )
  }

  async sendMessage(
    channelId: string,
    content: string,
    replyToMessageId?: string,
    attachments?: Attachment[],
    options?: SendMessageOptions
  ): Promise<string | undefined> {
    const card = adaptiveCard(content, options)
    const documents = (attachments ?? []).slice(0, config.attachmentMaxCount)
    const postedIds: Array<string | undefined> = []
    // Without a text or a card the attachments are the message: no blank one goes before them.
    if (content || card || documents.length === 0) {
      const activity: Record<string, unknown> = card
        ? {
            type: 'message',
            summary: content,
            attachments: [card],
          }
        : {
            type: 'message',
            text: content || ' ',
          }
      if (replyToMessageId) {
        activity.replyToId = replyToMessageId
      }
      postedIds.push(await this.postActivity(channelId, activity, replyToMessageId))
    }

    let unsupported = 0
    for (const attachment of documents) {
      const text = decodedAttachmentText(attachment)
      if (!text) {
        unsupported += 1
        continue
      }
      postedIds.push(
        await this.postActivity(
          channelId,
          {
            type: 'message',
            text: codeFenceForAttachment(attachment, text),
            ...(replyToMessageId ? { replyToId: replyToMessageId } : {}),
          },
          replyToMessageId
        )
      )
    }
    if (unsupported > 0) {
      postedIds.push(
        await this.postActivity(
          channelId,
          {
            type: 'message',
            text: `${unsupported} generated file(s) could not be delivered to Teams.`,
            ...(replyToMessageId ? { replyToId: replyToMessageId } : {}),
          },
          replyToMessageId
        )
      )
    }
    return postedIds[0]
  }

  async sendFileConsent(
    channelId: string,
    attachment: Attachment,
    context: TeamsFileConsentContext,
    replyToMessageId?: string
  ): Promise<string | undefined> {
    const filename = safeDocumentFilename(attachment.filename, `${attachment.id}.bin`)
    const sizeInBytes = Buffer.byteLength(attachment.dataBase64, 'base64')
    return this.postActivity(
      channelId,
      {
        type: 'message',
        ...(replyToMessageId ? { replyToId: replyToMessageId } : {}),
        attachments: [
          {
            contentType: 'application/vnd.microsoft.teams.card.file.consent',
            name: filename,
            content: {
              description: 'Workflow result',
              sizeInBytes,
              acceptContext: context,
              declineContext: context,
            },
          },
        ],
      },
      replyToMessageId
    )
  }

  async uploadConsentedFile(
    channelId: string,
    attachment: Attachment,
    uploadInfo: TeamsFileUploadInfo,
    replyToMessageId?: string
  ): Promise<string | undefined> {
    if (
      !isAllowedTeamsFileUploadUrl(uploadInfo.uploadUrl) ||
      !isAllowedTeamsFileUploadUrl(uploadInfo.contentUrl)
    ) {
      throw new Error('teams_file_upload_url_unsupported')
    }
    const body = Buffer.from(attachment.dataBase64, 'base64')
    const uploadResponse = await fetch(uploadInfo.uploadUrl, {
      method: 'PUT',
      headers: {
        'content-length': String(body.byteLength),
        'content-range': `bytes 0-${Math.max(0, body.byteLength - 1)}/${body.byteLength}`,
      },
      body,
      signal: AbortSignal.timeout(MICROSOFT_REQUEST_TIMEOUT_MS),
    })
    if (!uploadResponse.ok) {
      throw new Error(`teams_file_upload_failed_${uploadResponse.status}`)
    }

    const filename = safeDocumentFilename(
      uploadInfo.name || attachment.filename,
      `${attachment.id}.bin`
    )
    const fileType =
      uploadInfo.fileType?.trim() || filename.split('.').pop()?.toLowerCase() || 'bin'
    return this.postActivity(
      channelId,
      {
        type: 'message',
        ...(replyToMessageId ? { replyToId: replyToMessageId } : {}),
        attachments: [
          {
            contentType: 'application/vnd.microsoft.teams.card.file.info',
            contentUrl: uploadInfo.contentUrl,
            name: filename,
            content: {
              uniqueId: uploadInfo.uniqueId,
              fileType,
            },
          },
        ],
      },
      replyToMessageId
    )
  }

  async editMessage(
    channelId: string,
    messageId: string,
    content: string,
    options?: SendMessageOptions
  ): Promise<void> {
    const token = await this.accessToken()
    const serviceUrl = this.serviceUrlForConversation(channelId)
    const url = `${serviceUrl}/v3/conversations/${encodeURIComponent(
      channelId
    )}/activities/${encodeURIComponent(messageId)}`
    const card = adaptiveCard(content, options)
    const response = await fetch(url, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(
        card
          ? {
              type: 'message',
              summary: content || ' ',
              attachments: [card],
            }
          : { type: 'message', text: content || ' ', attachments: [] }
      ),
      signal: AbortSignal.timeout(MICROSOFT_REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) {
      throw new Error(`teams_activity_edit_failed_${response.status}`)
    }
  }

  /**
   * Download raw bytes for a Teams attachment descriptor using snapshotted
   * credentials safe across CRD restarts (R13, R14, R15, R16, R20, R70).
   */
  async downloadAttachment(
    descriptor: ProviderAttachmentDescriptorV1,
    options?: DownloadAttachmentOptions
  ): Promise<ChannelAttachmentDownloadResult> {
    if (descriptor.downloadRef.provider !== 'teams') {
      return {
        ok: false,
        code: 'provider_download_rejected',
        message: 'Mismatched attachment descriptor provider for Teams adapter.',
        retryable: false,
      }
    }

    // Snapshot credentials & strategy synchronously before any await (R20).
    const snapshot = this.credentialsSnapshot()
    const maxBytes = options?.maxBytes ?? config.channelAttachmentMaxBytes ?? 11_534_336

    if (
      typeof descriptor.reportedSizeBytes === 'number' &&
      descriptor.reportedSizeBytes > maxBytes
    ) {
      return {
        ok: false,
        code: 'file_too_large',
        message: `Teams file exceeds the ${maxBytes} byte limit.`,
        retryable: false,
      }
    }

    const ref = descriptor.downloadRef
    if (ref.mode === 'file_download_info') {
      const prepared = await snapshot.fileDownloadAuthStrategy.prepareDownloadRequest({
        downloadUrl: ref.downloadUrl,
        uniqueId: ref.uniqueId,
        descriptor,
      })
      if (!prepared.ok) {
        return prepared
      }

      let currentUrl = prepared.url
      let currentHeaders: Record<string, string> = { ...prepared.headers }

      try {
        let response: Response | null = null
        for (let hop = 0; hop <= TEAMS_MAX_REDIRECTS; hop += 1) {
          response = await fetch(currentUrl.toString(), {
            method: 'GET',
            headers: currentHeaders,
            redirect: 'manual',
            signal: AbortSignal.timeout(TEAMS_DOWNLOAD_TIMEOUT_MS),
          })
          if (response.status >= 300 && response.status < 400) {
            const location = response.headers?.get?.('location')
            if (!location) {
              return {
                ok: false,
                code: 'provider_download_failed',
                message: 'Teams file download redirected without a Location header.',
                retryable: false,
              }
            }
            let nextUrl: URL
            try {
              nextUrl = new URL(location, currentUrl)
            } catch {
              return {
                ok: false,
                code: 'provider_download_host_rejected',
                message: 'Teams file download redirected to an invalid URL.',
                retryable: false,
              }
            }
            if (!isAllowedTeamsFileUploadUrl(nextUrl.toString())) {
              return {
                ok: false,
                code: 'provider_download_host_rejected',
                message: 'Teams file download redirected to a disallowed host.',
                retryable: false,
              }
            }
            if (nextUrl.origin !== currentUrl.origin) {
              // Strip Authorization on any cross-origin redirect.
              const stripped: Record<string, string> = {}
              for (const [k, v] of Object.entries(currentHeaders)) {
                if (k.toLowerCase() !== 'authorization') stripped[k] = v
              }
              currentHeaders = stripped
            }
            currentUrl = nextUrl
            continue
          }
          break
        }

        if (!response || (response.status >= 300 && response.status < 400)) {
          return {
            ok: false,
            code: 'provider_download_failed',
            message: 'Teams file download exceeded maximum redirect hops.',
            retryable: false,
          }
        }
        if (response.status === 401 || response.status === 403) {
          return {
            ok: false,
            code: 'provider_download_auth_required',
            message: `Teams file download requires storage authorization (HTTP ${response.status}).`,
            retryable: false,
          }
        }
        if (response.status === 410) {
          return {
            ok: false,
            code: 'provider_download_expired',
            message: 'The temporary Teams file download link has expired. Please resend the file.',
            retryable: false,
          }
        }
        if (!response.ok) {
          return {
            ok: false,
            code: 'provider_download_failed',
            message: `Teams file download failed (HTTP ${response.status}).`,
            retryable: response.status >= 500,
          }
        }

        const bounded = await readBoundedResponseBytes(response, maxBytes)
        if (!bounded.ok) return bounded

        return {
          ok: true,
          bytes: bounded.bytes,
          filename: descriptor.filename,
          declaredMediaType: descriptor.declaredMediaType,
        }
      } catch {
        return {
          ok: false,
          code: 'provider_download_failed',
          message: 'Network error while downloading Teams file.',
          retryable: true,
        }
      }
    }

    // Inline content (`image/*`): Bot Framework bearer token ONLY to exact
    // JWT-verified `serviceUrl` origin or pinned Microsoft hosts, with ZERO
    // token forwarding on cross-origin redirects (R14, R15, SF4).
    const rawContentUrl = ref.contentUrl?.trim()
    if (!rawContentUrl) {
      return {
        ok: false,
        code: 'provider_scope_unsupported',
        message: 'Teams inline attachment has no downloadable content URL.',
        retryable: false,
      }
    }
    if (!isAllowedTeamsInlineContentUrl(rawContentUrl, ref.serviceUrl)) {
      return {
        ok: false,
        code: 'provider_download_host_rejected',
        message: 'Teams inline attachment URL is not on an allowlisted Microsoft host.',
        retryable: false,
      }
    }

    let botToken: string
    try {
      botToken = await this.accessTokenWithSnapshot(snapshot)
    } catch {
      return {
        ok: false,
        code: 'provider_download_auth_required',
        message: 'Teams bot credentials are unavailable to download inline attachment.',
        retryable: true,
      }
    }

    let currentUrl = new URL(rawContentUrl)
    let sendAuth = true

    try {
      let response: Response | null = null
      for (let hop = 0; hop <= TEAMS_MAX_REDIRECTS; hop += 1) {
        response = await fetch(currentUrl.toString(), {
          method: 'GET',
          headers: sendAuth ? { authorization: `Bearer ${botToken}` } : {},
          redirect: 'manual',
          signal: AbortSignal.timeout(TEAMS_DOWNLOAD_TIMEOUT_MS),
        })
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers?.get?.('location')
          if (!location) {
            return {
              ok: false,
              code: 'provider_download_failed',
              message: 'Teams inline attachment redirected without a Location header.',
              retryable: false,
            }
          }
          let nextUrl: URL
          try {
            nextUrl = new URL(location, currentUrl)
          } catch {
            return {
              ok: false,
              code: 'provider_download_host_rejected',
              message: 'Teams inline attachment redirected to an invalid URL.',
              retryable: false,
            }
          }
          if (nextUrl.origin !== currentUrl.origin) {
            // Never forward Bot Framework bearer token across origins.
            sendAuth = false
            if (!isAllowedTeamsInlineContentUrl(nextUrl.toString(), ref.serviceUrl)) {
              return {
                ok: false,
                code: 'provider_download_host_rejected',
                message: 'Teams inline attachment redirected to a disallowed host.',
                retryable: false,
              }
            }
          }
          currentUrl = nextUrl
          continue
        }
        break
      }

      if (!response || (response.status >= 300 && response.status < 400)) {
        return {
          ok: false,
          code: 'provider_download_failed',
          message: 'Teams inline attachment exceeded maximum redirect hops.',
          retryable: false,
        }
      }
      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          code: 'provider_download_auth_required',
          message: `Teams denied inline attachment download (HTTP ${response.status}).`,
          retryable: false,
        }
      }
      if (response.status === 410) {
        return {
          ok: false,
          code: 'provider_download_expired',
          message: 'The Teams inline attachment link has expired. Please resend the file.',
          retryable: false,
        }
      }
      if (!response.ok) {
        return {
          ok: false,
          code: 'provider_download_failed',
          message: `Teams inline attachment download failed (HTTP ${response.status}).`,
          retryable: response.status >= 500,
        }
      }

      const bounded = await readBoundedResponseBytes(response, maxBytes)
      if (!bounded.ok) return bounded

      return {
        ok: true,
        bytes: bounded.bytes,
        filename: descriptor.filename,
        declaredMediaType: descriptor.declaredMediaType,
      }
    } catch {
      return {
        ok: false,
        code: 'provider_download_failed',
        message: 'Network error while downloading Teams inline attachment.',
        retryable: true,
      }
    }
  }
}
