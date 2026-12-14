import { describe, expect, it, vi } from 'vitest'
import { deliverSlackAnswer, deliverSlackAnswerOutcome } from '../../src/channels/slackDelivery'

const TRY_AGAIN =
  "⚠️ Sorry, I couldn't finish this request because of a temporary problem. Please try again."
const ASK_ADMIN =
  "⚠️ Sorry, I couldn't finish this request. If it keeps happening, contact your admin."

function slackError(code: string): Error {
  const error = new Error(code)
  return Object.assign(error, { data: { error: code } })
}

/** The shape @slack/web-api throws for a platform error, rethrown by callSlack. */
function slackPlatformError(code: string): Error {
  return Object.assign(new Error(`An API error occurred: ${code}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error: code },
  })
}

describe('deliverSlackAnswer', () => {
  it('edits the acknowledgement to an error when post and update both fail, and reports that failure', async () => {
    const edits: string[] = []
    const posts: string[] = []
    const errors: string[] = []
    const result = await deliverSlackAnswer(
      {
        taskId: 'task-1',
        edit: async text => {
          edits.push(text)
          if (!text.startsWith('⚠️')) throw slackError('msg_too_long')
        },
        post: async text => {
          posts.push(text)
          throw slackError('invalid_blocks')
        },
        uploadSnippet: async () => {
          throw slackError('invalid_blocks')
        },
        onApiError: (_err, op) => {
          errors.push(op)
        },
      },
      'A short answer that Slack still rejects.'
    )

    expect(result).toBe('error')
    expect(edits.at(-1)).toBe(TRY_AGAIN)
    expect(posts).toEqual(['A short answer that Slack still rejects.'])
    expect(errors).toContain('chat.update')
    expect(errors).toContain('chat.postMessage')
  })

  it('returns unposted when no call succeeds and the last failure is not permanent', async () => {
    // The disconnected SlackAdapter's own error (channels/slack.ts editMessage,
    // and sendMessage with a runId): every call is refused before the Slack API.
    const notConnected = () => new Error('slack_not_connected')
    const answer = 'A short answer that no Slack call can write.'
    const edit = vi.fn(async (_text: string) => {
      throw notConnected()
    })
    const post = vi.fn(async (_text: string) => {
      throw notConnected()
    })
    const uploadSnippet = vi.fn(async (_filename: string, _text: string) => {
      throw notConnected()
    })
    const onApiError = vi.fn((_err: unknown, _op: string) => undefined)

    const result = await deliverSlackAnswer(
      { taskId: 'task-unposted', edit, post, uploadSnippet, onApiError },
      answer
    )

    // Witness: the four calls were made and each failure was reported.
    expect(onApiError).toHaveBeenCalledTimes(4)
    expect(onApiError.mock.calls.map(call => call[1])).toEqual([
      'chat.update',
      'chat.postMessage',
      'chat.update',
      'chat.postMessage',
    ])
    const errorText = TRY_AGAIN
    expect(edit.mock.calls.map(call => call[0])).toEqual([answer, errorText])
    expect(post.mock.calls.map(call => call[0])).toEqual([answer, errorText])
    expect(uploadSnippet).not.toHaveBeenCalled()
    expect(result).toBe('unposted')
  })

  describe('when no call succeeds, the last failure decides', () => {
    const answer = 'A short answer that no Slack call can write.'
    const allOps = ['chat.update', 'chat.postMessage', 'chat.update', 'chat.postMessage']

    /** Every edit rejects with `editError`, every post with `postError`. */
    async function deliverRejected(editError: () => Error, postError: () => Error) {
      const edit = vi.fn(async (_text: string) => {
        throw editError()
      })
      const post = vi.fn(async (_text: string) => {
        throw postError()
      })
      const uploadSnippet = vi.fn(async (_filename: string, _text: string) => {
        throw postError()
      })
      const onApiError = vi.fn((_err: unknown, _op: string) => undefined)
      const result = await deliverSlackAnswer(
        { taskId: 'task-last-failure', edit, post, uploadSnippet, onApiError },
        answer
      )
      return { result, edit, post, uploadSnippet, onApiError }
    }

    it.each([
      'not_in_channel',
      'channel_not_found',
      'is_archived',
      'invalid_auth',
      'account_inactive',
      'token_revoked',
      'missing_scope',
    ])('returns error when every call fails with the permanent code %s', async code => {
      const { result, edit, post, uploadSnippet, onApiError } = await deliverRejected(
        () => slackPlatformError(code),
        () => slackPlatformError(code)
      )

      const errorText = ASK_ADMIN
      // Witness: the four calls were made and each failure was reported.
      expect(onApiError.mock.calls.map(call => call[1])).toEqual(allOps)
      expect(edit.mock.calls.map(call => call[0])).toEqual([answer, errorText])
      expect(post.mock.calls.map(call => call[0])).toEqual([answer, errorText])
      expect(uploadSnippet).not.toHaveBeenCalled()
      expect(result).toBe('error')
    })

    it('returns unposted when every call fails with internal_error', async () => {
      const { result, edit, post, uploadSnippet, onApiError } = await deliverRejected(
        () => slackPlatformError('internal_error'),
        () => slackPlatformError('internal_error')
      )

      const errorText = TRY_AGAIN
      // Witness: the four calls were made and each failure was reported.
      expect(onApiError.mock.calls.map(call => call[1])).toEqual(allOps)
      expect(edit.mock.calls.map(call => call[0])).toEqual([answer, errorText])
      expect(post.mock.calls.map(call => call[0])).toEqual([answer, errorText])
      expect(uploadSnippet).not.toHaveBeenCalled()
      expect(result).toBe('unposted')
    })

    it('returns unposted when only the snippet upload fails with a permanent code', async () => {
      const fence = '```\n' + 'x'.repeat(12_992) + '\n```'
      expect(fence.length).toBe(13_000)
      const edit = vi.fn(async (_text: string) => {
        throw slackPlatformError('internal_error')
      })
      const post = vi.fn(async (_text: string) => {
        throw slackPlatformError('internal_error')
      })
      const uploadSnippet = vi.fn(async (_filename: string, _text: string) => {
        throw slackPlatformError('missing_scope')
      })
      const onApiError = vi.fn((_err: unknown, _op: string) => undefined)

      const result = await deliverSlackAnswer(
        { taskId: 'task-upload-scope', edit, post, uploadSnippet, onApiError },
        `${fence}\n\nAfter the code.`
      )

      const errorText = TRY_AGAIN
      // Witness: the placeholder edit, the upload, then the error text's edit and post.
      expect(onApiError.mock.calls.map(call => call[1])).toEqual([
        'chat.update',
        'files.upload',
        'chat.update',
        'chat.postMessage',
      ])
      expect(edit).toHaveBeenCalledTimes(2)
      const placeholder = edit.mock.calls[0]?.[0] ?? ''
      expect(placeholder.length).toBeGreaterThan(0)
      expect(placeholder.length).toBeLessThanOrEqual(4000)
      expect(placeholder).not.toContain('x'.repeat(20))
      expect(edit.mock.calls[1]?.[0]).toBe(errorText)
      expect(post.mock.calls.map(call => call[0])).toEqual([errorText])
      expect(uploadSnippet).toHaveBeenCalledTimes(1)
      expect(uploadSnippet.mock.calls[0]?.[0]).toBe('reply-part-1.txt')
      expect(result).toBe('unposted')
    })

    it('returns error when the edits fail with message_not_found and the posts with is_archived', async () => {
      // message_not_found is a chat.update code outside the permanent set, and
      // it is the first failure: it decides the text, the last one the result.
      const { result, edit, post, uploadSnippet, onApiError } = await deliverRejected(
        () => slackPlatformError('message_not_found'),
        () => slackPlatformError('is_archived')
      )

      const errorText = TRY_AGAIN
      // Witness: the four calls were made and each failure was reported.
      expect(onApiError.mock.calls.map(call => call[1])).toEqual(allOps)
      expect(edit.mock.calls.map(call => call[0])).toEqual([answer, errorText])
      expect(post.mock.calls.map(call => call[0])).toEqual([answer, errorText])
      expect(uploadSnippet).not.toHaveBeenCalled()
      expect(result).toBe('error')
    })
  })

  it('returns error when a follow-up was posted and every later call fails', async () => {
    const text = `${'review '.repeat(2_000)}end`
    const edit = vi.fn(async (_text: string) => {
      throw slackError('ratelimited')
    })
    let posts = 0
    const post = vi.fn(async (_text: string) => {
      posts += 1
      if (posts > 1) throw slackError('ratelimited')
    })
    const uploadSnippet = vi.fn(async (_f: string, _t: string) => undefined)
    const onApiError = vi.fn((_err: unknown, _op: string) => undefined)

    const result = await deliverSlackAnswer(
      { taskId: 'task-partial', edit, post, uploadSnippet, onApiError },
      text
    )

    const firstPiece = edit.mock.calls[0]?.[0] ?? ''
    const errorText = TRY_AGAIN
    // Witness: the first piece was posted after its edit failed.
    expect(firstPiece.length).toBeGreaterThan(0)
    expect(text.startsWith(firstPiece)).toBe(true)
    expect(post.mock.calls[0]?.[0]).toBe(firstPiece)
    expect(post).toHaveBeenCalledTimes(3) // first piece, second piece, error text
    expect(post.mock.calls.at(-1)?.[0]).toBe(errorText)
    expect(edit.mock.calls.map(c => c[0])).toEqual([firstPiece, errorText])
    expect(onApiError.mock.calls.map(c => c[1])).toEqual([
      'chat.update',
      'chat.postMessage',
      'chat.update',
      'chat.postMessage',
    ])
    expect(uploadSnippet).not.toHaveBeenCalled() // witness: the three posts above
    expect(result).toBe('error')
  })

  it('posts an error after a follow-up fails so the acknowledgement is not left as the only state', async () => {
    const edits: string[] = []
    const posts: string[] = []
    const text = `${'review '.repeat(2_000)}end`
    const result = await deliverSlackAnswer(
      {
        taskId: 'task-2',
        edit: async value => {
          edits.push(value)
        },
        post: async value => {
          posts.push(value)
          if (!value.startsWith('⚠️')) throw slackError('ratelimited')
        },
        uploadSnippet: vi.fn(),
        onApiError: () => undefined,
      },
      text
    )

    expect(result).toBe('error')
    expect(edits).toEqual([edits[0]])
    expect(edits[0]?.startsWith('⚠️')).toBe(false)
    expect(edits[0]?.length).toBeLessThanOrEqual(12_000)
    expect(posts.at(-1)).toBe(TRY_AGAIN)
    expect([edits[0], ...posts.filter(value => !value.startsWith('⚠️'))].join('')).toBe(text)
  })

  it('returns error when a later post throws slack_post_failed and keeps the first chunk', async () => {
    const edits: string[] = []
    const posts: string[] = []
    const text = `${'review '.repeat(3_800)}end`
    const result = await deliverSlackAnswer(
      {
        taskId: 'task-missing-ts',
        edit: async value => {
          edits.push(value)
        },
        post: async value => {
          posts.push(value)
          if (value.startsWith('⚠️')) return
          throw new Error('slack_post_failed')
        },
        uploadSnippet: vi.fn(),
        onApiError: () => undefined,
      },
      text
    )

    const delivered = [edits[0], ...posts.filter(value => !value.startsWith('⚠️'))].join('')
    expect(result).toBe('error')
    expect(edits).toEqual([edits[0]])
    expect(edits[0]).not.toContain("couldn't finish")
    expect(posts.at(-1)).toBe(TRY_AGAIN)
    expect(text.startsWith(delivered)).toBe(true)
    expect(delivered.length).toBeGreaterThan(0)
    expect(delivered.length).toBeLessThan(text.length)
  })

  it('uploads an over-limit fence and does not post the fence', async () => {
    const fence = '```\n' + 'x'.repeat(13_000) + '\n```'
    const posts: string[] = []
    const uploadSnippet = vi.fn(async () => undefined)
    const result = await deliverSlackAnswer(
      {
        taskId: 'task-fence',
        edit: async () => undefined,
        post: async value => {
          posts.push(value)
        },
        uploadSnippet,
        onApiError: () => undefined,
      },
      `Intro\n\n${fence}`
    )

    expect(result).toBe('delivered')
    expect(uploadSnippet).toHaveBeenCalledTimes(1)
    expect(uploadSnippet.mock.calls[0]?.[1]).toBe(fence)
    expect(posts.join('\n')).not.toContain(fence)
    expect(posts.join('\n')).not.toContain('x'.repeat(100))
  })

  it('edits a short placeholder and uploads the fence when the answer opens with an oversize fence', async () => {
    const fence = '```\n' + 'x'.repeat(12_992) + '\n```'
    expect(fence.length).toBe(13_000)
    const edit = vi.fn(async (_text: string) => undefined)
    const post = vi.fn(async (_text: string) => undefined)
    const uploadSnippet = vi.fn(async (_filename: string, _text: string) => undefined)
    const result = await deliverSlackAnswer(
      { taskId: 'task-fence-first', edit, post, uploadSnippet, onApiError: () => undefined },
      `${fence}\n\nAfter the code.`
    )

    expect(result).toBe('delivered')
    expect(edit).toHaveBeenCalledTimes(1)
    expect(edit.mock.calls[0]?.[0].length).toBeLessThanOrEqual(4000)
    expect(edit.mock.calls[0]?.[0]).not.toContain('x'.repeat(20))
    expect(uploadSnippet).toHaveBeenCalledTimes(1)
    // The fence span ends after the line break that follows its closing marker.
    expect(uploadSnippet.mock.calls[0]).toEqual(['reply-part-1.txt', `${fence}\n`])
    expect(post.mock.calls.map(call => call[0]).join('\n')).not.toContain('x'.repeat(20))
  })

  it('recovers the acknowledgement with a pointer edit when the first edit fails and the posts succeed', async () => {
    const text = `${'review '.repeat(2_000)}end`
    const events: string[] = []
    const edits: string[] = []
    const posts: string[] = []
    const apiErrors: string[] = []
    let editCalls = 0
    const result = await deliverSlackAnswer(
      {
        taskId: 'task-recovery',
        edit: async value => {
          editCalls += 1
          events.push('edit')
          edits.push(value)
          if (editCalls === 1) throw slackError('msg_too_long')
        },
        post: async value => {
          events.push('post')
          posts.push(value)
        },
        uploadSnippet: vi.fn(),
        onApiError: (_err, op) => {
          apiErrors.push(op)
        },
      },
      text
    )

    expect(result).toBe('delivered')
    expect(edits).toHaveLength(2)
    const acknowledgement = edits[0]!
    expect(acknowledgement.length).toBeGreaterThan(0)
    expect(acknowledgement.length).toBeLessThanOrEqual(12_000)
    expect(edits).toEqual([acknowledgement, 'The answer is in the following message.'])
    expect(posts[0]).toBe(acknowledgement)
    expect(posts.join('')).toBe(text)
    // Liveness: the posts ran between the failed edit and the pointer edit.
    expect(events).toEqual(['edit', ...posts.map(() => 'post'), 'edit'])
    expect(apiErrors).toEqual(['chat.update'])
  })

  it.each(['message_not_found', 'cant_update_message'])(
    'returns delivered when the acknowledgement edit and the pointer edit fail with %s and every piece was posted',
    async code => {
      const text = `${'review '.repeat(2_000)}end`
      const edit = vi.fn(async (_text: string) => {
        throw slackPlatformError(code)
      })
      const posts: string[] = []
      const post = vi.fn(async (value: string) => {
        posts.push(value)
      })
      const uploadSnippet = vi.fn(async (_f: string, _t: string) => undefined)
      const onApiError = vi.fn((_err: unknown, _op: string) => undefined)

      const result = await deliverSlackAnswer(
        { taskId: 'task-pointer', edit, post, uploadSnippet, onApiError },
        text
      )

      const acknowledgement = edit.mock.calls[0]?.[0] ?? ''
      // Witnesses: every piece was posted, then the pointer edit was attempted
      // and no further edit was made; both edit failures were reported.
      expect(acknowledgement.length).toBeGreaterThan(0)
      expect(posts.length).toBeGreaterThanOrEqual(2)
      expect(posts.join('')).toBe(text)
      expect(edit.mock.calls.map(call => call[0])).toEqual([
        acknowledgement,
        'The answer is in the following message.',
      ])
      expect(onApiError.mock.calls.map(call => call[1])).toEqual(['chat.update', 'chat.update'])
      expect(posts.some(value => value.startsWith('⚠️'))).toBe(false)
      expect(uploadSnippet).not.toHaveBeenCalled() // witness: the posts above
      expect(result).toBe('delivered')
    }
  )

  it('returns delivered when the placeholder edit and the pointer edit fail and the fence was uploaded', async () => {
    const fence = '```\n' + 'x'.repeat(12_992) + '\n```'
    const edit = vi.fn(async (_text: string) => {
      throw slackPlatformError('message_not_found')
    })
    const post = vi.fn(async (_text: string) => undefined)
    const uploadSnippet = vi.fn(async (_filename: string, _text: string) => undefined)
    const onApiError = vi.fn((_err: unknown, _op: string) => undefined)

    const result = await deliverSlackAnswer(
      { taskId: 'task-fence-pointer', edit, post, uploadSnippet, onApiError },
      `${fence}\n\nAfter the code.`
    )

    const placeholder = edit.mock.calls[0]?.[0] ?? ''
    const posts = post.mock.calls.map(call => call[0])
    // Witnesses: the fence was uploaded, the trailing text was posted, then the
    // pointer edit was attempted and no further edit was made.
    expect(placeholder.length).toBeGreaterThan(0)
    expect(uploadSnippet.mock.calls).toEqual([['reply-part-1.txt', `${fence}\n`]])
    expect(posts.join('')).toContain('After the code.')
    expect(edit.mock.calls.map(call => call[0])).toEqual([
      placeholder,
      'The answer is in the following message.',
    ])
    expect(onApiError.mock.calls.map(call => call[1])).toEqual(['chat.update', 'chat.update'])
    expect(posts).not.toContain(placeholder)
    expect(posts.some(value => value.startsWith('⚠️'))).toBe(false)
    expect(result).toBe('delivered')
  })

  it('posts a mention in a later piece inert', async () => {
    const edits: string[] = []
    const posts: string[] = []
    const text = `${'review '.repeat(2_000)}<!here> end`
    const result = await deliverSlackAnswer(
      {
        taskId: 'task-escape',
        edit: async value => {
          edits.push(value)
        },
        post: async value => {
          posts.push(value)
        },
        uploadSnippet: vi.fn(),
        onApiError: () => undefined,
      },
      text
    )

    expect(result).toBe('delivered')
    // Liveness: the mention is in a follow-up post, not in the edited first chunk.
    expect(posts.length).toBeGreaterThan(0)
    expect(edits[0]).not.toContain('here')
    expect(posts.some(value => value.includes('<⁠!here>'))).toBe(true)
    expect(posts.some(value => value.includes('<!here>'))).toBe(false)
  })

  it('uploads the raw fence and writes the text before it as it is', async () => {
    const fence = '```\nif (a < b && c > d) {\n' + 'x'.repeat(13_000) + '\n}\n```'
    const edits: string[] = []
    const uploadSnippet = vi.fn(async (_filename: string, _text: string) => undefined)
    const result = await deliverSlackAnswer(
      {
        taskId: 'task-raw-fence',
        edit: async value => {
          edits.push(value)
        },
        post: async () => undefined,
        uploadSnippet,
        onApiError: () => undefined,
      },
      `x < y\n\n${fence}`
    )

    expect(result).toBe('delivered')
    // Liveness: the snippet was uploaded once, and the fence holds signs a plain text escapes.
    expect(uploadSnippet).toHaveBeenCalledTimes(1)
    expect(fence).toMatch(/[&<>]/)
    const uploaded = uploadSnippet.mock.calls[0]?.[1] ?? ''
    expect(Buffer.from(uploaded, 'utf8').equals(Buffer.from(fence, 'utf8'))).toBe(true)
    expect(edits[0]).toContain('x < y')
  })

  it('reports the failure reason to the log callback and keeps it out of the chat', async () => {
    const answer = 'A short answer that fits in one piece.'
    const refusal = new Error('upstream said <!here> & more')
    const edits: string[] = []
    const posts: string[] = []
    const onApiError = vi.fn((_err: unknown, _op: string) => undefined)
    const result = await deliverSlackAnswer(
      {
        taskId: 'task-reason',
        edit: async value => {
          edits.push(value)
          if (edits.length === 1) throw refusal
        },
        post: async value => {
          posts.push(value)
          throw slackPlatformError('internal_error')
        },
        uploadSnippet: vi.fn(),
        onApiError,
      },
      answer
    )

    expect(edits).toEqual([answer, TRY_AGAIN])
    expect(posts).toEqual([answer])
    expect(onApiError.mock.calls[0]).toEqual([refusal, 'chat.update'])
    expect(result).toBe('error')
  })

  it('passes each piece as Markdown with its plain text, and the fixed texts alone', async () => {
    const text = `${'review '.repeat(2_000)}end`
    const edit = vi.fn(async (_content: string, _fallbackText?: string) => undefined)
    const post = vi.fn(async (content: string, _fallbackText?: string) => {
      if (content !== TRY_AGAIN) throw slackError('ratelimited')
    })

    const outcome = await deliverSlackAnswerOutcome(
      { taskId: 'task-arguments', edit, post, uploadSnippet: vi.fn(), onApiError: () => undefined },
      text
    )

    const [markdown, plain] = edit.mock.calls[0] ?? []
    expect(markdown?.length).toBeGreaterThan(4_000)
    expect(plain?.length).toBe(4_000)
    expect(markdown?.startsWith(plain ?? 'missing')).toBe(true)
    expect(post.mock.calls[0]).toHaveLength(2)
    expect(post.mock.calls.at(-1)).toEqual([TRY_AGAIN])
    expect(outcome).toEqual({ result: 'error', posted: true })
  })

  it('counts a status message that only says the answer follows as nothing posted', async () => {
    const fence = '```\n' + 'x'.repeat(12_992) + '\n```'
    const edit = vi.fn(async (_content: string) => undefined)
    const post = vi.fn(async (_content: string) => {
      throw slackPlatformError('internal_error')
    })
    const uploadSnippet = vi.fn(async () => {
      throw slackPlatformError('internal_error')
    })

    const outcome = await deliverSlackAnswerOutcome(
      { taskId: 'task-placeholder', edit, post, uploadSnippet, onApiError: () => undefined },
      fence
    )

    // Witnesses: the placeholder was written, the upload and the error text were refused.
    expect(edit).toHaveBeenCalledTimes(1)
    expect(uploadSnippet).toHaveBeenCalledTimes(1)
    expect(post.mock.calls).toEqual([[TRY_AGAIN]])
    expect(outcome).toEqual({ result: 'error', posted: false })
  })
})
