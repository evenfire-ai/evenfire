/**
 * S36 (R66): when the model-only channel-context block lands on a tool-result
 * image carrier (the fallback target), the carrier's banner keeps its base
 * behaviour and the block part survives the provider view.
 *
 * Carriers are built by the real producer (`appendToolResults`), the block is
 * placed by the real projection (`projectModelOnlyContext`), the banner is
 * rewritten or dropped by `projectGfsMessages`, and the provider view comes
 * from a real `LlmPortAdapter` in front of a recording provider.
 */
import { describe, expect, it } from 'vitest'
import { LlmPortAdapter } from '../../core/adapters/llmPortAdapter'
import { LlmErrorCode } from '../../core/errors'
import { projectModelOnlyContext } from '../../core/orchestration/modelOnlyContext'
import { appendToolResults } from '../../core/orchestration/toolUseLoopMessages'
import type { SystemPromptParts } from '../../core/reasoning/systemPrompt'
import {
  type Attachment,
  type ChatMessage,
  FinishReason,
  type MessageContentPart,
  type ToolDefinition,
  type ToolResult,
} from '../../core/types'
import type { SingleTurnProvider } from '../../llm'
import { JPEG_2X2_BASE64, PNG_2X2_BASE64 } from '../../llm/__tests__/codexImageFixtures'
import type { ImageInputResolver } from '../../llm/imageInput'
import {
  GFS_TOOL_RESULT_IMAGE_TEXT,
  TOOL_RESULT_IMAGE_TEXT,
  isGfsImagePart,
  projectGfsMessages,
} from '../messageProjection'

const BLOCK =
  'The block below is the Slack conversation this message was sent in.\n```fence\n[1.1] member U1: "hi"\n```fence'
const BLOCK_PART: MessageContentPart = { type: 'text', text: BLOCK }

const ALLOW_IMAGES: ImageInputResolver = () => ({
  capability: {
    state: 'supported',
    evidence: {
      source: 'curated',
      reference: 'https://example.test/image-input',
      checkedAt: '2026-01-01T00:00:00Z',
    },
  },
})

const SYSTEM_PARTS: SystemPromptParts = {
  stable: 'stable tier',
  context: 'context tier',
  stableHash: 'stable-tier-hash',
  contextHash: 'context-tier-hash',
}

const TOOLS: ToolDefinition[] = [
  { name: 'desktop_screenshot', description: 'Capture the desktop', parameters: {} },
]

function imageAttachment(id: string, data = PNG_2X2_BASE64): Attachment {
  return {
    id,
    kind: 'image',
    mimeType: data === JPEG_2X2_BASE64 ? 'image/jpeg' : 'image/png',
    encoding: 'base64',
    dataBase64: data,
    width: 2,
    height: 2,
  }
}

function screenshotResult(toolCallId: string, attachmentId: string): ToolResult {
  return {
    tool_call_id: toolCallId,
    name: 'desktop_screenshot',
    content: `${toolCallId} frame`,
    is_error: false,
    attachments: [imageAttachment(attachmentId)],
  }
}

function gfsResult(toolCallId: string, extraPlainImage: boolean): ToolResult {
  const resourceId = '7'.repeat(32)
  const source = {
    kind: 'gfs' as const,
    drive: 'main',
    resourceId,
    gfsUri: `gfs://main/${resourceId}`,
    version: 1,
    name: 'seven.png',
  }
  return {
    tool_call_id: toolCallId,
    name: 'clerum__gfs_read',
    content: JSON.stringify({ resource: source, delivery: 'image_input' }),
    is_error: false,
    attachments: [
      { ...imageAttachment('gfs-7'), visualSource: source },
      ...(extraPlainImage ? [imageAttachment('plain-7', JPEG_2X2_BASE64)] : []),
    ],
  }
}

/** Two iterations with identical screenshot bytes: the second carrier is identity-only. */
function repeatedFrameMessages(): ChatMessage[] {
  const messages: ChatMessage[] = []
  const collected: Attachment[] = []
  appendToolResults(messages, [screenshotResult('tc_first', 'att-first')], collected, true)
  appendToolResults(messages, [screenshotResult('tc_second', 'att-second')], collected, true)
  return messages
}

function recordingProvider() {
  const calls: ChatMessage[][] = []
  const provider: SingleTurnProvider = {
    getProviderType: () => 'openai',
    classifyError: () => ({ code: LlmErrorCode.ApiCallFailed, retryable: true, message: 'mock' }),
    completeSingleTurn: async messages => {
      calls.push(messages)
      return {
        content: 'ok',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        finish_reason: FinishReason.Stop,
      }
    },
    completeSingleTurnWithTools: async messages => {
      calls.push(messages)
      return {
        content: null,
        tool_calls: null,
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        finish_reason: FinishReason.Stop,
      }
    },
  }
  return { provider, calls }
}

/** The messages an OpenAI-style provider without source identity receives. */
async function providerView(messages: ChatMessage[]): Promise<ChatMessage[]> {
  const { provider, calls } = recordingProvider()
  const adapter = new LlmPortAdapter(
    provider,
    'gpt-4o',
    'openai',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    ALLOW_IMAGES
  )
  await adapter.completeWithTools({ messages, tools: TOOLS, systemPromptParts: SYSTEM_PARTS })
  expect(calls).toHaveLength(1)
  expect(calls[0][0]?.role).toBe('system')
  return calls[0].slice(1)
}

const carriers = (view: ChatMessage[]) =>
  view.filter(message => message.role === 'user' && message.imageOrigin === 'tool_result')

/** projectGfsMessages removes `imageOrigin` from a carrier left without images. */
const lastUser = (view: ChatMessage[]) => view.filter(message => message.role === 'user').at(-1)

describe('channel-context block on a tool-result image carrier (S36)', () => {
  it('the producer builds the identity-only carrier the base drops whole', async () => {
    const messages = repeatedFrameMessages()
    const lastCarrier = carriers(messages).at(-1)
    expect(lastCarrier?.contentParts?.every(part => part.sourceIdentityOnly === true)).toBe(true)
    expect(lastCarrier?.contentParts?.[0]).toEqual(
      expect.objectContaining({ type: 'text', text: TOOL_RESULT_IMAGE_TEXT })
    )

    const view = await providerView(messages)
    expect(carriers(view)).toHaveLength(1)
  })

  it('the block is the carrier’s last unflagged part, and that carrier reaches the provider with the block part alone', async () => {
    const projected = projectModelOnlyContext(repeatedFrameMessages(), BLOCK)
    const target = carriers(projected).at(-1)
    expect(target?.contentParts?.at(-1)).toEqual(BLOCK_PART)
    expect(target?.contentParts?.at(-1)?.sourceIdentityOnly).toBeUndefined()
    expect(target?.contentParts?.[0]).toEqual(
      expect.objectContaining({ type: 'text', text: TOOL_RESULT_IMAGE_TEXT })
    )

    const view = await providerView(projected)
    const delivered = carriers(view)
    // Liveness witness: the provider received both carriers, the first with its image.
    expect(delivered).toHaveLength(2)
    expect(delivered[0].contentParts?.some(part => part.type === 'image')).toBe(true)
    expect(delivered[1].contentParts).toEqual([BLOCK_PART])
  })

  it.each([
    ['dropped when no image remains', false],
    ['rewritten when a non-GFS image remains', true],
  ])('the GFS banner is %s, as at the base, and the block stays last', (_name, extraPlainImage) => {
    const base: ChatMessage[] = []
    appendToolResults(base, [gfsResult('tc_gfs', extraPlainImage)], [], true)
    const projected = projectModelOnlyContext(base, BLOCK)
    const carrier = carriers(projected).at(-1)
    expect(carrier?.contentParts?.[0]).toEqual(
      expect.objectContaining({ type: 'text', text: GFS_TOOL_RESULT_IMAGE_TEXT })
    )
    expect(carrier?.contentParts?.at(-1)).toEqual(BLOCK_PART)

    const selectGfs = (messages: ChatMessage[]) =>
      new Set(messages.flatMap(message => (message.contentParts ?? []).filter(isGfsImagePart)))
    const baseResult = lastUser(
      projectGfsMessages(base, selectGfs(base), 'image_input_limit_exceeded')
    )
    const withBlock = lastUser(
      projectGfsMessages(projected, selectGfs(projected), 'image_input_limit_exceeded')
    )

    expect(withBlock?.contentParts).toEqual([...(baseResult?.contentParts ?? []), BLOCK_PART])
    expect(baseResult?.contentParts?.[0]).toEqual(
      extraPlainImage
        ? expect.objectContaining({ type: 'text', text: TOOL_RESULT_IMAGE_TEXT })
        : expect.objectContaining({ type: 'text', text: expect.stringContaining('reference_only') })
    )
    expect(withBlock?.content).toContain(BLOCK)
  })
})
