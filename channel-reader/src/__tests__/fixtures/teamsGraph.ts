// Messages of a Teams conversation with the shape and field set Microsoft Graph returns,
// taken from captures of a test tenant. Every id, name, text and URL part is synthetic.
// Not captured, and built here from the closest capture: a card that an app posted, and a
// message reference whose sender is a person.

export const TEAMS_GRAPH = {
  tenantId: '00000000-0000-4000-8000-0000000000a0',
  appId: '00000000-0000-4000-8000-0000000000b1',
  appName: 'Fixture Bot',
  otherAppId: '00000000-0000-4000-8000-0000000000b2',
  otherAppName: 'Fixture Other Bot',
  foreignAppId: '00000000-0000-4000-8000-0000000000b9',
  foreignAppName: 'Fixture Foreign App',
  senderId: '00000000-0000-4000-8000-0000000000c1',
  senderName: 'Fixture Sender',
  personId: '00000000-0000-4000-8000-0000000000c2',
  personName: 'Ana',
  guestId: '00000000-0000-4000-8000-0000000000c3',
  guestName: 'Fixture Guest',
  teamGroupId: '00000000-0000-4000-8000-0000000000d1',
  channelId: '19:fixture-channel@thread.tacv2',
  chatId: '19:meeting_fixture-group@thread.v2',
  threadRootId: '1700000000000',
  questionId: '1700000000100',
} as const

export type GraphJson = Record<string, unknown>

export const graphUser = (id: string, displayName: string): GraphJson => ({
  application: null,
  device: null,
  user: {
    '@odata.type': '#microsoft.graph.teamworkUserIdentity',
    id,
    displayName,
    userIdentityType: 'aadUser',
    tenantId: TEAMS_GRAPH.tenantId,
  },
})

export const graphApp = (id: string, displayName: string): GraphJson => ({
  device: null,
  user: null,
  application: {
    '@odata.type': '#microsoft.graph.teamworkApplicationIdentity',
    id,
    displayName,
    applicationIdentityType: 'bot',
  },
})

/** The creation time Graph gives a message: its id is the same moment in milliseconds. */
export const graphTime = (id: string): string => new Date(Number(id)).toISOString()

/** A message as Graph lists it. `html` is the body's content. */
export function graphMessage(
  id: string,
  from: GraphJson,
  html: string,
  overrides: GraphJson = {}
): GraphJson & { id: string } {
  return {
    replyToId: null,
    etag: id,
    messageType: 'message',
    createdDateTime: graphTime(id),
    lastModifiedDateTime: graphTime(id),
    lastEditedDateTime: null,
    deletedDateTime: null,
    subject: null,
    summary: null,
    chatId: null,
    importance: 'normal',
    locale: 'en-us',
    webUrl: null,
    policyViolation: null,
    eventDetail: null,
    from,
    body: { contentType: 'html', content: html },
    channelIdentity: { teamId: TEAMS_GRAPH.teamGroupId, channelId: TEAMS_GRAPH.channelId },
    attachments: [],
    mentions: [],
    reactions: [],
    ...overrides,
    id,
  }
}

/** "Somebody joined" and the like: no author, and a type this API version does not name. */
export const graphSystemMessage = (id: string): GraphJson & { id: string } =>
  graphMessage(id, {}, '<systemEventMessage/>', { messageType: 'unknownFutureValue', from: null })

export const graphDeletedMessage = (id: string, from: GraphJson): GraphJson & { id: string } =>
  graphMessage(id, from, '', { deletedDateTime: graphTime(id) })

/** What an entry of `mentions[]` names; the body refers to it as `<at id="…">name</at>`. */
export function graphMention(
  id: number,
  name: string,
  mentioned: { application: GraphJson } | { user: GraphJson } | { conversation: GraphJson }
): GraphJson {
  return {
    id,
    mentionText: name,
    mentioned: {
      application: null,
      device: null,
      user: null,
      conversation: null,
      tag: null,
      ...mentioned,
    },
  }
}

export const graphMentionedApp = (id: string, name: string): { application: GraphJson } => ({
  application: graphApp(id, name).application as GraphJson,
})

export const graphMentionedUser = (id: string, name: string): { user: GraphJson } => ({
  user: graphUser(id, name).user as GraphJson,
})

export const graphMentionedConversation = (
  name: string,
  conversationIdentityType: 'team' | 'channel' | 'chat'
): { conversation: GraphJson } => ({
  conversation: { id: TEAMS_GRAPH.teamGroupId, displayName: name, conversationIdentityType },
})

/** The attachment of a quote; the body refers to it as `<attachment id="…"></attachment>`. */
export function graphQuoteAttachment(
  messageId: string,
  sender: GraphJson,
  preview: string
): GraphJson {
  return {
    id: messageId,
    contentType: 'messageReference',
    contentUrl: null,
    content: JSON.stringify({ messageId, messagePreview: preview, messageSender: sender }),
    name: null,
    thumbnailUrl: null,
    teamsAppId: null,
  }
}

export const graphCardAttachment = (id: string): GraphJson => ({
  id,
  contentType: 'application/vnd.microsoft.card.adaptive',
  contentUrl: null,
  content: JSON.stringify({ type: 'AdaptiveCard', body: [] }),
  name: null,
  thumbnailUrl: null,
  teamsAppId: null,
})

/** One page of a list, newest first as Graph sends it. */
export function graphPage(messages: readonly GraphJson[], nextLink?: string): GraphJson {
  return {
    '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#messages',
    '@odata.count': messages.length,
    ...(nextLink === undefined ? {} : { '@odata.nextLink': nextLink }),
    value: messages,
  }
}

export const graphError = (code: string): GraphJson => ({
  error: {
    code,
    message: 'fixture error',
    innerError: {
      date: '2026-01-02T03:04:05',
      'request-id': 'fixture',
      'client-request-id': 'fixture',
    },
  },
})
