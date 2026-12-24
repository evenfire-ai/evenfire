import type { ChatMessage } from '../core/types'
import type { Workspace } from '../workspace/service'

export const HELPER_PROMPT_STATEMENTS = [
  'Do the assigned task, and only that.',
  'You cannot start helpers, start workflows, or change schedules.',
  'Make every call your task needs, even when a tool says it requires approval: the approval system decides what runs. Say what you could not do.',
  'Your final message is handed back to the agent as data.',
] as const

/**
 * The helper's prompt identity: the operator's identity files plus the fixed
 * statements. It reads the identity files only; `assembleSystemPrompt` also
 * folds in the daily logs, so it is never called here.
 */
export async function loadHelperIdentity(workspace: Workspace | undefined): Promise<string> {
  const parts: string[] = []
  if (workspace) {
    const files = await workspace.readIdentityFiles()
    for (const { content } of [files.identity, files.soul, files.agents, files.user]) {
      if (content.trim().length > 0) parts.push(content.trim())
    }
  }
  parts.push(HELPER_PROMPT_STATEMENTS.join('\n'))
  return parts.join('\n\n')
}

export function helperTaskMessages(task: string, context: string): ChatMessage[] {
  return [{ role: 'user', content: context.length > 0 ? `${task}\n\nContext:\n${context}` : task }]
}
