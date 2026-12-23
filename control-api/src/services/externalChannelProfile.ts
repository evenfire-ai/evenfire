import { pool } from '../db.js'
import { safeErrorLogMessage } from '../http/errorHandler.js'
import { rootLogger } from '../observability/logger.js'
import { readCommunicationChannelAccessMode } from './communicationChannelAccess.js'
import type { ChannelResource, ExternalChannelMedium } from './externalChannelMediumAdapters.js'
import { shownName } from './shownName.js'
import { botHandleForChannel } from './workflowApprovalMediumSlackVerificationService.js'
import { appNameForChannel } from './workflowApprovalMediumTeamsVerificationService.js'

const log = rootLogger.child({ module: 'external-channel-profile' })

/** The sender waits for the answer, and the name is not worth more than this. */
const PERSON_NAME_TIMEOUT_MS = 1_000

/** What the agent may know about the person who writes and the channel they write in. */
export type ExternalChannelProfile = {
  /** The person's Evenfire name. */
  personName?: string
  /** The name of the agent's app in Slack or Teams. */
  appName?: string
  /** `organization`: everyone who has the agent. `selected`: the people and teams of a list. */
  audience: 'organization' | 'selected'
}

function appNameOf(medium: ExternalChannelMedium, channel: ChannelResource): string | null {
  switch (medium) {
    case 'slack':
      return botHandleForChannel(channel)
    case 'teams':
      return appNameForChannel(channel)
    default: {
      const unhandled: never = medium
      throw new Error(`Unhandled external channel medium: ${String(unhandled)}`)
    }
  }
}

async function queryPersonName(userId: string): Promise<string | null> {
  const result = await pool.query(
    `SELECT p.display_name AS "displayName", u.name
       FROM users u
       LEFT JOIN profiles p ON p.user_id = u.id
      WHERE u.id = $1`,
    [userId]
  )
  const row = result.rows[0] as { displayName: string | null; name: string | null } | undefined
  return shownName(row?.displayName) ?? shownName(row?.name)
}

/** The person's shown name, or `null` with the reason in the log. Never throws, never logs a name. */
async function readPersonName(userId: string): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), PERSON_NAME_TIMEOUT_MS)
  })
  try {
    const outcome = await Promise.race([
      queryPersonName(userId).then(personName => ({ personName })),
      deadline,
    ])
    if (outcome === 'timeout') {
      log.warn({ userId, reason: 'timeout' }, 'channel profile sent without the person name')
      return null
    }
    if (outcome.personName === null) {
      log.info({ userId, reason: 'empty' }, 'channel profile sent without the person name')
    }
    return outcome.personName
  } catch (err) {
    // The sender is already admitted: a missing name must not refuse them.
    log.warn(
      { userId, reason: 'error', err: safeErrorLogMessage(err) },
      'channel profile sent without the person name'
    )
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The profile of an admitted sender and of the channel their access check read.
 * One database read, no cluster read.
 */
export async function buildExternalChannelProfile(params: {
  medium: ExternalChannelMedium
  channel: ChannelResource
  userId: string
}): Promise<ExternalChannelProfile> {
  const personName = await readPersonName(params.userId)
  const appName = shownName(appNameOf(params.medium, params.channel))
  const mode = readCommunicationChannelAccessMode(params.channel.spec)
  return {
    ...(personName === null ? {} : { personName }),
    ...(appName === null ? {} : { appName }),
    audience: mode === 'workspace' ? 'organization' : 'selected',
  }
}
