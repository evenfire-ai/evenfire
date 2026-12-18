import { describe, expect, it, vi } from 'vitest'
import { PNG_2X2_BASE64 } from '../../../llm/__tests__/codexImageFixtures'
import { type GrokSubscriptionDeps, GrokSubscriptionProvider } from '../../../llm/grokSubscription'
import type { ImageInputResolver } from '../../../llm/imageInput'
import { deepFreeze } from '../../../llm/openaiFamily/__tests__/responsesFixtures'
import { resolveVisualDeliveryLimits } from '../../../visualInput/deliveryLimits'
import { historyAfterToolTurn } from '../../orchestration/__tests__/loopHistory'
import { type ChatMessage, FinishReason, type MessageContentPart } from '../../types'
import { LlmPortAdapter } from '../llmPortAdapter'

function gfsImagePart(
  index: number,
  width = 1,
  height = 1
): Extract<MessageContentPart, { type: 'image' }> {
  const resourceId = String(index).padStart(32, '0')
  return {
    type: 'image',
    mimeType: 'image/png',
    data: PNG_2X2_BASE64,
    width,
    height,
    source: {
      kind: 'gfs',
      drive: 'main',
      resourceId,
      gfsUri: `gfs://main/${resourceId}`,
      version: 1,
      name: `image-${index}.png`,
    },
  }
}

function imageMessage(count: number, width = 1, height = 1): ChatMessage {
  return {
    role: 'user',
    content: 'Compare these governed images',
    contentParts: Array.from({ length: count }, (_, index) => gfsImagePart(index, width, height)),
  }
}

function fittedImageCount(adapter: LlmPortAdapter, count: number, width = 1, height = 1): number {
  const messages = [imageMessage(count, width, height)]
  const fitted = (
    adapter as unknown as {
      fitGfsImages(
        request: { messages: ChatMessage[]; tools: unknown[] },
        providerMessages: ChatMessage[]
      ): ChatMessage[]
    }
  ).fitGfsImages({ messages, tools: [] }, messages)
  return fitted[0]!.contentParts!.filter(part => part.type === 'image').length
}

describe('LlmPortAdapter effective GFS visual limits', () => {
  it('keeps four valid Codex images instead of applying the old three-image GFS gate', () => {
    const adapter = new LlmPortAdapter(
      {
        getProviderType: () => 'codex-subscription',
        getVisualDeliveryLimits: () => resolveVisualDeliveryLimits('codex-subscription'),
      } as never,
      'fixture-model',
      'codex-subscription'
    )
    expect(fittedImageCount(adapter, 4)).toBe(4)
  })

  it('demotes only beyond the effective Codex image-count profile', () => {
    const adapter = new LlmPortAdapter(
      {
        getProviderType: () => 'codex-subscription',
        getVisualDeliveryLimits: () => resolveVisualDeliveryLimits('codex-subscription'),
      } as never,
      'fixture-model',
      'codex-subscription'
    )
    expect(fittedImageCount(adapter, 21)).toBe(20)
  })

  it('demotes an image exceeding the effective Codex shape profile', () => {
    const adapter = new LlmPortAdapter(
      {
        getProviderType: () => 'codex-subscription',
        getVisualDeliveryLimits: () => resolveVisualDeliveryLimits('codex-subscription'),
      } as never,
      'fixture-model',
      'codex-subscription'
    )
    expect(fittedImageCount(adapter, 1, 2048, 2048)).toBe(1)
    expect(fittedImageCount(adapter, 1, 2049, 2048)).toBe(0)
  })

  it('uses the actual attempt transport instead of retaining a primary profile label', () => {
    const adapter = new LlmPortAdapter(
      { getProviderType: () => 'openai', getVisualDeliveryLimits: () => null } as never,
      'fixture-model',
      'codex-subscription'
    )
    expect(fittedImageCount(adapter, 1)).toBe(0)
  })
})

describe('L14-T1 · GFS images on Grok use the grok-subscription visual profile', () => {
  function grokAdapter(): LlmPortAdapter {
    // A real GrokSubscriptionProvider, so the profile comes from its own
    // getVisualDeliveryLimits. The authorize gateway and the proxy stream are
    // never reached: fitGfsImages runs before dispatch.
    const provider = new GrokSubscriptionProvider('grok-4.5', {
      authorizer: { authorize: vi.fn() },
      proxy: { stream: vi.fn() },
      attemptContext: () => ({
        policyRevision: 1,
        policyHash: 'b'.repeat(64),
        hostRef: 'chatllm',
      }),
    } as unknown as GrokSubscriptionDeps)
    return new LlmPortAdapter(provider, 'grok-4.5', 'grok-subscription')
  }

  it('keeps a GFS image as pixels instead of a provider_visual_profile_unavailable receipt', () => {
    expect(fittedImageCount(grokAdapter(), 1)).toBe(1)
  })

  it('demotes only the 21st GFS image (20-image Grok profile)', () => {
    expect(resolveVisualDeliveryLimits('grok-subscription')?.maxImages).toBe(20)
    expect(fittedImageCount(grokAdapter(), 20)).toBe(20)
    expect(fittedImageCount(grokAdapter(), 21)).toBe(20)
  })
})

describe('opaque provider continuity is not measured as visual request bytes', () => {
  const source = {
    kind: 'gfs' as const,
    drive: 'main',
    resourceId: 'a'.repeat(32),
    gfsUri: `gfs://main/${'a'.repeat(32)}`,
    version: 7,
    name: 'unit.png',
  }
  const resolver: ImageInputResolver = () => ({
    capability: {
      state: 'supported',
      evidence: {
        source: 'curated',
        reference: 'https://unit-only.invalid/vision',
        checkedAt: '2026-10-02T00:00:00Z',
      },
    },
  })
  const bytes = (ms: ChatMessage[]) =>
    ms.reduce((total, m) => total + Buffer.byteLength(JSON.stringify(m), 'utf8'), 0)

  it('a failover target keeps GFS images that only the continuation blobs would push over the limit', async () => {
    // History from the real decode + loop push; the image arrives after it.
    const history = await historyAfterToolTurn('v1-rfc-preamble-gpt-6.1-terra')
    const messages = deepFreeze([
      ...history,
      {
        role: 'user',
        content: '',
        imageOrigin: 'tool_result',
        contentParts: [
          {
            type: 'image',
            mimeType: 'image/png',
            data: PNG_2X2_BASE64,
            source,
            width: 2,
            height: 2,
          },
        ],
      },
    ] as ChatMessage[])
    const withBlob = bytes(messages)
    const withoutBlob = bytes(
      messages.map(({ provider_continuation: _drop, ...rest }) => rest as ChatMessage)
    )
    expect(withBlob - withoutBlob).toBeGreaterThan(1024)
    // Room for everything the target will receive, but not for the blobs.
    const maxVisualRequestBytes = withoutBlob + Math.floor((withBlob - withoutBlob) / 2)

    const completeSingleTurnWithTools = vi.fn(async (_messages: ChatMessage[]) => ({
      content: 'seen',
      tool_calls: null,
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      finish_reason: FinishReason.Stop,
    }))
    const adapter = new LlmPortAdapter(
      {
        getProviderType: () => 'claude',
        getVisualDeliveryLimits: () => ({ maxImages: 20, maxVisualRequestBytes }),
        completeSingleTurnWithTools,
        completeSingleTurn: vi.fn(),
        classifyError: vi.fn(),
      } as never,
      'unit-model',
      'claude',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      resolver
    )
    await adapter.completeWithTools({ messages, tools: [] })

    const sent = completeSingleTurnWithTools.mock.calls[0]![0]
    expect(JSON.stringify(sent)).toContain(PNG_2X2_BASE64)
    // The measurement must not strip the field from what the driver receives.
    expect(sent.find(m => m.provider_continuation)?.provider_continuation).toEqual(
      history.find(m => m.provider_continuation)?.provider_continuation
    )
  })
})

describe('L15-T1 · mixed GFS and channel overflow trims channel images first', () => {
  // Shaped like TaskExecutor.buildChannelRetainedImageContentParts output, which
  // A-T1 in channelAttachmentVision.test.ts pins on the real builder: one user
  // message, `imageOrigin: 'channel_retained'`, images oldest first, each one
  // directly after the label that carries its attachment id, with its stored
  // dimensions and its attachment source. `content` is the text parts joined by
  // a newline, as the producer restates it.
  const channelLabel = (index: number) =>
    `[Channel image id="att-${index}" name="channel-${index}.png" follows]`
  function channelImageMessage(count: number): ChatMessage {
    const contentParts: MessageContentPart[] = [
      { type: 'text', text: 'User attached image(s).' },
      ...Array.from({ length: count }, (_, index): MessageContentPart[] => [
        { type: 'text', text: channelLabel(index) },
        {
          type: 'image',
          mimeType: 'image/png',
          data: PNG_2X2_BASE64,
          width: 2,
          height: 2,
          filename: `channel-${index}.png`,
          visualValid: true,
          source: { kind: 'attachment', attachmentId: `att-${index}`, messageId: 'm-fixture' },
        },
      ]).flat(),
    ]
    return {
      role: 'user',
      content: contentParts.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('\n'),
      imageOrigin: 'channel_retained',
      contentParts,
    }
  }

  function fit(messages: ChatMessage[]): ChatMessage[] {
    const adapter = new LlmPortAdapter(
      {
        getProviderType: () => 'codex-subscription',
        getVisualDeliveryLimits: () => resolveVisualDeliveryLimits('codex-subscription'),
      } as never,
      'fixture-model',
      'codex-subscription'
    )
    return (
      adapter as unknown as {
        fitGfsImages(
          request: { messages: ChatMessage[]; tools: unknown[] },
          providerMessages: ChatMessage[]
        ): ChatMessage[]
      }
    ).fitGfsImages({ messages, tools: [] }, messages)
  }

  const keptGfsNames = (messages: ChatMessage[]) =>
    messages.flatMap(message =>
      (message.contentParts ?? []).flatMap(part =>
        part.type === 'image' && part.source?.kind === 'gfs' ? [part.source.name] : []
      )
    )
  const keptChannelNames = (messages: ChatMessage[]) =>
    messages.flatMap(message =>
      message.imageOrigin === 'channel_retained'
        ? (message.contentParts ?? []).flatMap(part =>
            part.type === 'image' ? [part.filename] : []
          )
        : []
    )
  const channelRange = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, index) => `channel-${from + index}.png`)

  const limitNotice = (name: string) =>
    `[Channel image "${name}" retained in storage was not sent to this model attempt because it exceeds provider visual delivery limits.]`

  // One turn carries at most 10 current-turn images and 2 prior ones, so 12
  // channel images is the largest producer shape.
  it('9 GFS + 12 channel images under 20: the oldest channel image goes, every GFS image stays', () => {
    expect(resolveVisualDeliveryLimits('codex-subscription')?.maxImages).toBe(20)
    const fitted = fit([imageMessage(9), channelImageMessage(12)])

    expect(keptGfsNames(fitted)).toHaveLength(9)
    expect(keptGfsNames(fitted)).toEqual(keptGfsNames(fit([imageMessage(9)])))
    expect(keptChannelNames(fitted)).toEqual(channelRange(1, 12))
    // A-T3: the trimmed image leaves its label directly followed by the limit
    // notice; a kept image leaves its label directly followed by the image.
    const parts = fitted[1]!.contentParts ?? []
    const trimmedLabelAt = parts.findIndex(
      part => part.type === 'text' && part.text === channelLabel(0)
    )
    expect(trimmedLabelAt).toBe(1)
    expect(parts[trimmedLabelAt + 1]).toEqual({ type: 'text', text: limitNotice('channel-0.png') })
    const keptLabelAt = parts.findIndex(
      part => part.type === 'text' && part.text === channelLabel(1)
    )
    expect(keptLabelAt).toBe(3)
    expect(parts[keptLabelAt + 1]).toMatchObject({
      type: 'image',
      filename: 'channel-1.png',
      source: { kind: 'attachment', attachmentId: 'att-1' },
    })
    expect(fitted[1]!.content).toContain(`${channelLabel(0)}\n${limitNotice('channel-0.png')}`)
  })

  it('21 GFS + 1 channel image under 20: the channel image goes first, then one GFS image in the GFS-only order', () => {
    const fitted = fit([imageMessage(21), channelImageMessage(1)])

    expect(keptChannelNames(fitted)).toEqual([])
    // The label stays in front of the notice that replaced the image.
    expect(fitted[1]!.content).toContain(`${channelLabel(0)}\n${limitNotice('channel-0.png')}`)
    expect(keptGfsNames(fitted)).toHaveLength(20)
    expect(keptGfsNames(fitted)).toEqual(keptGfsNames(fit([imageMessage(21)])))
  })
})
