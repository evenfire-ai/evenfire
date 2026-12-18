/**
 * #666 R4-M2 — the source-message metadata a pending approval persists so a
 * cold restart rebuilds the file-reference pins and attachment lines.
 */
import { describe, expect, it } from 'vitest'
import type { AuthorityBindingV2 } from '@clerum/action-context-contracts'
import type { Attachment } from '../../core/types'
import type { IncomingMessage } from '../../server'
import { sourceMessageForResume } from '../sourceMessageForResume'

const FILE_BYTES = Buffer.from('SENTINEL-666-file-bytes')
const IMAGE_BYTES = Buffer.from('SENTINEL-666-image-bytes')
const TEAMS_IDENTITY = {
  medium: 'teams',
  providerUserId: 'teams-user-1',
  providerWorkspaceId: 'tenant-1',
  providerChannelId: 'a:personal-chat-1',
  providerChannelType: 'personal',
  providerEventId: 'SENTINEL-666-event',
  providerTarget: {
    hostRef: 'host-1',
    communicationChannelNamespace: 'ns-1',
    communicationChannelName: 'teams-main',
    providerBotId: 'bot-1',
    providerBotUsername: 'evenfire_bot',
    communicationChannelAlias: '0123456789abcdef',
    'SENTINEL-666-extra': 'a target key /resolve does not read',
  },
}
// The providerTarget keys the persisted identity keeps (allowlistProviderIdentity).
const RESOLVE_TARGET_KEYS = [
  'communicationChannelName',
  'communicationChannelNamespace',
  'hostRef',
  'providerBotId',
  'providerBotUsername',
]

function fileAttachment(): Attachment {
  return {
    id: 'file-1',
    kind: 'file',
    mimeType: 'text/plain',
    encoding: 'base64',
    dataBase64: FILE_BYTES.toString('base64'),
    filename: 'notes.txt',
    sizeBytes: FILE_BYTES.length,
  }
}

function imageAttachment(): Attachment {
  return {
    id: 'image-1',
    kind: 'image',
    mimeType: 'image/png',
    encoding: 'base64',
    dataBase64: IMAGE_BYTES.toString('base64'),
    filename: 'logo.png',
  }
}

function sourceMessage(attachments: Attachment[]): IncomingMessage {
  return {
    content: 'Read the attached notes',
    channelType: 'rpc',
    channelId: 'chatllm',
    sender: 'user-1',
    timestamp: '2026-09-28T10:00:00Z',
    messageId: 'message-1',
    hostRef: 'chatllm',
    attachments,
    fileReferenceResolutions: [
      {
        availability: 'available',
        reference: {
          schemaVersion: 1,
          id: 'gfs:main:123@v3',
          source: {
            kind: 'gfs',
            drive: 'main',
            resourceId: '123',
            gfsUri: 'gfs://main/123',
            version: 3,
          },
          name: 'notes.txt',
          declaredMediaType: null,
          detectedMediaType: 'text/plain',
          class: 'text',
          detection: 'text_utf8',
          mismatch: false,
          byteLength: 4,
          textReadable: true,
          reader: 'text',
          modelImageInput: 'unsupported',
        },
      },
    ],
  }
}

describe('sourceMessageForResume (#666 R4-M2)', () => {
  it('keeps file metadata and reference resolutions, never inline bytes', () => {
    const resumed = sourceMessageForResume(sourceMessage([fileAttachment(), imageAttachment()]))
    expect(resumed?.attachments).toHaveLength(1)
    expect(resumed?.attachments?.[0]).toMatchObject({
      id: 'file-1',
      kind: 'file',
      filename: 'notes.txt',
    })
    expect(resumed?.attachments?.[0]).not.toHaveProperty('dataBase64')
    expect(resumed?.attachments?.[0]?.id).not.toBe('image-1')
    expect(resumed?.fileReferenceResolutions?.[0]?.reference.id).toBe('gfs:main:123@v3')
    expect(JSON.stringify(resumed)).not.toContain(FILE_BYTES.toString('base64'))
    expect(JSON.stringify(resumed)).not.toContain(IMAGE_BYTES.toString('base64'))
    expect(resumed?.messageId).toBe('message-1')
  })

  it('keeps the identity a restart re-resolves with and drops the raw payload', () => {
    const message = {
      ...sourceMessage([]),
      // The identity is kept only for the external channel it names.
      channelType: 'teams',
      threadId: 'thread-1',
      imageModel: { provider: 'openai', model: 'gpt-image' },
      metadata: { teamId: 'team-1', slackBotToken: 'SENTINEL-666-raw-metadata' },
      providerIdentity: TEAMS_IDENTITY,
      traceContext: { traceparent: 'SENTINEL-666-trace' },
      model: { provider: 'SENTINEL-666-model', model: 'm' },
      modelSelectionRevision: 7,
      fileReferences: [{ id: 'SENTINEL-666-reference' }],
    } as unknown as IncomingMessage
    const resumed = sourceMessageForResume(message)
    // Liveness witness: what a restart reads is still there.
    expect(resumed).toMatchObject({
      content: 'Read the attached notes',
      sender: 'user-1',
      channelType: 'teams',
      channelId: 'chatllm',
      threadId: 'thread-1',
      hostRef: 'chatllm',
      messageId: 'message-1',
      imageModel: { provider: 'openai', model: 'gpt-image' },
      metadata: { teamId: 'team-1' },
    })
    expect(resumed?.fileReferenceResolutions).toHaveLength(1)
    const { providerEventId: _dropped, ...kept } = TEAMS_IDENTITY
    const {
      'SENTINEL-666-extra': _extra,
      communicationChannelAlias: _alias,
      ...resolveTarget
    } = TEAMS_IDENTITY.providerTarget
    expect(resumed?.providerIdentity).toEqual({ ...kept, providerTarget: resolveTarget })
    expect(resumed?.providerIdentity).not.toHaveProperty('providerEventId')
    expect(Object.keys(resumed?.providerIdentity?.providerTarget ?? {}).sort()).toEqual(
      RESOLVE_TARGET_KEYS
    )
    expect(Object.keys(resumed ?? {}).sort()).toEqual([
      'channelId',
      'channelType',
      'content',
      'fileReferenceResolutions',
      'hostRef',
      'imageModel',
      'messageId',
      'metadata',
      'providerIdentity',
      'sender',
      'threadId',
      'timestamp',
    ])
    expect(JSON.stringify(resumed)).not.toContain('SENTINEL-666')
  })

  it('omits the providerTarget keys the channel did not send', () => {
    const resumed = sourceMessageForResume({
      ...sourceMessage([]),
      channelType: 'slack',
      providerIdentity: {
        medium: 'slack',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'D123',
        providerChannelType: 'im',
        providerTarget: {
          hostRef: 'host-1',
          communicationChannelNamespace: 'ns-1',
          communicationChannelName: 'slack-main',
        },
      },
    })
    expect(Object.keys(resumed?.providerIdentity?.providerTarget ?? {}).sort()).toEqual([
      'communicationChannelName',
      'communicationChannelNamespace',
      'hostRef',
    ])
  })

  it('omits providerIdentity when the message has none', () => {
    const resumed = sourceMessageForResume(sourceMessage([]))
    expect(resumed).not.toHaveProperty('providerIdentity')
  })

  it('drops metadata that carries no team scope', () => {
    const resumed = sourceMessageForResume({
      ...sourceMessage([]),
      metadata: { slackBotToken: 'SENTINEL-666-raw-metadata' },
    })
    expect(resumed?.content).toBe('Read the attached notes')
    expect(resumed).not.toHaveProperty('metadata')
  })

  it('preserves only the non-bearer v2 authority binding needed after resume', () => {
    const authorityV2: AuthorityBindingV2 = {
      version: 2,
      userId: '11111111-1111-4111-8111-111111111111',
      sid: '22222222-2222-4222-8222-222222222222',
      sessionVersion: 3,
      delegationJti: '33333333-3333-4333-8333-333333333333',
      operationId: 'chat.message.invoke',
      resource: {
        environmentId: 'cluster.local/evenfire',
        type: 'host',
        canonicalId: 'host:mcp-host/chatllm',
        logicalId: 'mcp-host/chatllm',
        displayName: 'chatllm',
      },
      target: {
        hostRef: 'mcp-host/chatllm',
        channelType: 'rpc',
        channelId: 'chatllm',
        messageId: 'message-1',
      },
      targetHash: `th2_${'a'.repeat(43)}`,
      accessPathId: `ap1_${'b'.repeat(43)}`,
      authorizationRevision: `ar1_${'c'.repeat(43)}`,
      pathKind: 'direct',
      effectiveTeamId: null,
      behaviorBindingHash: `bh2_${'d'.repeat(43)}`,
    }
    const resumed = sourceMessageForResume({
      ...sourceMessage([]),
      authorityV2,
      providerIdentity: {
        medium: 'slack',
        providerUserId: 'SENTINEL-raw-identity',
        providerChannelId: 'SENTINEL-raw-channel',
      },
      metadata: { rawPayload: 'SENTINEL-raw-payload' },
    })

    expect(resumed?.authorityV2).toEqual(authorityV2)
    expect(resumed).not.toHaveProperty('providerIdentity')
    expect(resumed).not.toHaveProperty('rawPayload')
    expect(JSON.stringify(resumed)).not.toContain('SENTINEL')
  })

  it.each([
    ['a Slack reply thread', '1700000000.000200'],
    ['a Slack top-level reply (null)', null],
  ])('S118: persists %s and reads it back from the stored row', (_label, replyThreadId) => {
    const message: IncomingMessage = {
      content: 'run the report',
      channelType: 'slack',
      channelId: 'C123',
      sender: 'U123',
      timestamp: '2026-11-30T10:00:00.000Z',
      messageId: '1700000000.000200',
      hostRef: 'test-host',
      threadId: '1700000000.000100',
      replyThreadId,
    }
    // The pending-approval row stores the JSON text and the cold resume parses it.
    const row = JSON.stringify(sourceMessageForResume(message))
    const readBack = JSON.parse(row) as Record<string, unknown>

    expect(readBack).toHaveProperty('replyThreadId', replyThreadId)
    expect(readBack.threadId).toBe('1700000000.000100')
  })

  it('S118 (D16): persists a Teams chat reply target and reads it back from the stored row', () => {
    const message: IncomingMessage = {
      content: 'run the report',
      channelType: 'teams',
      channelId: 'personal-conversation-1',
      sender: 'teams-user-1',
      timestamp: '2026-11-30T10:00:00.000Z',
      messageId: 'activity-1',
      hostRef: 'test-host',
      replyThreadId: 'chat-reply-1',
    }
    // The pending-approval row stores the JSON text and the cold resume parses it.
    const row = JSON.stringify(sourceMessageForResume(message))
    const readBack = JSON.parse(row) as Record<string, unknown>

    expect(readBack).toHaveProperty('replyThreadId', 'chat-reply-1')
    expect(readBack).not.toHaveProperty('threadId')
    expect(readBack.channelId).toBe('personal-conversation-1')
  })

  it('returns undefined without a source message', () => {
    expect(sourceMessageForResume(undefined)).toBeUndefined()
  })
})
