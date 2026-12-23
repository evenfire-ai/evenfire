import { describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'
import { buildAttachmentFileReference, classifyBytes } from '@clerum/gfs-interaction-policy'
import { VISUAL_LIMITS, parseCodexCompletionRequest } from '@clerum/llm-provider-attempt-contract'
import { createIncomingAdmission } from '../agent/incomingAdmission'
import { AgentStateMachine } from '../agent/stateMachine'
import { CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS } from '../agent/taskExecutor'
import { config } from '../config'
import { maybeWrapFailover } from '../core/adapters/failoverLlmPort'
import { LlmPortAdapter } from '../core/adapters/llmPortAdapter'
import { makeSqliteStore } from '../core/conversation/persistence/__tests__/testHelpers'
import { LlmError, LlmErrorCode } from '../core/errors'
import {
  type ChatMessage,
  FinishReason,
  type MessageContentPart,
  type PendingApproval,
} from '../core/types'
import {
  ChannelAttachmentStore,
  normalizeChannelFilename,
  validateStrictChannelImageContainer,
} from '../internalTools/channelAttachmentStore'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import {
  JPEG_2X2_BASE64,
  PNG_2X2_BASE64,
  realPngOfDecodedBytesBase64,
} from '../llm/__tests__/codexImageFixtures'
import { CodexSubscriptionProvider } from '../llm/codexSubscription'
import { FailoverEngine } from '../llm/failover/engine'
import type { LlmPolicy } from '../llm/failover/types'
import { GrokSubscriptionProvider } from '../llm/grokSubscription'
import type { ImageInputResolver } from '../llm/imageInput'
import { canonicalRefusalCode } from '../llm/imageSource'
import { IncomingMessageHandler, type PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import { ResultStore } from '../resultStore'
import {
  ChannelAttachmentIngestTracker,
  createChannelAttachmentIngestHandler,
} from '../server/channelAttachmentIngest'
import type { ChannelAttachmentIngestMetadataV1, IncomingMessage } from '../server/types'
import { SessionProcessor, resolveCanonicalSessionKey } from '../session'
import { resolveVisualDeliveryLimits } from '../visualInput/deliveryLimits'
import { projectGfsApproval } from '../visualInput/suspension'
import { putTestBuffer } from './channelAttachmentTestHelpers'

// Shared contract fixture: a PNG whose IHDR declares the given dimensions
// (strict channel framing reads them from these bytes, as on ingest).
const { declaredHeaderPng } = createRequire(__filename)(
  '../../../packages/llm-provider-attempt-contract/testImageFixtures.cjs'
) as { declaredHeaderPng: (width: number, height: number) => Buffer }

const VISION_SUPPORTED: ImageInputResolver = () => ({
  capability: {
    state: 'supported',
    evidence: {
      source: 'curated',
      reference: 'https://unit.invalid/vision',
      checkedAt: '2026-10-02T00:00:00Z',
    },
  },
})

const VISION_UNSUPPORTED: ImageInputResolver = () => ({
  capability: {
    state: 'unsupported',
    evidence: {
      source: 'curated',
      reference: 'https://unit.invalid/text-only',
      checkedAt: '2026-10-02T00:00:00Z',
    },
  },
})

function channelImageMessage(
  parts: Array<Extract<MessageContentPart, { type: 'image' }>>,
  text = 'Analyze this'
): ChatMessage {
  return {
    role: 'user',
    content: text,
    imageOrigin: 'channel_retained',
    contentParts: [{ type: 'text', text }, ...parts],
  }
}

function makeProviderMock(
  type: 'codex-subscription' | 'grok-subscription' | 'openai' | 'claude' | 'zai',
  limits: ReturnType<typeof resolveVisualDeliveryLimits> | null
) {
  const completeSingleTurnWithTools = vi.fn(async (_messages: ChatMessage[]) => ({
    content: 'analysis complete',
    tool_calls: null,
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    finish_reason: FinishReason.Stop,
  }))
  const provider = {
    getProviderType: () => type,
    getVisualDeliveryLimits: () => limits,
    completeSingleTurnWithTools,
    completeSingleTurn: vi.fn(),
    classifyError: vi.fn(() => ({
      code: LlmErrorCode.ApiCallFailed,
      retryable: false,
      message: 'err',
    })),
  }
  return { provider, completeSingleTurnWithTools }
}

const HARNESS_LINKED_USER = 'linked-user-a'
const HARNESS_SENDER = 'u-vision'
const HARNESS_CHANNEL_ID = '19:room@thread.tacv2'

/**
 * Channel vision harness on the real producer path (the T-BR20 shape): a temp
 * sqlite `ConversationStore` + `ChannelAttachmentStore`, images stored and
 * recorded by the real ingest handler (`createChannelAttachmentIngestHandler`,
 * with the `insertAttachment` dependency `main.ts` gives it), turns sent through
 * `IncomingMessageHandler` -> `TaskExecutor`, provider request captured at the
 * LLM boundary.
 */
async function createChannelVisionHarness(provider: {
  type: 'codex-subscription' | 'openai'
  limits: ReturnType<typeof resolveVisualDeliveryLimits>
  model: string
}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-vision-'))
  const origEnableApproval = config.enableApproval
  config.enableApproval = false
  const storeHandle = makeSqliteStore({ dbPath: path.join(tmpDir, 'state.db') })
  const attachmentStore = new ChannelAttachmentStore({
    hostWorkspaceRoot: tmpDir,
    sessionStoreMode: 'sqlite',
    statfsFn: async () => ({
      bsize: 4096n,
      blocks: (100n * 1024n * 1024n * 1024n) / 4096n,
      bavail: (50n * 1024n * 1024n * 1024n) / 4096n,
    }),
  })
  await attachmentStore.initialize({
    listChannelAttachmentInventory: () => storeHandle.store.listChannelAttachmentInventory!(),
  })
  const queue = new MessageQueue()
  const lifecycle = new TaskLifecycle()
  queue.setLifecycle(lifecycle)
  const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
  const agent = new AgentStateMachine(queue, lifecycle, {
    autoStart: false,
    channelCallerContextResolver: async msg => ({
      targetUserId: HARNESS_LINKED_USER,
      conversationId: msg.channelId,
    }),
  })
  agent.setConversationStore(storeHandle.store)
  agent.setChannelAttachmentStore(attachmentStore)
  agent.setPendingTaskResults(pendingTaskResults)
  const capturedMessages: ChatMessage[][] = []
  agent.setLLMProvider(
    {
      completeSingleTurn: vi.fn(),
      completeSingleTurnWithTools: vi.fn(async (msgs: ChatMessage[]) => {
        capturedMessages.push(msgs)
        return {
          content: 'vision ok',
          tool_calls: null,
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          finish_reason: FinishReason.Stop,
        }
      }),
      getProviderType: () => provider.type,
      getVisualDeliveryLimits: () => provider.limits,
    } as never,
    provider.model
  )
  agent.setImageInputResolver(VISION_SUPPORTED)
  agent.setMcpManager({
    configuredConnectors: () => [],
    getAllTools: () => [],
    callTool: vi.fn(),
  } as never)
  const sessionProcessor = new SessionProcessor({
    maxConcurrent: 4,
    lifecycle,
    executor: task => agent.executeTask(task),
  })
  agent.setSessionProcessor(sessionProcessor)
  const sessionKey = resolveCanonicalSessionKey({
    sender: HARNESS_SENDER,
    channelType: 'teams',
    channelId: HARNESS_CHANNEL_ID,
  })

  /**
   * Store one image through the real ingest handler (the producer the route
   * calls); returns its attachment id. The handler computes the stored name,
   * the file reference, the dimensions and `visual_valid` from the bytes.
   */
  const ingestTracker = new ChannelAttachmentIngestTracker()
  const seedImage = async (input: {
    bytes: Buffer
    filename: string
    mediaType: 'image/png' | 'image/jpeg'
    createdAt: number
    providerAttachmentId?: string
  }): Promise<string> => {
    const seedId = randomUUID().slice(0, 8)
    // One handler per seed: its clock (milliseconds) drives `created_at`, and
    // `ttlHours: 1` keeps `expires_at = createdAt + 3600`.
    const ingest = createChannelAttachmentIngestHandler({
      store: attachmentStore,
      insertAttachment: row => storeHandle.store.insertChannelAttachment!(row),
      resolveCallerContext: async () => ({ targetUserId: HARNESS_LINKED_USER }),
      tracker: ingestTracker,
      sessionStoreMode: 'sqlite',
      now: () => input.createdAt * 1000,
      ttlHours: 1,
    })
    // The insert deduplicates on (session, user, provider event, provider
    // attachment), so every seed gets its own message id and attachment id.
    const metadata: ChannelAttachmentIngestMetadataV1 = {
      channelType: 'teams',
      channelId: HARNESS_CHANNEL_ID,
      sender: HARNESS_SENDER,
      messageId: `seed-${seedId}`,
      providerIdentity: {
        medium: 'teams',
        providerUserId: HARNESS_SENDER,
        providerWorkspaceId: 'tenant-1',
        providerChannelId: HARNESS_CHANNEL_ID,
        providerChannelType: 'channel',
      },
      providerAttachmentId: input.providerAttachmentId ?? `patt-${seedId}`,
      filename: input.filename,
      declaredMediaType: input.mediaType,
    }
    const res = await ingest({
      metadata,
      stream: Readable.from([input.bytes]),
      caller: {
        caller: 'channel-reader',
        channelType: 'teams',
        channelId: HARNESS_CHANNEL_ID,
        sender: HARNESS_SENDER,
      },
    })
    if (res.status !== 200 || !res.body.ok) {
      throw new Error(`seedImage: ingest answered ${res.status} ${JSON.stringify(res.body)}`)
    }
    if (res.body.deduplicated) {
      throw new Error(`seedImage: ingest deduplicated ${metadata.providerAttachmentId}`)
    }
    return res.body.attachmentId
  }

  /** Send one channel turn; returns the last user message of the captured provider request. */
  const runTurn = async (input: {
    messageId: string
    content?: string
    channelAttachmentIds?: string[]
  }): Promise<ChatMessage> => {
    const handler = new IncomingMessageHandler(
      {
        content: input.content ?? 'Inspect screenshot',
        channelType: 'teams',
        channelId: HARNESS_CHANNEL_ID,
        sender: HARNESS_SENDER,
        timestamp: new Date().toISOString(),
        messageId: input.messageId,
        hostRef: 'ns/host',
        admittedLinkedUserId: HARNESS_LINKED_USER,
        providerIdentity: {
          medium: 'teams',
          providerUserId: HARNESS_SENDER,
          providerWorkspaceId: 'tenant-1',
          providerChannelId: HARNESS_CHANNEL_ID,
          providerChannelType: 'channel',
        },
        ...(input.channelAttachmentIds ? { channelAttachmentIds: input.channelAttachmentIds } : {}),
      },
      {
        messageQueue: queue,
        agent,
        pendingTaskResults,
        getModel: () => provider.model,
        sanitizeAttachments: a => a,
        sessionProcessor,
        taskLifecycle: lifecycle,
      }
    )
    const res = await handler.execute()
    expect(res.success).toBe(true)
    const lastMsgs = capturedMessages[capturedMessages.length - 1]!
    return [...lastMsgs].reverse().find(m => m.role === 'user')!
  }

  const shutdown = async () => {
    config.enableApproval = origEnableApproval
    await agent.stop()
    await storeHandle.shutdown()
    await fs.rm(tmpDir, { recursive: true, force: true })
  }

  return { attachmentStore, storeHandle, capturedMessages, seedImage, runTurn, shutdown }
}

function imageParts(msg: ChatMessage): Array<Extract<MessageContentPart, { type: 'image' }>> {
  return (msg.contentParts ?? []).filter(
    (p): p is Extract<MessageContentPart, { type: 'image' }> => p.type === 'image'
  )
}

function attachmentSourceId(part: Extract<MessageContentPart, { type: 'image' }>): string {
  const source = part.source as { kind: 'attachment'; attachmentId: string; messageId: string }
  expect(source.kind).toBe('attachment')
  return source.attachmentId
}

describe('X12 & projectGfsApproval — channel_retained vision projection, limits, and suspension strip', () => {
  it('S42: demotes channel_retained PNG on non-vision model with explicit notice while Desktop rpc inline image still hard-refuses', async () => {
    const { provider, completeSingleTurnWithTools } = makeProviderMock(
      'openai',
      resolveVisualDeliveryLimits('codex-subscription')
    )
    const adapter = new LlmPortAdapter(
      provider as never,
      'text-only-model',
      'openai',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      VISION_UNSUPPORTED
    )

    const channelMsgs = [
      channelImageMessage([
        {
          type: 'image',
          mimeType: 'image/png',
          data: PNG_2X2_BASE64,
          width: 2,
          height: 2,
          filename: 'chart.png',
          visualValid: true,
          source: { kind: 'attachment', attachmentId: 'att-1', messageId: 'm-1' },
        },
      ]),
    ]

    const result = await adapter.completeWithTools({ messages: channelMsgs, tools: [] })
    expect(result.content).toBe('analysis complete')
    const sent = completeSingleTurnWithTools.mock.calls[0]![0]!
    expect(sent[0]!.contentParts).toBeUndefined()
    expect(sent[0]!.content).toContain('chart.png')
    expect(sent[0]!.content).toContain('does not support image input')

    // Liveness witness: Desktop inline image (no imageOrigin) on the same non-vision adapter MUST still throw LlmError.
    const desktopMsgs: ChatMessage[] = [
      {
        role: 'user',
        content: 'Describe this',
        contentParts: [
          { type: 'text', text: 'Describe this' },
          {
            type: 'image',
            mimeType: 'image/png',
            data: PNG_2X2_BASE64,
            width: 2,
            height: 2,
            source: { kind: 'attachment', attachmentId: 'desk-1', messageId: 'm-desk' },
          },
        ],
      },
    ]
    await expect(
      adapter.completeWithTools({ messages: desktopMsgs, tools: [] })
    ).rejects.toBeInstanceOf(LlmError)
  })

  it('S43 (BR-T3): real maybeWrapFailover / FailoverLlmPort degrades channel_retained image cleanly on failover from vision primary to non-vision fallback AND preserves source binding on failover to Codex/Grok secondary', async () => {
    // Part A: vision Codex primary fails retryably -> real FailoverLlmPort switches to non-vision OpenAI fallback.
    const primaryMock = makeProviderMock(
      'codex-subscription',
      resolveVisualDeliveryLimits('codex-subscription')
    )
    primaryMock.completeSingleTurnWithTools.mockRejectedValueOnce(new Error('503 primary outage'))
    primaryMock.provider.classifyError = vi.fn(() => ({
      code: LlmErrorCode.ApiCallFailed,
      retryable: true,
      message: '503 primary outage',
    }))

    const fallbackMock = makeProviderMock('openai', null)
    const primaryAdapter = new LlmPortAdapter(
      primaryMock.provider as never,
      'vision-model',
      'codex-subscription',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      VISION_SUPPORTED
    )
    const fallbackAdapter = new LlmPortAdapter(
      fallbackMock.provider as never,
      'text-fallback',
      'openai',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      VISION_UNSUPPORTED
    )

    const policyA: LlmPolicy = {
      cooldownSeconds: 300,
      triggerOn: ['provider_unavailable'],
      fallbacks: [{ provider: 'openai', model: 'text-fallback' }],
    }
    const engineA = new FailoverEngine(policyA)
    const portA = maybeWrapFailover({
      primaryPort: primaryAdapter,
      primaryPair: { provider: 'codex-subscription', model: 'vision-model' },
      engine: engineA,
      policy: policyA,
      buildFallbackPort: () => fallbackAdapter,
    })

    const messages = [
      channelImageMessage([
        {
          type: 'image',
          mimeType: 'image/png',
          data: PNG_2X2_BASE64,
          width: 2,
          height: 2,
          filename: 'receipt.png',
          visualValid: true,
          source: { kind: 'attachment', attachmentId: 'att-failover', messageId: 'm-fo' },
        },
      ]),
    ]

    const resA = await portA.completeWithTools({ messages, tools: [] })
    expect(resA.content).toBe('analysis complete')
    expect(engineA.servedBy()).toEqual({
      provider: 'openai',
      model: 'text-fallback',
      fallback: true,
    })
    const attempt1Sent = primaryMock.completeSingleTurnWithTools.mock.calls[0]![0]!
    expect(attempt1Sent[0]!.contentParts?.filter(p => p.type === 'image')).toHaveLength(1)
    const attempt2Sent = fallbackMock.completeSingleTurnWithTools.mock.calls[0]![0]!
    expect(attempt2Sent[0]!.contentParts).toBeUndefined()
    expect(attempt2Sent[0]!.content).toContain('receipt.png')
    expect(attempt2Sent[0]!.content).toContain('does not support image input')

    // Part B: OpenAI primary fails retryably -> real FailoverLlmPort fails over to Grok vision secondary,
    // preserving source binding on valid images and demoting framing-invalid ones.
    const primaryOpenAi = makeProviderMock('openai', null)
    primaryOpenAi.completeSingleTurnWithTools.mockRejectedValueOnce(new Error('503 openai down'))
    primaryOpenAi.provider.classifyError = vi.fn(() => ({
      code: LlmErrorCode.ApiCallFailed,
      retryable: true,
      message: '503 openai down',
    }))
    const grokSecondary = makeProviderMock(
      'grok-subscription',
      resolveVisualDeliveryLimits('grok-subscription')
    )
    const policyB: LlmPolicy = {
      cooldownSeconds: 300,
      triggerOn: ['provider_unavailable'],
      fallbacks: [{ provider: 'grok-subscription', model: 'grok-4' }],
    }
    const engineB = new FailoverEngine(policyB)
    const portB = maybeWrapFailover({
      primaryPort: new LlmPortAdapter(
        primaryOpenAi.provider as never,
        'gpt-4o',
        'openai',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        VISION_SUPPORTED
      ),
      primaryPair: { provider: 'openai', model: 'gpt-4o' },
      engine: engineB,
      policy: policyB,
      buildFallbackPort: () =>
        new LlmPortAdapter(
          grokSecondary.provider as never,
          'grok-4',
          'grok-subscription',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          VISION_SUPPORTED
        ),
    })

    const resB = await portB.completeWithTools({
      messages: [
        channelImageMessage([
          {
            type: 'image',
            mimeType: 'image/png',
            data: PNG_2X2_BASE64,
            width: 2,
            height: 2,
            filename: 'valid.png',
            visualValid: true,
            source: { kind: 'attachment', attachmentId: 'att-ok', messageId: 'm-ok' },
          },
          {
            type: 'image',
            mimeType: 'image/jpeg',
            data: JPEG_2X2_BASE64,
            width: 2,
            height: 2,
            filename: 'bad-motion.jpg',
            visualValid: false,
            source: { kind: 'attachment', attachmentId: 'att-bad', messageId: 'm-ok' },
          },
        ]),
      ],
      tools: [],
    })
    expect(resB.content).toBe('analysis complete')
    expect(engineB.servedBy()).toEqual({
      provider: 'grok-subscription',
      model: 'grok-4',
      fallback: true,
    })
    const grokSent = grokSecondary.completeSingleTurnWithTools.mock.calls[0]![0]!
    const grokImgParts = grokSent[0]!.contentParts!.filter(p => p.type === 'image')
    expect(grokImgParts).toHaveLength(1)
    expect(grokImgParts[0]!.source).toEqual({
      kind: 'attachment',
      attachmentId: 'att-ok',
      messageId: 'm-ok',
    })
    expect(grokSent[0]!.content).toContain('bad-motion.jpg')
  })

  it('S51 & S67 (R1-M14): through the producer, one user message carries the retained and current images; an oversized 4032x3024 photo is demoted per image and aggregate overflow is trimmed oldest-first', async () => {
    const harness = await createChannelVisionHarness({
      type: 'codex-subscription',
      limits: resolveVisualDeliveryLimits('codex-subscription'),
      model: 'gpt-5.3-codex',
    })
    try {
      const now = Math.floor(Date.now() / 1000)
      const pngOf = (bytes: number) => Buffer.from(realPngOfDecodedBytesBase64(bytes), 'base64')
      // The valid diagram is older than the oversized photo, so only the
      // per-image phase (not the oldest-first aggregate trim) can keep it.
      const diagramId = await harness.seedImage({
        bytes: pngOf(4096),
        filename: 'diagram.png',
        mediaType: 'image/png',
        createdAt: now - 60,
      })
      await harness.seedImage({
        bytes: declaredHeaderPng(4032, 3024),
        filename: 'photo.png',
        mediaType: 'image/png',
        createdAt: now - 50,
      })

      // S51: per-image disqualification demotes the photo and keeps the diagram.
      const turn1 = await harness.runTurn({
        messageId: '1700000300.000100',
        content: 'Compare the photo with the diagram',
      })
      expect(imageParts(turn1).map(attachmentSourceId)).toEqual([diagramId])
      expect(turn1.content).toContain('photo.png')
      expect(turn1.content).toContain('visual delivery limits')

      // S67: three current-turn PNGs whose decoded sizes sum above Codex
      // maxTotalImageBytes; any two fit.
      const perImage = Math.floor(VISUAL_LIMITS.maxTotalImageBytes / 2) - 1024
      expect(3 * perImage).toBeGreaterThan(VISUAL_LIMITS.maxTotalImageBytes)
      expect(2 * perImage).toBeLessThanOrEqual(VISUAL_LIMITS.maxTotalImageBytes)
      const bigIds: string[] = []
      for (let i = 0; i < 3; i += 1) {
        bigIds.push(
          await harness.seedImage({
            bytes: pngOf(perImage + i),
            filename: `big-${i}.png`,
            mediaType: 'image/png',
            createdAt: now - 20 + i,
          })
        )
      }
      const turn2 = await harness.runTurn({
        messageId: '1700000300.000200',
        content: 'Compare all three',
        channelAttachmentIds: bigIds,
      })
      const request = harness.capturedMessages[harness.capturedMessages.length - 1]!
      // One user message carries every image part of the request.
      expect(request.filter(m => (m.contentParts ?? []).some(p => p.type === 'image'))).toEqual([
        turn2,
      ])
      // Oldest first: the retained diagram, then big-0, leave; the two newest fit.
      expect(imageParts(turn2).map(attachmentSourceId)).toEqual(bigIds.slice(1))
      expect(turn2.content).toContain('photo.png')
      expect(turn2.content).toContain('diagram.png')
      expect(turn2.content).toContain('big-0.png')
    } finally {
      await harness.shutdown()
    }
  })

  it('S57: resolves Grok visual delivery limits (demoting 3x8MiB PNGs down to 2 fitting <=20MiB)', async () => {
    const grokLimits = resolveVisualDeliveryLimits('grok-subscription')
    expect(grokLimits).toMatchObject({
      maxImages: 20,
      maxImageBytes: 20_971_520,
      maxTotalImageBytes: 20_971_520,
    })

    const realGrok = new GrokSubscriptionProvider('grok-4', {
      authorizer: {} as never,
      proxy: {} as never,
      attemptContext: () => ({ policyRevision: 1, policyHash: 'h' }),
    })
    expect(realGrok.getVisualDeliveryLimits('completeWithTools')).toEqual(grokLimits)

    // 3 x 8 MiB PNGs = 24 MiB > 20 MiB Grok maxTotalImageBytes -> oldest 1 demoted, newest 2 sent.
    const eightMiBPng = realPngOfDecodedBytesBase64(8 * 1024 * 1024)
    const grokMock = makeProviderMock('grok-subscription', grokLimits)
    const grokAdapter = new LlmPortAdapter(
      grokMock.provider as never,
      'grok-4',
      'grok-subscription',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      VISION_SUPPORTED
    )
    const grokMsgs = [
      channelImageMessage([
        {
          type: 'image',
          mimeType: 'image/png',
          data: eightMiBPng,
          width: 100,
          height: 100,
          filename: 'one.png',
          visualValid: true,
          source: { kind: 'attachment', attachmentId: 'g-1', messageId: 'm-g' },
        },
        {
          type: 'image',
          mimeType: 'image/png',
          data: eightMiBPng,
          width: 100,
          height: 100,
          filename: 'two.png',
          visualValid: true,
          source: { kind: 'attachment', attachmentId: 'g-2', messageId: 'm-g' },
        },
        {
          type: 'image',
          mimeType: 'image/png',
          data: eightMiBPng,
          width: 100,
          height: 100,
          filename: 'three.png',
          visualValid: true,
          source: { kind: 'attachment', attachmentId: 'g-3', messageId: 'm-g' },
        },
      ]),
    ]
    await grokAdapter.completeWithTools({ messages: grokMsgs, tools: [] })
    const grokSent = grokMock.completeSingleTurnWithTools.mock.calls[0]![0]!
    const grokImages = grokSent[0]!.contentParts!.filter(p => p.type === 'image')
    expect(grokImages).toHaveLength(2)
    expect(grokImages.map(p => p.filename)).toEqual(['two.png', 'three.png'])
    expect(grokSent[0]!.content).toContain('one.png')
  })

  it('D6-T1 (S57): a vision-capable provider with no visual delivery profile (zai, limits=null) gets a text notice instead of channel image pixels', async () => {
    const compatMock = makeProviderMock('zai', null)
    const compatAdapter = new LlmPortAdapter(
      compatMock.provider as never,
      'glm-4v',
      'zai',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      VISION_SUPPORTED
    )
    const valid200KiB = realPngOfDecodedBytesBase64(200 * 1024)
    await compatAdapter.completeWithTools({
      messages: [
        channelImageMessage([
          {
            type: 'image',
            mimeType: 'image/png',
            data: valid200KiB,
            width: 400,
            height: 300,
            filename: 'compat.png',
            visualValid: true,
            source: { kind: 'attachment', attachmentId: 'c-1', messageId: 'm-c' },
          },
        ]),
      ],
      tools: [],
    })
    // Liveness: the request reached the provider once, so the zero-image
    // assertion below describes what was sent.
    expect(compatMock.completeSingleTurnWithTools).toHaveBeenCalledTimes(1)
    const compatSent = compatMock.completeSingleTurnWithTools.mock.calls[0]![0]!
    const compatImages = compatSent.flatMap(m =>
      (m.contentParts ?? []).filter(p => p.type === 'image')
    )
    expect(compatImages).toHaveLength(0)
    expect(compatSent[0]!.content).toContain(
      '[Channel image "compat.png" retained in storage was not sent to this model attempt because the provider has no verified visual delivery profile.]'
    )
  })

  it('D6-T2: a provider with no visual delivery profile gets the GFS receipt and the channel notice in one request', async () => {
    const gfsSource = {
      kind: 'gfs' as const,
      drive: 'main',
      resourceId: 'a'.repeat(32),
      gfsUri: `gfs://main/${'a'.repeat(32)}`,
      version: 7,
      name: 'unit.png',
      toolCallId: 'read-image',
    }
    const gfsReceipt = {
      delivery: 'workspace_file',
      id: 'unit-download',
      source: gfsSource,
      path: '.gfs-downloads/unit-download/source',
      sizeBytes: 100,
      sha256: 'b'.repeat(64),
      expiresAt: '2026-10-09T00:00:00.000Z',
      visualDelivery: 'included',
      usage: { visualDelivery: 'included', wholeFileToContextAllowed: false },
    }
    const channelData = realPngOfDecodedBytesBase64(200 * 1024)
    const mock = makeProviderMock('zai', null)
    const adapter = new LlmPortAdapter(
      mock.provider as never,
      'glm-4v',
      'zai',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      VISION_SUPPORTED
    )
    await adapter.completeWithTools({
      messages: [
        {
          role: 'tool',
          name: 'clerum__gfs_read',
          tool_call_id: 'read-image',
          content: JSON.stringify(gfsReceipt),
        },
        {
          role: 'user',
          content: '',
          imageOrigin: 'tool_result',
          contentParts: [
            {
              type: 'image',
              mimeType: 'image/png',
              data: PNG_2X2_BASE64,
              source: gfsSource,
              width: 2,
              height: 2,
            },
          ],
        },
        channelImageMessage([
          {
            type: 'image',
            mimeType: 'image/png',
            data: channelData,
            width: 400,
            height: 300,
            filename: 'compat.png',
            visualValid: true,
            source: { kind: 'attachment', attachmentId: 'c-2', messageId: 'm-c' },
          },
        ]),
      ],
      tools: [],
    })

    expect(mock.completeSingleTurnWithTools).toHaveBeenCalledTimes(1)
    const sent = mock.completeSingleTurnWithTools.mock.calls[0]![0]!
    const serialized = JSON.stringify(sent)
    expect(serialized).not.toContain(PNG_2X2_BASE64)
    expect(serialized).not.toContain(channelData)
    expect(JSON.parse(sent[0]!.content)).toMatchObject({
      ...gfsReceipt,
      visualDelivery: 'not_included',
      usage: { visualDelivery: 'not_included' },
      visualReason: 'provider_visual_profile_unavailable',
    })
    const channelSent = sent.find(
      m => typeof m.content === 'string' && m.content.includes('[Channel image "compat.png"')
    )
    expect(channelSent?.content).toContain(
      'was not sent to this model attempt because the provider has no verified visual delivery profile.'
    )
  })

  it('S58: demotes visualValid=false channel_retained images before provider dispatch without throwing InvalidAttachment', async () => {
    const { provider, completeSingleTurnWithTools } = makeProviderMock(
      'codex-subscription',
      resolveVisualDeliveryLimits('codex-subscription')
    )
    const adapter = new LlmPortAdapter(
      provider as never,
      'codex-vision',
      'codex-subscription',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      VISION_SUPPORTED
    )

    const msgs = [
      channelImageMessage([
        {
          type: 'image',
          mimeType: 'image/jpeg',
          data: JPEG_2X2_BASE64,
          width: 2,
          height: 2,
          filename: 'motion-photo.jpg',
          visualValid: false,
          source: { kind: 'attachment', attachmentId: 'm-bad', messageId: 'm-58' },
        },
      ]),
    ]
    const res = await adapter.completeWithTools({ messages: msgs, tools: [] })
    expect(res.content).toBe('analysis complete')
    const sent = completeSingleTurnWithTools.mock.calls[0]![0]!
    expect(sent[0]!.contentParts).toBeUndefined()
    expect(sent[0]!.content).toContain('motion-photo.jpg')
    expect(sent[0]!.content).toContain('container framing')
  })

  it('projectGfsApproval strips channel_retained image parts from PendingApproval.context_snapshot', () => {
    const approval: PendingApproval = {
      request_id: 'req-1',
      tool_name: 'clerum__gfs_save_attachment',
      tool_call_id: 'tc-1',
      description: 'Save photo to EvenDrive',
      parameters: { attachmentId: 'att-img-1' },
      context_snapshot: [
        channelImageMessage([
          {
            type: 'image',
            mimeType: 'image/png',
            data: PNG_2X2_BASE64,
            width: 2,
            height: 2,
            filename: 'secret.png',
            visualValid: true,
            source: { kind: 'attachment', attachmentId: 'att-img-1', messageId: 'm-1' },
          },
        ]),
      ],
    }

    const projected = projectGfsApproval(approval)
    expect(JSON.stringify(projected.context_snapshot)).not.toContain(PNG_2X2_BASE64)
    expect(projected.context_snapshot[0]!.contentParts).toBeUndefined()
    expect(projected.context_snapshot[0]!.imageOrigin).toBeUndefined()
    expect(projected.context_snapshot[0]!.content).toContain('secret.png')
    // Original snapshot is not mutated.
    expect(approval.context_snapshot[0]!.contentParts).toHaveLength(2)
  })

  it('IncomingAdmission exempts channelAttachmentIds from Desktop #654/#669 hard-refusal while keeping Desktop rpc inline images refused on non-vision models', async () => {
    const dispatchSpy = vi.fn(async () => ({
      success: true,
      status: 'completed' as const,
      response: 'dispatched',
    }))
    const admit = createIncomingAdmission({
      limits: {
        maxCount: 10,
        maxBytes: 16 * 1024 * 1024,
        maxFileBytes: 11 * 1024 * 1024,
      },
      queueReady: () => true,
      degradedReason: () => null,
      hostProvider: () => 'openai',
      getConversationByKey: async () => undefined,
      resolveTaskModel: () => ({
        provider: { getProviderType: () => 'openai' },
        model: 'text-only-model',
      }),
      resolveImageInput: () => ({
        capability: {
          state: 'unsupported',
          evidence: {
            source: 'curated',
            reference: 'https://unit.invalid/text-only',
            checkedAt: '2026-10-02T00:00:00Z',
          },
        },
      }),
      applySessionModelSelection: async () => ({
        ok: true,
        provider: 'openai',
        model: 'text-only-model',
        modelSelectionRevision: 1,
      }),
      dispatch: dispatchSpy,
      fileReferenceGfs: () => ({ status: 'unsupported' }),
      logger: { info: vi.fn(), warn: vi.fn() },
      approvalSnapshot: () =>
        ({
          effective: { defaultPolicy: 'cli_only' },
          ceiling: 'manual',
          channelSwitch: 'manual_only',
        }) as never,
    })

    // Channel message carrying channelAttachmentIds passes admission on non-vision model.
    const channelMsg: IncomingMessage = {
      content: 'analyze this image and pdf',
      channelType: 'telegram',
      channelId: 'chat-1',
      sender: 'tg-1',
      timestamp: new Date().toISOString(),
      messageId: 'm-ch-1',
      hostRef: 'ns/host',
      channelAttachmentIds: ['att-img-1', 'att-pdf-1'],
    }
    const chRes = await admit(channelMsg)
    expect(chRes.success).toBe(true)
    expect(dispatchSpy).toHaveBeenCalledTimes(1)

    // Liveness witness: Desktop rpc message with inline kind:'image' on the same non-vision model is still hard-refused.
    const desktopMsg: IncomingMessage = {
      content: 'describe image',
      channelType: 'rpc',
      channelId: 'agent-1',
      sender: 'user-1',
      timestamp: new Date().toISOString(),
      messageId: 'm-rpc-img',
      hostRef: 'ns/host',
      attachments: [
        {
          id: 'desk-img-1',
          kind: 'image',
          mimeType: 'image/png',
          encoding: 'base64',
          dataBase64: PNG_2X2_BASE64,
        },
      ],
    }
    const rpcRes = await admit(desktopMsg)
    expect(rpcRes.success).toBe(false)
    expect(rpcRes.error?.code).toBe(LlmErrorCode.ImageInputUnsupported)
    expect(dispatchSpy).toHaveBeenCalledTimes(1)
  })

  it('L16-T1 (R1-L16, was T-BR20 V4): buildChannelRetainedImageContentParts emits the channel source.messageId unchanged, and the contract parser refuses an out-of-alphabet id as invalid_request', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clerum-br20-'))
    const dbPath = path.join(tmpDir, 'state.db')
    const origEnableApproval = config.enableApproval
    config.enableApproval = false
    const storeHandle = makeSqliteStore({ dbPath })
    const attachmentStore = new ChannelAttachmentStore({
      hostWorkspaceRoot: tmpDir,
      sessionStoreMode: 'sqlite',
      statfsFn: async () => ({
        bsize: 4096n,
        blocks: (100n * 1024n * 1024n * 1024n) / 4096n,
        bavail: (50n * 1024n * 1024n * 1024n) / 4096n,
      }),
    })
    await attachmentStore.initialize({
      listChannelAttachmentInventory: () => storeHandle.store.listChannelAttachmentInventory!(),
    })
    const queue = new MessageQueue()
    const lifecycle = new TaskLifecycle()
    queue.setLifecycle(lifecycle)
    const pendingTaskResults = new ResultStore<PendingTaskEntry>(10 * 60 * 1000, e => e.storedAt)
    const agent = new AgentStateMachine(queue, lifecycle, {
      autoStart: false,
      channelCallerContextResolver: async msg => ({
        targetUserId: 'linked-user-a',
        conversationId: msg.channelId,
      }),
    })
    agent.setConversationStore(storeHandle.store)
    agent.setChannelAttachmentStore(attachmentStore)
    agent.setPendingTaskResults(pendingTaskResults)

    const capturedMessages: ChatMessage[][] = []
    agent.setLLMProvider(
      {
        completeSingleTurn: vi.fn(),
        completeSingleTurnWithTools: vi.fn(async (msgs: ChatMessage[]) => {
          capturedMessages.push(msgs)
          return {
            content: 'vision ok',
            tool_calls: null,
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            finish_reason: FinishReason.Stop,
          }
        }),
        getProviderType: () => 'codex-subscription' as const,
        getVisualDeliveryLimits: () => resolveVisualDeliveryLimits('codex-subscription'),
      } as never,
      'gpt-5.3-codex'
    )
    agent.setImageInputResolver(VISION_SUPPORTED)
    agent.setMcpManager({
      configuredConnectors: () => [],
      getAllTools: () => [],
      callTool: vi.fn(),
    } as never)
    const sessionProcessor = new SessionProcessor({
      maxConcurrent: 4,
      lifecycle,
      executor: task => agent.executeTask(task),
    })
    agent.setSessionProcessor(sessionProcessor)

    try {
      const pngBytes = Buffer.from(PNG_2X2_BASE64, 'base64')
      const sessionKey = resolveCanonicalSessionKey({
        sender: 'u-br20',
        channelType: 'teams',
        channelId: '19:room@thread.tacv2',
      })
      const put = await putTestBuffer(attachmentStore, {
        bytes: pngBytes,
        linkedUserId: 'linked-user-a',
      })
      const classification = classifyBytes({
        bytes: pngBytes,
        totalByteLength: pngBytes.length,
        declaredMediaType: 'image/png',
        filename: 'shot.png',
      })
      const name = normalizeChannelFilename('shot.png', classification.class, 'br20')
      const ref = buildAttachmentFileReference({
        attachmentId: put.attachmentId,
        messageId: 'seed-msg',
        name,
        declaredMediaType: 'image/png',
        byteLength: put.byteLength,
        digestHex: put.sha256,
        classification,
      })
      if (!ref.ok) throw new Error(ref.message)
      const framing = validateStrictChannelImageContainer(pngBytes, 'png')
      const now = Math.floor(Date.now() / 1000)
      await storeHandle.store.insertChannelAttachment!({
        attachment_id: put.attachmentId,
        session_key: sessionKey,
        linked_user_id: 'linked-user-a',
        provider_event_id: `evt-${randomUUID().slice(0, 8)}`,
        provider_attachment_id: `patt-${randomUUID().slice(0, 8)}`,
        storage_rel_path: put.storageRelPath,
        sha256: put.sha256,
        byte_length: put.byteLength,
        file_reference_json: JSON.stringify(ref.value),
        width: framing.width,
        height: framing.height,
        visual_valid: framing.visualValid ? 1 : 0,
        created_at: now,
        expires_at: now + 3600,
        status: 'ready',
      })

      const runWithMessageId = async (messageId: string) => {
        const handler = new IncomingMessageHandler(
          {
            content: 'Inspect screenshot',
            channelType: 'teams',
            channelId: '19:room@thread.tacv2',
            sender: 'u-br20',
            timestamp: new Date().toISOString(),
            messageId,
            hostRef: 'ns/host',
            admittedLinkedUserId: 'linked-user-a',
            providerIdentity: {
              medium: 'teams',
              providerUserId: 'u-br20',
              providerWorkspaceId: 'tenant-1',
              providerChannelId: '19:room@thread.tacv2',
              providerChannelType: 'channel',
            },
          },
          {
            messageQueue: queue,
            agent,
            pendingTaskResults,
            getModel: () => 'gpt-5.3-codex',
            sanitizeAttachments: a => a,
            sessionProcessor,
            taskLifecycle: lifecycle,
          }
        )
        const res = await handler.execute()
        expect(res.success).toBe(true)
        const lastMsgs = capturedMessages[capturedMessages.length - 1]!
        const userMsg = [...lastMsgs].reverse().find(m => m.role === 'user')!
        const imgPart = userMsg.contentParts!.find(p => p.type === 'image')!
        expect(imgPart.source?.kind).toBe('attachment')
        return (imgPart.source as { kind: 'attachment'; attachmentId: string; messageId: string })
          .messageId
      }

      // (b) The Codex request is built from the captured messages by the real
      // provider builder, then parsed by the contract parser control-api's
      // authorize uses (`parseCodexCompletionRequest`).
      const codexBuilder = new CodexSubscriptionProvider(
        'gpt-5.3-codex',
        {} as never
      ) as unknown as { buildRequest(messages: ChatMessage[], tools: undefined): unknown }
      const parseLastRequest = () =>
        parseCodexCompletionRequest(
          codexBuilder.buildRequest(capturedMessages[capturedMessages.length - 1]!, undefined)
        )

      // (a) An @-bearing Teams id, spaces/semicolons and >128 chars are emitted
      // unchanged, as on the Desktop path: no task-id substitution.
      for (const badId of ['19:abc@thread.tacv2', 'bad; id with space', 'x'.repeat(129)]) {
        expect(await runWithMessageId(badId)).toBe(badId)
        // (b) The contract refuses it; the host maps the refusal to invalid_request.
        const parsed = parseLastRequest()
        expect(parsed.ok).toBe(false)
        if (parsed.ok) throw new Error('expected a contract refusal')
        expect(parsed.message).toMatch(/source\.messageId is invalid$/)
        expect(canonicalRefusalCode(parsed)).toBe('invalid_request')
      }

      // Liveness witness: a valid Slack ts is emitted with that id and parses.
      const validTs = '1700000001.000200'
      expect(await runWithMessageId(validTs)).toBe(validTs)
      expect(parseLastRequest().ok).toBe(true)
    } finally {
      config.enableApproval = origEnableApproval
      await agent.stop()
      await storeHandle.shutdown()
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('L16-T1 (R1-L16, R439): on a provider chain that does not bind image sources an out-of-alphabet messageId attaches no source and the turn completes', async () => {
    // OpenAI limits as `deliveryLimits.ts` resolves them for the official API origin.
    const harness = await createChannelVisionHarness({
      type: 'openai',
      limits: { maxImages: 1500, maxVisualRequestBytes: 512_000_000 },
      model: 'gpt-5.4',
    })
    try {
      await seedPriorPngs(harness, 1, Math.floor(Date.now() / 1000) - 10)
      const userMsg = await harness.runTurn({ messageId: '19:abc@thread.tacv2' })
      // Witness: the retained image reached the provider as pixels.
      const images = imageParts(userMsg)
      expect(images).toHaveLength(1)
      expect(images[0]!.source).toBeUndefined()
    } finally {
      await harness.shutdown()
    }
  })

  /** Seed `count` distinct prior-turn PNGs, one second apart, oldest first. */
  async function seedPriorPngs(
    harness: Awaited<ReturnType<typeof createChannelVisionHarness>>,
    count: number,
    firstCreatedAt: number
  ): Promise<string[]> {
    const ids: string[] = []
    for (let i = 0; i < count; i += 1) {
      ids.push(
        await harness.seedImage({
          bytes: Buffer.from(realPngOfDecodedBytesBase64(1024 + i), 'base64'),
          filename: `prior-${i}.png`,
          mediaType: 'image/png',
          createdAt: firstCreatedAt + i,
        })
      )
    }
    return ids
  }

  // Literals of the texts the builder emits (written out, not imported).
  const followsLabel = (id: string, name: string) =>
    `[Channel image id="${id}" name="${name}" follows]`
  const notAttachedNotice = (id: string, name: string) =>
    `[Channel image id="${id}" name="${name}" is not attached to this turn. The user can send it again together with their question.]`
  const framingNotice = (name: string) =>
    `[Channel image "${name}" retained in storage was not sent to the vision model because its image container framing is unsupported or malformed.]`
  /** The parts after the first text part: text parts as their text, image parts as `image:<attachment id>`. */
  const partsAfterUserText = (msg: ChatMessage): string[] =>
    (msg.contentParts ?? [])
      .slice(1)
      .map(part => (part.type === 'image' ? `image:${attachmentSourceId(part)}` : part.text))
  /** A PNG the classifier accepts as PNG and strict framing rejects: its IEND chunk is cut off. */
  const framingInvalidPng = (): Buffer => {
    const png = Buffer.from(PNG_2X2_BASE64, 'base64')
    return png.subarray(0, png.length - 12)
  }

  it('A-T1 (R2-M2): every image part directly follows the label that carries its own attachment id', async () => {
    const harness = await createChannelVisionHarness({
      type: 'codex-subscription',
      limits: resolveVisualDeliveryLimits('codex-subscription'),
      model: 'gpt-5.3-codex',
    })
    try {
      const now = Math.floor(Date.now() / 1000)
      const priorIds = await seedPriorPngs(harness, 6, now - 100)

      const userMsg = await harness.runTurn({ messageId: '1700000100.000100' })

      expect(userMsg.imageOrigin).toBe('channel_retained')
      // <turn-context> lists all six; the parts join each of them by id.
      expect(userMsg.content.match(/retained_image:/g)).toHaveLength(6)
      expect(partsAfterUserText(userMsg)).toEqual([
        notAttachedNotice(priorIds[0]!, 'prior-0.png'),
        notAttachedNotice(priorIds[1]!, 'prior-1.png'),
        notAttachedNotice(priorIds[2]!, 'prior-2.png'),
        notAttachedNotice(priorIds[3]!, 'prior-3.png'),
        followsLabel(priorIds[4]!, 'prior-4.png'),
        `image:${priorIds[4]!}`,
        followsLabel(priorIds[5]!, 'prior-5.png'),
        `image:${priorIds[5]!}`,
      ])
      // Each image part k has, at k-1, the label with the id of that image's row.
      const parts = userMsg.contentParts ?? []
      const imageIndexes = parts.flatMap((part, index) => (part.type === 'image' ? [index] : []))
      expect(imageIndexes).toHaveLength(CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS)
      for (const index of imageIndexes) {
        const image = parts[index] as Extract<MessageContentPart, { type: 'image' }>
        const id = attachmentSourceId(image)
        expect(parts[index - 1]).toEqual({
          type: 'text',
          text: followsLabel(id, `prior-${priorIds.indexOf(id)}.png`),
        })
      }
      // The message text restates the text parts, labels and notices included.
      expect(userMsg.content).toContain(followsLabel(priorIds[5]!, 'prior-5.png'))
      expect(userMsg.content).toContain(notAttachedNotice(priorIds[0]!, 'prior-0.png'))
    } finally {
      await harness.shutdown()
    }
  })

  it('R-T1 (residual case): each older valid image gets exactly one not-attached notice and no bytes are read for it', async () => {
    const harness = await createChannelVisionHarness({
      type: 'codex-subscription',
      limits: resolveVisualDeliveryLimits('codex-subscription'),
      model: 'gpt-5.3-codex',
    })
    try {
      const now = Math.floor(Date.now() / 1000)
      const priorIds = await seedPriorPngs(harness, 6, now - 100)
      const readForOwner = vi.spyOn(harness.attachmentStore, 'readForOwner')

      const userMsg = await harness.runTurn({ messageId: '1700000100.000100' })

      const images = imageParts(userMsg)
      // Newest prior images, in hydration order (oldest of the kept ones first).
      expect(images.map(attachmentSourceId)).toEqual(
        priorIds.slice(-CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS)
      )
      // The first text part is the user text with its <turn-context> block.
      const texts = (userMsg.contentParts ?? [])
        .slice(1)
        .flatMap(part => (part.type === 'text' ? [part.text] : []))
      for (let i = 0; i < 6 - CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS; i += 1) {
        const notice = notAttachedNotice(priorIds[i]!, `prior-${i}.png`)
        expect(texts.filter(text => text === notice)).toHaveLength(1)
        // The older image has no other part: no label, no image.
        expect(texts.filter(text => text.includes(`id="${priorIds[i]!}"`))).toEqual([notice])
      }
      // Cost and liveness witness: the builder ran and loaded bytes for the
      // images inside the pixel window only; a notice loads none.
      expect(readForOwner).toHaveBeenCalledTimes(CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS)
    } finally {
      await harness.shutdown()
    }
  })

  it('R-T2 (residual case): three prior images give one notice for the oldest and a label and pixels for the two newest', async () => {
    const harness = await createChannelVisionHarness({
      type: 'codex-subscription',
      limits: resolveVisualDeliveryLimits('codex-subscription'),
      model: 'gpt-5.3-codex',
    })
    try {
      const now = Math.floor(Date.now() / 1000)
      const priorIds = await seedPriorPngs(harness, 3, now - 100)

      const userMsg = await harness.runTurn({ messageId: '1700000100.000300' })

      expect(partsAfterUserText(userMsg)).toEqual([
        notAttachedNotice(priorIds[0]!, 'prior-0.png'),
        followsLabel(priorIds[1]!, 'prior-1.png'),
        `image:${priorIds[1]!}`,
        followsLabel(priorIds[2]!, 'prior-2.png'),
        `image:${priorIds[2]!}`,
      ])
    } finally {
      await harness.shutdown()
    }
  })

  it('R-T3 (residual case): a framing-invalid image outside the pixel window gets its label and the framing notice, not the resend notice', async () => {
    const harness = await createChannelVisionHarness({
      type: 'codex-subscription',
      limits: resolveVisualDeliveryLimits('codex-subscription'),
      model: 'gpt-5.3-codex',
    })
    try {
      const now = Math.floor(Date.now() / 1000)
      const brokenId = await harness.seedImage({
        bytes: framingInvalidPng(),
        filename: 'broken.png',
        mediaType: 'image/png',
        createdAt: now - 200,
      })
      const priorIds = await seedPriorPngs(harness, 2, now - 100)

      const userMsg = await harness.runTurn({ messageId: '1700000100.000400' })

      // Witness: the framing notice is in the parts, so the handler stored the
      // oldest image as framing-invalid and the builder reached it.
      expect(partsAfterUserText(userMsg)).toEqual([
        followsLabel(brokenId, 'broken.png'),
        framingNotice('broken.png'),
        followsLabel(priorIds[0]!, 'prior-0.png'),
        `image:${priorIds[0]!}`,
        followsLabel(priorIds[1]!, 'prior-1.png'),
        `image:${priorIds[1]!}`,
      ])
      expect(userMsg.content).not.toContain(notAttachedNotice(brokenId, 'broken.png'))
    } finally {
      await harness.shutdown()
    }
  })

  it('A-T4 (R2-M2): two images with the same file name are told apart by the id in the label before each part', async () => {
    const harness = await createChannelVisionHarness({
      type: 'codex-subscription',
      limits: resolveVisualDeliveryLimits('codex-subscription'),
      model: 'gpt-5.3-codex',
    })
    try {
      const now = Math.floor(Date.now() / 1000)
      const brokenId = await harness.seedImage({
        bytes: framingInvalidPng(),
        filename: 'image.png',
        mediaType: 'image/png',
        createdAt: now - 100,
      })
      const validId = await harness.seedImage({
        bytes: Buffer.from(realPngOfDecodedBytesBase64(2048), 'base64'),
        filename: 'image.png',
        mediaType: 'image/png',
        createdAt: now - 99,
      })
      // Witness: two different rows carry the same stored name.
      expect(brokenId).not.toBe(validId)

      const userMsg = await harness.runTurn({ messageId: '1700000100.000500' })

      // The framing notice names the file only; the label before it carries its row's id.
      expect(partsAfterUserText(userMsg)).toEqual([
        followsLabel(brokenId, 'image.png'),
        framingNotice('image.png'),
        followsLabel(validId, 'image.png'),
        `image:${validId}`,
      ])
    } finally {
      await harness.shutdown()
    }
  })

  it('H2-T2 (R1-H2): a turn with 2 current images sends both plus the newest CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS retained images', async () => {
    const harness = await createChannelVisionHarness({
      type: 'codex-subscription',
      limits: resolveVisualDeliveryLimits('codex-subscription'),
      model: 'gpt-5.3-codex',
    })
    try {
      const now = Math.floor(Date.now() / 1000)
      const priorIds = await seedPriorPngs(harness, 6, now - 100)
      const currentIds: string[] = []
      for (let i = 0; i < 2; i += 1) {
        currentIds.push(
          await harness.seedImage({
            bytes: Buffer.from(realPngOfDecodedBytesBase64(2048 + i), 'base64'),
            filename: `current-${i}.png`,
            mediaType: 'image/png',
            createdAt: now - 10 + i,
            providerAttachmentId: `patt-h2t2-current-${i}`,
          })
        )
      }
      // Producer witness (R2-L5): the rows were written by the ingest handler,
      // which stored the seed's provider attachment id and computed the
      // framing verdict and the dimensions from the bytes.
      const seededRows = harness.storeHandle.worker.db
        .prepare(
          `SELECT attachment_id, provider_attachment_id, visual_valid, width, height, created_at, expires_at
             FROM conversation_attachments WHERE provider_attachment_id LIKE 'patt-h2t2-current-%'
            ORDER BY provider_attachment_id ASC`
        )
        .all()
      expect(seededRows).toEqual(
        currentIds.map((attachmentId, i) => ({
          attachment_id: attachmentId,
          provider_attachment_id: `patt-h2t2-current-${i}`,
          visual_valid: 1,
          width: expect.any(Number),
          height: expect.any(Number),
          created_at: now - 10 + i,
          expires_at: now - 10 + i + 3600,
        }))
      )
      const readForOwner = vi.spyOn(harness.attachmentStore, 'readForOwner')

      const userMsg = await harness.runTurn({
        messageId: '1700000200.000200',
        content: 'Compare these with the earlier ones',
        channelAttachmentIds: currentIds,
      })

      const images = imageParts(userMsg)
      expect(images).toHaveLength(2 + CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS)
      expect(images.map(attachmentSourceId)).toEqual([
        ...priorIds.slice(-CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS),
        ...currentIds,
      ])
      expect(readForOwner).toHaveBeenCalledTimes(2 + CHANNEL_RETAINED_PRIOR_IMAGE_PIXELS)
      // Each image, prior or current, directly follows the label with its own id.
      expect(partsAfterUserText(userMsg).slice(-8)).toEqual([
        followsLabel(priorIds[4]!, 'prior-4.png'),
        `image:${priorIds[4]!}`,
        followsLabel(priorIds[5]!, 'prior-5.png'),
        `image:${priorIds[5]!}`,
        followsLabel(currentIds[0]!, 'current-0.png'),
        `image:${currentIds[0]!}`,
        followsLabel(currentIds[1]!, 'current-1.png'),
        `image:${currentIds[1]!}`,
      ])
    } finally {
      await harness.shutdown()
    }
  })
})
