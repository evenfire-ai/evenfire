/**
 * Slack mention parser cases as plain data, with no import from any service, so one
 * table can be run against every parser that reads Slack mentions. Each case gives the
 * text, the bot user id it is read for, and what a parser must answer:
 *
 * - `mentionedUserIds`: the distinct user ids the text mentions, in order of first
 *   appearance (`<@ID>` and `<@ID|label>`; `<!here>`, `<!channel>` and user groups are
 *   not user mentions);
 * - `mentionsBot`: the text mentions the bot in any position;
 * - `startsWithBotMention`: the text starts with the bot's mention, followed by
 *   whitespace or the end;
 * - `withoutLeadingBotMention`: the text with a leading mention of the bot removed,
 *   untrimmed; the text itself when it has none.
 */
export type SlackMentionCase = {
  name: string
  text: string
  botUserId: string
  mentionedUserIds: string[]
  mentionsBot: boolean
  startsWithBotMention: boolean
  withoutLeadingBotMention: string
}

const BOT = 'U0BOTA00001'
const OTHER_BOT = 'U0BOTB00002'
const PERSON = 'U0PERSON001'

export const SLACK_MENTION_CASES: SlackMentionCase[] = [
  {
    name: 'no mention',
    text: 'status please',
    botUserId: BOT,
    mentionedUserIds: [],
    mentionsBot: false,
    startsWithBotMention: false,
    withoutLeadingBotMention: 'status please',
  },
  {
    name: 'leading bot mention',
    text: `<@${BOT}> status please`,
    botUserId: BOT,
    mentionedUserIds: [BOT],
    mentionsBot: true,
    startsWithBotMention: true,
    withoutLeadingBotMention: ' status please',
  },
  {
    name: 'leading labelled bot mention',
    text: `<@${BOT}|fixture-bot> status please`,
    botUserId: BOT,
    mentionedUserIds: [BOT],
    mentionsBot: true,
    startsWithBotMention: true,
    withoutLeadingBotMention: ' status please',
  },
  {
    name: 'the bot mention alone',
    text: `<@${BOT}>`,
    botUserId: BOT,
    mentionedUserIds: [BOT],
    mentionsBot: true,
    startsWithBotMention: true,
    withoutLeadingBotMention: '',
  },
  {
    name: 'leading bot mention glued to a word',
    text: `<@${BOT}>status`,
    botUserId: BOT,
    mentionedUserIds: [BOT],
    mentionsBot: true,
    startsWithBotMention: false,
    withoutLeadingBotMention: 'status',
  },
  {
    name: 'bot mention in the middle',
    text: `status <@${BOT}> please`,
    botUserId: BOT,
    mentionedUserIds: [BOT],
    mentionsBot: true,
    startsWithBotMention: false,
    withoutLeadingBotMention: `status <@${BOT}> please`,
  },
  {
    name: 'bot mention at the end',
    text: `status please <@${BOT}>`,
    botUserId: BOT,
    mentionedUserIds: [BOT],
    mentionsBot: true,
    startsWithBotMention: false,
    withoutLeadingBotMention: `status please <@${BOT}>`,
  },
  {
    name: 'a person first, then the bot',
    text: `<@${PERSON}> <@${BOT}> hi`,
    botUserId: BOT,
    mentionedUserIds: [PERSON, BOT],
    mentionsBot: true,
    startsWithBotMention: false,
    withoutLeadingBotMention: `<@${PERSON}> <@${BOT}> hi`,
  },
  {
    name: 'two bots, this bot second',
    text: `<@${OTHER_BOT}> <@${BOT}> status`,
    botUserId: BOT,
    mentionedUserIds: [OTHER_BOT, BOT],
    mentionsBot: true,
    startsWithBotMention: false,
    withoutLeadingBotMention: `<@${OTHER_BOT}> <@${BOT}> status`,
  },
  {
    name: 'only another bot',
    text: `<@${OTHER_BOT}> status`,
    botUserId: BOT,
    mentionedUserIds: [OTHER_BOT],
    mentionsBot: false,
    startsWithBotMention: false,
    withoutLeadingBotMention: `<@${OTHER_BOT}> status`,
  },
  {
    name: 'a longer id that begins with the bot id is another user',
    text: `<@${BOT}9> status`,
    botUserId: BOT,
    mentionedUserIds: [`${BOT}9`],
    mentionsBot: false,
    startsWithBotMention: false,
    withoutLeadingBotMention: `<@${BOT}9> status`,
  },
  {
    name: 'the same bot twice is listed once',
    text: `<@${BOT}> and <@${BOT}|fixture-bot>`,
    botUserId: BOT,
    mentionedUserIds: [BOT],
    mentionsBot: true,
    startsWithBotMention: true,
    withoutLeadingBotMention: ` and <@${BOT}|fixture-bot>`,
  },
  {
    name: 'here, channel and a user group are not user mentions',
    text: '<!here> <!channel> <!subteam^S0GROUP0001|fixture-group> status',
    botUserId: BOT,
    mentionedUserIds: [],
    mentionsBot: false,
    startsWithBotMention: false,
    withoutLeadingBotMention: '<!here> <!channel> <!subteam^S0GROUP0001|fixture-group> status',
  },
  {
    name: 'an unclosed labelled mention is not a mention',
    text: `<@${BOT}|fixture-bot status`,
    botUserId: BOT,
    mentionedUserIds: [],
    mentionsBot: false,
    startsWithBotMention: false,
    withoutLeadingBotMention: `<@${BOT}|fixture-bot status`,
  },
  {
    name: 'a verify command after the bot mention',
    text: `<@${BOT}> verify 123456`,
    botUserId: BOT,
    mentionedUserIds: [BOT],
    mentionsBot: true,
    startsWithBotMention: true,
    withoutLeadingBotMention: ' verify 123456',
  },
]
