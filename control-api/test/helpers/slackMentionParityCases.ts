/**
 * One table of Slack mention cases (C6 S15, rows R5, R8, R14, R26), run against
 * control-api's `slackMentionParser.ts` and, by the parity check, against the
 * reader's `slackMention.ts`. Plain data with no imports, so either package can
 * load it.
 *
 * - `text` is the event's own `text` field: a forward or a shared message keeps
 *   the forwarded text in `attachments`, outside it (R8).
 * - `mentionsBot`: whether `text` mentions `botUserId` in any position.
 * - `mentionedIds`: the distinct user ids mentioned, in order of first
 *   appearance; `<!here>`, `<!channel>` and subteams are not user mentions.
 */
export type SlackMentionParityCase = {
  name: string
  rows: string[]
  botUserId: string
  text: string
  mentionsBot: boolean
  mentionedIds: string[]
}

export const SLACK_MENTION_BOT_A = 'U0BOTA00001'
export const SLACK_MENTION_BOT_B = 'U0BOTB00002'
export const SLACK_MENTION_PERSON = 'U0PERSON001'

export const SLACK_MENTION_PARITY_CASES: readonly SlackMentionParityCase[] = [
  {
    name: 'mention at the start',
    rows: ['R5'],
    botUserId: 'U0BOTA00001',
    text: '<@U0BOTA00001> please summarise the report',
    mentionsBot: true,
    mentionedIds: ['U0BOTA00001'],
  },
  {
    name: 'mention in the middle',
    rows: ['R5'],
    botUserId: 'U0BOTA00001',
    text: 'could <@U0BOTA00001> summarise the report',
    mentionsBot: true,
    mentionedIds: ['U0BOTA00001'],
  },
  {
    name: 'mention followed by punctuation',
    rows: ['R5'],
    botUserId: 'U0BOTA00001',
    text: 'thanks <@U0BOTA00001>, and the totals?',
    mentionsBot: true,
    mentionedIds: ['U0BOTA00001'],
  },
  {
    name: 'mention with a label',
    rows: ['R5'],
    botUserId: 'U0BOTA00001',
    text: 'ask <@U0BOTA00001|fixture-bot> about it',
    mentionsBot: true,
    mentionedIds: ['U0BOTA00001'],
  },
  {
    name: 'mention at the end',
    rows: ['R5'],
    botUserId: 'U0BOTA00001',
    text: 'what do you think <@U0BOTA00001>',
    mentionsBot: true,
    mentionedIds: ['U0BOTA00001'],
  },
  {
    name: 'a longer id that begins with the bot id is another user',
    rows: ['R5'],
    botUserId: 'U0BOTA00001',
    text: 'hello <@U0BOTA000011>',
    mentionsBot: false,
    mentionedIds: ['U0BOTA000011'],
  },
  {
    name: 'an unclosed label is no mention',
    rows: ['R5'],
    botUserId: 'U0BOTA00001',
    text: 'hello <@U0BOTA00001|fixture-bot',
    mentionsBot: false,
    mentionedIds: [],
  },
  {
    name: 'forward: the forwarded mention is in attachments, the own text is a comment',
    rows: ['R8'],
    botUserId: 'U0BOTA00001',
    text: 'see this',
    mentionsBot: false,
    mentionedIds: [],
  },
  {
    name: 'forward without a comment: empty own text',
    rows: ['R8'],
    botUserId: 'U0BOTA00001',
    text: '',
    mentionsBot: false,
    mentionedIds: [],
  },
  {
    name: 'the bot name as plain text is no mention',
    rows: ['R8'],
    botUserId: 'U0BOTA00001',
    text: 'fixture-bot said the totals were wrong',
    mentionsBot: false,
    mentionedIds: [],
  },
  {
    name: 'a person named',
    rows: ['R14'],
    botUserId: 'U0BOTA00001',
    text: 'what does <@U0PERSON001> think',
    mentionsBot: false,
    mentionedIds: ['U0PERSON001'],
  },
  {
    name: '@here is not a user mention',
    rows: ['R14'],
    botUserId: 'U0BOTA00001',
    text: '<!here> the totals are in',
    mentionsBot: false,
    mentionedIds: [],
  },
  {
    name: '@channel is not a user mention',
    rows: ['R14'],
    botUserId: 'U0BOTA00001',
    text: '<!channel> the totals are in',
    mentionsBot: false,
    mentionedIds: [],
  },
  {
    name: 'a user group is not a user mention',
    rows: ['R14'],
    botUserId: 'U0BOTA00001',
    text: '<!subteam^S0GROUP0001> please review',
    mentionsBot: false,
    mentionedIds: [],
  },
  {
    name: 'another bot named',
    rows: ['R26'],
    botUserId: 'U0BOTA00001',
    text: '<@U0BOTB00002> can you check this',
    mentionsBot: false,
    mentionedIds: ['U0BOTB00002'],
  },
  {
    name: 'both bots named, the other one first',
    rows: ['R26'],
    botUserId: 'U0BOTA00001',
    text: '<@U0BOTB00002> and <@U0BOTA00001> compare notes',
    mentionsBot: true,
    mentionedIds: ['U0BOTB00002', 'U0BOTA00001'],
  },
  {
    name: 'the same id twice is one id',
    rows: ['R26'],
    botUserId: 'U0BOTA00001',
    text: '<@U0BOTB00002> and again <@U0BOTB00002|other-bot>',
    mentionsBot: false,
    mentionedIds: ['U0BOTB00002'],
  },
  {
    name: 'a person and another bot',
    rows: ['R26'],
    botUserId: 'U0BOTA00001',
    text: '<@U0PERSON001> asked <@U0BOTB00002> already',
    mentionsBot: false,
    mentionedIds: ['U0PERSON001', 'U0BOTB00002'],
  },
]
