import type { Task } from '../queue/types'
import { type SessionKey, sessionChannelIdFor } from './types'

/**
 * Deterministic session identity for cron-fired tasks.
 * Origin-backed jobs carry their origin's sender, channel tuple and
 * `providerTarget`, so they derive their origin's session channel id;
 * origin-less jobs isolate per cronJobId.
 */
export function resolveCronTaskSessionKey(task: Task): SessionKey {
  const msg = task.sourceMessage
  if (msg) {
    return {
      userId: msg.sender,
      channelType: msg.channelType,
      // The job shares its origin's top-level chat session because the cron
      // message carries the origin's `providerTarget` (and no
      // `providerIdentity`) and this calls the one session channel id
      // derivation the origin's chat key comes from. Enqueue, run, cancel and
      // release all use this one key.
      channelId: sessionChannelIdFor(msg.channelType, msg.channelId, msg.providerTarget),
      threadId: msg.threadId,
    }
  }

  return {
    userId: 'system',
    channelType: 'cron',
    // MessageQueue always provides cronJobId for cron tasks; fall back to the
    // always-unique task.id so an origin-less task without a cronJobId still
    // isolates instead of colliding on a shared 'unknown' session key.
    channelId: task.cronJobId ?? task.id,
    threadId: undefined,
  }
}
