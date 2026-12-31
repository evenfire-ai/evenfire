import { ControlApiError, controlApiRequest } from '../controlApiClient.js'
import { TeamAgentsResponse, TeamRole } from '../types.js'

/**
 * The caller, from the session token. The token also names a role, but that is
 * the role at sign-in and it decides nothing here: control-api checks the
 * caller on every request.
 */
type AuthContext = {
  userId: string
  email: string
  /** Empty for a session without a team; such a session has no team to change. */
  teamId: string
  sessionToken: string
}

/** control-api's refusal: the caller's current role, or membership, does not allow the request. */
function isRefusedByControlApi(error: unknown): boolean {
  return error instanceof ControlApiError && error.status === 403
}

/** User ids are UUIDs, which control-api and the database compare without regard to case. */
function isSelf(auth: Pick<AuthContext, 'userId'>, targetUserId: string): boolean {
  return targetUserId.trim().toLowerCase() === auth.userId.trim().toLowerCase()
}

/** The team with the role the caller holds in it now, read from the active membership. */
function readCurrentTeam(auth: Pick<AuthContext, 'userId' | 'teamId' | 'sessionToken'>) {
  return controlApiRequest<{ id: string; name: string; role: TeamRole }>(
    'GET',
    `/external/teams/${auth.teamId}/users/${auth.userId}/current`,
    { userSessionToken: auth.sessionToken }
  )
}

export async function getCurrentTeam(auth: AuthContext) {
  try {
    return await readCurrentTeam(auth)
  } catch (error) {
    // control-api answers an ended session on `/external/teams/*` with a bare 401, which
    // reaches the client as that 401, like a 503. A 403 means the caller is no longer a
    // live member of the token's team, so "no current team" is the answer.
    if (error instanceof ControlApiError && (error.status === 401 || error.status === 503)) {
      throw error
    }
    return null
  }
}

export async function createTeamForUser(
  auth: Pick<AuthContext, 'userId' | 'email' | 'sessionToken'>,
  name: string
) {
  const team = await controlApiRequest<{ id: string; name: string }>('POST', '/external/teams', {
    body: {
      userId: auth.userId,
      name,
    },
    userSessionToken: auth.sessionToken,
  })

  const { token } = await controlApiRequest<{ token: string }>(
    'POST',
    '/external/auth/session-token',
    {
      body: {
        userId: auth.userId,
        email: auth.email,
        teamId: team.id,
        role: 'admin',
      },
      userSessionToken: auth.sessionToken,
    }
  )

  return {
    team: {
      id: team.id,
      name: team.name,
      role: 'admin' as const,
    },
    token,
  }
}

export async function renameTeam(
  auth: Pick<AuthContext, 'userId' | 'teamId' | 'sessionToken'>,
  name: string
) {
  if (!auth.teamId) return { error: 'forbidden' as const }

  // control-api checks the caller's role on this route since v0.13.0. An upgrade rolls
  // this service out before control-api (docs/deploy/user-access-foundation-upgrade.md),
  // so it can run against v0.12.x, and this read covers that time. It is an additional
  // check: control-api still decides on the PUT. Remove it when upgrades from v0.12.x
  // are no longer supported.
  try {
    const current = await readCurrentTeam(auth)
    if (current?.role !== 'admin') return { error: 'forbidden' as const }
  } catch (error) {
    // 403 and 404 both mean that the caller has no active membership of this team.
    if (error instanceof ControlApiError && (error.status === 403 || error.status === 404)) {
      return { error: 'forbidden' as const }
    }
    throw error
  }

  let team: { id: string; name: string }
  try {
    team = await controlApiRequest<{ id: string; name: string }>(
      'PUT',
      `/external/teams/${auth.teamId}/name`,
      {
        body: { name },
        userSessionToken: auth.sessionToken,
      }
    )
  } catch (error) {
    if (error instanceof ControlApiError && (error.status === 401 || error.status === 503)) {
      throw error
    }
    if (isRefusedByControlApi(error)) return { error: 'forbidden' as const }
    return { error: 'not_found' as const }
  }

  return {
    team: {
      id: team.id,
      name: team.name,
    },
  }
}

export async function listMembers(teamId: string, sessionToken: string) {
  const result = await controlApiRequest<{ items: unknown[] }>(
    'GET',
    `/external/teams/${teamId}/members`,
    {
      userSessionToken: sessionToken,
    }
  )
  return result.items
}

export async function getTeamContexts(teamId: string, sessionToken: string) {
  return controlApiRequest<{ teamId: string; contextIds: string[] }>(
    'GET',
    `/external/teams/${teamId}/contexts`,
    {
      userSessionToken: sessionToken,
    }
  )
}

export async function getTeamAgents(teamId: string, sessionToken: string) {
  return controlApiRequest<TeamAgentsResponse>('GET', `/external/teams/${teamId}/agents`, {
    userSessionToken: sessionToken,
  })
}

export async function updateMemberRole(
  auth: AuthContext,
  targetUserId: string,
  newRole: TeamRole
): Promise<{ error?: 'forbidden' | 'not_found' | 'bad_request'; data?: unknown }> {
  if (!auth.teamId) return { error: 'forbidden' }
  if (isSelf(auth, targetUserId)) {
    return { error: 'bad_request' }
  }
  // Existence and visibility check only: any member of the team may read a role. The
  // PATCH below carries the change, and control-api checks the caller's role there.
  try {
    await controlApiRequest<{ role: TeamRole }>(
      'GET',
      `/external/teams/${auth.teamId}/members/${encodeURIComponent(targetUserId)}/role`,
      { userSessionToken: auth.sessionToken }
    )
  } catch (error) {
    if (error instanceof ControlApiError && (error.status === 401 || error.status === 503)) {
      throw error
    }
    if (isRefusedByControlApi(error)) return { error: 'forbidden' }
    return { error: 'not_found' }
  }
  try {
    const updated = await controlApiRequest<unknown>(
      'PATCH',
      `/external/teams/${auth.teamId}/members/${encodeURIComponent(targetUserId)}/role`,
      {
        body: {
          role: newRole,
        },
        userSessionToken: auth.sessionToken,
      }
    )
    return { data: updated }
  } catch (error) {
    if (isRefusedByControlApi(error)) return { error: 'forbidden' }
    throw error
  }
}

export async function inviteMember(auth: AuthContext, email: string, role: TeamRole) {
  if (!auth.teamId) return { error: 'forbidden' as const }

  try {
    const invited = await controlApiRequest<{ email: string; token: string }>(
      'POST',
      `/external/teams/${auth.teamId}/invitations`,
      {
        body: {
          email,
          role,
        },
        userSessionToken: auth.sessionToken,
      }
    )
    return { invited }
  } catch (error) {
    if (isRefusedByControlApi(error)) return { error: 'forbidden' as const }
    throw error
  }
}

export async function deleteMember(auth: AuthContext, userId: string) {
  if (!auth.teamId) return { error: 'forbidden' as const }
  if (!userId || isSelf(auth, userId)) {
    return { error: 'bad_request' as const }
  }

  let deleted: unknown
  try {
    deleted = await controlApiRequest<unknown>(
      'DELETE',
      `/external/teams/${auth.teamId}/members/${encodeURIComponent(userId)}`,
      {
        userSessionToken: auth.sessionToken,
      }
    )
  } catch (error) {
    if (error instanceof ControlApiError && (error.status === 401 || error.status === 503)) {
      throw error
    }
    if (isRefusedByControlApi(error)) return { error: 'forbidden' as const }
    return { error: 'not_found' as const }
  }
  return { deleted }
}
