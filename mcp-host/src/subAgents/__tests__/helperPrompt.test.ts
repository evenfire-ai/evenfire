import { describe, expect, it, vi } from 'vitest'
import { identityFileReads } from '../../workspace/__tests__/identityFileReads'
import type { Workspace } from '../../workspace/service'
import { HELPER_PROMPT_STATEMENTS, helperTaskMessages, loadHelperIdentity } from '../helperPrompt'

function fakeWorkspace(files: { agents: string; daily: string }) {
  return {
    readIdentityFiles: vi.fn().mockResolvedValue(
      identityFileReads({
        identity: 'IDENTITY-TOKEN',
        soul: 'SOUL-TOKEN',
        agents: files.agents,
        user: 'USER-TOKEN',
      })
    ),
    readTodayLog: vi.fn().mockResolvedValue(files.daily),
    snapshotDailyLogs: vi.fn().mockResolvedValue(files.daily),
    assembleSystemPrompt: vi.fn().mockResolvedValue(`${files.agents}\n${files.daily}`),
  } as unknown as Workspace & { assembleSystemPrompt: ReturnType<typeof vi.fn> }
}

describe('helper identity', () => {
  it('identity holds AGENTS.md text and the four statements, never the daily log', async () => {
    const ws = fakeWorkspace({ agents: 'AGENTS-TOKEN-7f3', daily: 'DAILY-TOKEN-91a' })
    const p = await loadHelperIdentity(ws)
    expect(p).toContain('AGENTS-TOKEN-7f3')
    expect(p).toContain('IDENTITY-TOKEN')
    expect(p).toContain('SOUL-TOKEN')
    expect(p).toContain('USER-TOKEN')
    expect(HELPER_PROMPT_STATEMENTS).toHaveLength(4)
    for (const s of HELPER_PROMPT_STATEMENTS) expect(p).toContain(s)
    expect(p).not.toContain('DAILY-TOKEN-91a')
    expect(ws.assembleSystemPrompt).not.toHaveBeenCalled()
  })

  it('without a workspace the identity is the four statements', async () => {
    expect(await loadHelperIdentity(undefined)).toBe(HELPER_PROMPT_STATEMENTS.join('\n'))
  })

  it('the statements are the exact spec copy', () => {
    expect([...HELPER_PROMPT_STATEMENTS]).toEqual([
      'Do the assigned task, and only that.',
      'You cannot start helpers, start workflows, or change schedules.',
      'Make every call your task needs, even when a tool says it requires approval: the approval system decides what runs. Say what you could not do.',
      'Your final message is handed back to the agent as data.',
    ])
  })
})

describe('helper prompt and approval-gated tools', () => {
  it('never tells a helper to skip a call because its tool says it needs approval', () => {
    // shell_exec and http_request describe themselves as "requires approval before
    // execution". A helper told that such a call "may not run" skipped it without
    // trying, even in allow_all; the approval system, not the helper, decides.
    const prompt = HELPER_PROMPT_STATEMENTS.join('\n')
    expect(prompt).not.toMatch(/may not run/i)
    expect(prompt).toContain('even when a tool says it requires approval')
    expect(prompt).toContain('the approval system decides what runs')
  })
})

describe('helperTaskMessages', () => {
  it('returns one user message with the task alone when the context is empty', () => {
    expect(helperTaskMessages('do it', '')).toEqual([{ role: 'user', content: 'do it' }])
  })
  it('appends the context block when it is non-empty', () => {
    expect(helperTaskMessages('do it', 'ctx')).toEqual([
      { role: 'user', content: 'do it\n\nContext:\nctx' },
    ])
  })
})
