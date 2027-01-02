import type { LoginResult, SessionMe } from '../src/types.js'
import { sessionUuid, testSessionToken } from './sessionTokens.js'

/** Its `id` is the user that `testSessionToken` puts in the token of the same `userId`. */
export function testSessionMe({ id = 'user-a', ...rest }: Partial<SessionMe> = {}): SessionMe {
  return {
    id: sessionUuid(id),
    email: 'user-a@example.test',
    name: 'User A',
    picture: null,
    teamId: 'team-a',
    teamName: 'Team A',
    role: 'member',
    ...rest,
  }
}

export function testLoginResult(
  token = testSessionToken('synthetic-session-a'),
  me: SessionMe = testSessionMe()
): LoginResult {
  return { token, me }
}

export function testTeamSwitchResult(
  teamId: string,
  token = testSessionToken(`session-${teamId}`)
) {
  return {
    token,
    team: { id: teamId, name: teamId, role: 'member' as const },
  }
}
