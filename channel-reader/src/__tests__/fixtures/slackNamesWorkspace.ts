/**
 * A Slack Web API for the tests about names. A test mocks `@slack/web-api` with
 * `namesWebClient`; this module must not import the adapter, which imports the
 * mocked package.
 */

export const WORKSPACE_ID = 'T0FIXTURE'
export const CHANNEL_ID = 'C0FIXTURE'
export const ROOT_TS = '1764500000.000000'

export function ts(index: number): string {
  return `${1764500000 + index}.000000`
}

type Call = { client: number; method: string; id: string }

/** Which client of a connection asks what: `SlackAdapter.connect` builds five, in this order. */
export const READ_CLIENT = 3
export const NAME_CLIENT = 4
export const CLIENTS_PER_CONNECTION = 5

const DEFAULT_SELF_USER_ID = 'U_BOT'

/** What the Slack stub answers, and every call it got. Reset it before each test. */
export const slackWorkspace = {
  built: 0,
  calls: [] as Call[],
  usersInfo: (async () => {
    throw new Error('users.info stub: no answer set by this test')
  }) as (id: string, client: number) => Promise<unknown>,
  channelsInfo: (async () => {
    throw new Error('conversations.info stub: no answer set by this test')
  }) as (id: string) => Promise<unknown>,
  /** The messages of the thread or channel, oldest first. */
  messages: [] as Record<string, unknown>[],
  /** The `user_id` of the next `auth.test` answer: the account the adapter posts as. */
  selfUserId: DEFAULT_SELF_USER_ID,
  reset(): void {
    this.selfUserId = DEFAULT_SELF_USER_ID
    this.built = 0
    this.calls = []
    this.messages = []
    this.usersInfo = async id => user(id)
    this.channelsInfo = async id => channel(id, `name-of-${id}`)
  },
  /** The ids one method was asked about by one client. */
  asked(method: 'users.info' | 'conversations.info', client?: number): string[] {
    return this.calls
      .filter(call => call.method === method && (client === undefined || call.client === client))
      .map(call => call.id)
  },
}

/** A `users.info` answer for a full member of the workspace; `displayName` null leaves the name out. */
export function user(
  id: string,
  displayName: string | null = `Name of ${id}`,
  flags: Record<string, unknown> = {}
) {
  return {
    ok: true,
    user: {
      id,
      team_id: WORKSPACE_ID,
      name: `handle-${id.toLowerCase()}`,
      deleted: false,
      is_bot: false,
      is_restricted: false,
      is_ultra_restricted: false,
      profile: { real_name: '', display_name: displayName ?? '' },
      ...flags,
    },
  }
}

export function channel(id: string, name: string, isPrivate = false) {
  return {
    ok: true,
    channel: {
      id,
      name,
      is_private: isPrivate,
      is_group: false,
      is_im: false,
      is_mpim: false,
    },
  }
}

/** The WebClient rejection of a Slack `{ ok: false, error }` answer. */
export function platformError(error: string): Error {
  return Object.assign(new Error(`An API error occurred: ${error}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error },
  })
}

export function namesWebClient() {
  const client = slackWorkspace.built % CLIENTS_PER_CONNECTION
  slackWorkspace.built += 1
  const called = (method: string, id: string) => slackWorkspace.calls.push({ client, method, id })
  const page = async () => ({ ok: true, messages: [...slackWorkspace.messages] })
  return {
    auth: {
      test: async () => ({
        ok: true,
        user: 'bot',
        user_id: slackWorkspace.selfUserId,
        team_id: WORKSPACE_ID,
      }),
    },
    conversations: {
      history: async () => ({ ok: true, messages: [...slackWorkspace.messages].reverse() }),
      replies: page,
      info: ({ channel: id }: { channel: string }) => {
        called('conversations.info', id)
        return slackWorkspace.channelsInfo(id)
      },
    },
    users: {
      info: ({ user: id }: { user: string }) => {
        called('users.info', id)
        return slackWorkspace.usersInfo(id, client)
      },
    },
    chat: {
      postMessage: async () => ({ ok: true, ts: '1764509999.000100' }),
      update: async () => ({ ok: true }),
      postEphemeral: async () => ({ ok: true }),
    },
    files: { info: async () => ({ ok: true, file: {} }), uploadV2: async () => ({ ok: true }) },
  }
}

/** The warn lines a name lookup logged, from a `console.warn` spy. */
export function nameWarnings(warn: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return warn.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes('slack_name_lookup_incomplete'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
}
