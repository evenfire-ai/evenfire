import type { AgentChatMessage } from '../uiTypes'
import {
  type ChatMessageSemanticModel,
  buildChatMessageSemanticModel,
} from './chatMessageSemantics'
import { looksLikeJson } from './format'

type Failure = Readonly<{ messageId: string; source: string }>
export type ChatSemanticStage = Readonly<{
  owner: ChatSemanticFailureOwner
  revision: number
  models: readonly ChatMessageSemanticModel[]
  failures: ReadonlyMap<string, Failure>
  observed: ReadonlySet<string>
  preserveMissing: boolean
}>

/** Stores only committed Markdown build failures for one current conversation scope. */
export class ChatSemanticFailureOwner {
  private revision = 0
  private failures = new Map<string, Failure>()
  constructor(private readonly current: () => boolean) {}

  stage(messages: readonly AgentChatMessage[], preserveMissing = false): ChatSemanticStage {
    const failures = new Map<string, Failure>()
    const models: ChatMessageSemanticModel[] = []
    for (const message of messages) {
      const markdown =
        message.role === 'assistant' && !message.isError && !looksLikeJson(message.content)
      const old = this.current() ? this.failures.get(message.id) : undefined
      if (markdown && old?.source === message.content) {
        failures.set(message.id, old)
        continue
      }
      try {
        models.push(buildChatMessageSemanticModel(message))
      } catch (error) {
        if (!markdown) throw error
        failures.set(message.id, Object.freeze({ messageId: message.id, source: message.content }))
      }
    }
    return {
      owner: this,
      revision: this.revision,
      models,
      failures,
      observed: new Set(messages.map(message => message.id)),
      preserveMissing,
    }
  }

  commit(stage: ChatSemanticStage): boolean {
    if (stage.owner !== this || !this.current() || stage.revision !== this.revision) return false
    const next = new Map(stage.failures)
    if (stage.preserveMissing)
      for (const [messageId, failure] of this.failures)
        if (!stage.observed.has(messageId)) next.set(messageId, failure)
    this.failures = next
    this.revision += 1
    return true
  }

  mayPresent(stage: ChatSemanticStage, messageId: string, source: string): boolean {
    if (stage.owner !== this || !this.current() || stage.failures.get(messageId)?.source !== source)
      return false
    return (
      stage.revision === this.revision ||
      (stage.revision + 1 === this.revision &&
        this.failures.get(messageId) === stage.failures.get(messageId))
    )
  }
}
