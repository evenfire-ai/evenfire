/**
 * The context read and its body with a name lookup that knows nobody, for the
 * tests that are about who is included and not about names.
 */
import {
  type SlackChannelContextV1,
  type SlackContextReadInput,
  type SlackContextReadResult,
  type SlackContextReadSources,
  type SlackContextSendersAnswer,
  type SlackContextWindow,
  buildSlackChannelContext,
  readSlackContext,
  slackContextIncluded,
} from '../../slackContextRead'
import { SlackDeliveryNames } from '../../slackNames'
import { noSlackNames } from './noSlackNames'

export function readUnnamedSlackContext(
  input: SlackContextReadInput,
  sources: SlackContextReadSources
): Promise<SlackContextReadResult> {
  return readSlackContext(input, sources, noSlackNames)
}

export function buildUnnamedSlackContext(
  scope: 'thread' | 'channel',
  window: SlackContextWindow,
  answer: SlackContextSendersAnswer | null,
  workspaceMembers: ReadonlySet<string>
): SlackChannelContextV1 {
  return buildSlackChannelContext(
    scope,
    slackContextIncluded(window, answer, workspaceMembers),
    new SlackDeliveryNames(
      [],
      { users: new Map(), userKinds: new Map(), channels: new Map(), selfUserId: null },
      'C0UNNAMED01'
    )
  )
}
