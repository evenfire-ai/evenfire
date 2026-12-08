import { expect, it, vi } from 'vitest'
import type { AgentChatMessage } from '../uiTypes'
import { ChatSemanticFailureOwner } from './chatSemanticFailures'

const attempts = vi.hoisted(() => vi.fn())
vi.mock('./chatMessageSemantics', async importOriginal => {
  const actual = await importOriginal<typeof import('./chatMessageSemantics')>()
  return {
    ...actual,
    buildChatMessageSemanticModel: (message: AgentChatMessage) => {
      if (
        (message.role === 'assistant' && message.content === 'fixture failing markdown') ||
        message.content === 'fixture failing plain'
      ) {
        attempts(message.content)
        throw new Error('fixture parse error')
      }
      return actual.buildChatMessageSemanticModel(message)
    },
  }
})

const message = (
  id: string,
  content: string,
  role: 'assistant' | 'user' = 'assistant'
): AgentChatMessage => ({ id, content, role, timestamp: 1 })

it('isolates a failed Markdown build, retains it across siblings, and retries changed source', () => {
  attempts.mockClear()
  const owner = new ChatSemanticFailureOwner(() => true)
  const initial = owner.stage([
    message('broken', 'fixture failing markdown'),
    message('good', 'working'),
  ])
  expect(initial.models.map(model => model.messageId)).toEqual(['good'])
  expect(initial.failures.get('broken')?.source).toBe('fixture failing markdown')
  expect(attempts).toHaveBeenCalledOnce()
  expect(owner.commit(initial)).toBe(true)
  const next = owner.stage([
    message('broken', 'fixture failing markdown'),
    message('good', 'working'),
    message('other', 'new'),
  ])
  expect(attempts).toHaveBeenCalledOnce()
  expect(next.models.map(model => model.messageId)).toEqual(['good', 'other'])
  expect(owner.commit(next)).toBe(true)
  const recovered = owner.stage([message('broken', 'fixed markdown')])
  expect(recovered.failures.size).toBe(0)
  expect(recovered.models.map(model => model.messageId)).toEqual(['broken'])
  expect(owner.commit(recovered)).toBe(true)
  expect(() => owner.stage([message('plain', 'fixture failing plain', 'user')])).toThrow(
    'fixture parse error'
  )
})

it('does not publish an uncommitted stale failure after a successor commits the same source', () => {
  const owner = new ChatSemanticFailureOwner(() => true)
  const abandoned = owner.stage([message('broken', 'fixture failing markdown')])
  const successor = owner.stage([message('broken', 'fixture failing markdown')])
  expect(owner.commit(successor)).toBe(true)
  expect(owner.commit(abandoned)).toBe(false)
  expect(owner.mayPresent(abandoned, 'broken', 'fixture failing markdown')).toBe(false)
  expect(owner.mayPresent(successor, 'broken', 'fixture failing markdown')).toBe(true)
})

it('retains a failed source through a temporary empty loading stage', () => {
  attempts.mockClear()
  const owner = new ChatSemanticFailureOwner(() => true)
  expect(owner.commit(owner.stage([message('broken', 'fixture failing markdown')]))).toBe(true)
  expect(attempts).toHaveBeenCalledOnce()
  expect(owner.commit(owner.stage([], true))).toBe(true)
  const restored = owner.stage([message('broken', 'fixture failing markdown')])
  expect(restored.failures.has('broken')).toBe(true)
  expect(attempts).toHaveBeenCalledOnce()
})

it('treats an intervening plain representation as a new revision', () => {
  attempts.mockClear()
  const owner = new ChatSemanticFailureOwner(() => true)
  expect(owner.commit(owner.stage([message('same', 'fixture failing markdown')]))).toBe(true)
  expect(owner.commit(owner.stage([message('same', 'fixture failing markdown', 'user')]))).toBe(
    true
  )
  const again = owner.stage([message('same', 'fixture failing markdown')])
  expect(again.failures.has('same')).toBe(true)
  expect(attempts).toHaveBeenCalledTimes(2)
})
