import { pool } from '../db.js'
import type { K8sGateway } from '../k8s.js'
import {
  type ChannelDirectoryQuery,
  channelDirectoryPage,
  compareByShownName,
} from './channelDirectoryPage.js'
import {
  type ChannelDirectoryMember,
  loadChannelDirectoryCandidates,
  selectChannelDirectoryMembers,
} from './channelDirectoryScope.js'
import { findActiveIdentityUser } from './externalChannelIdentityService.js'
import type { ExternalChannelMediumAdapter } from './externalChannelMediumAdapters.js'
import { shownName } from './shownName.js'
import {
  type OperationalMediumIdentityInput,
  findVerifiedOperationalMediumAccount,
} from './workflowApprovalMediumOperationalIdentityService.js'

/** Teams shown for one person; `moreTeams` says that the person is in more. */
const PERSON_TEAMS_MAX = 5

export type ChannelDirectoryPerson = {
  name: string | null
  teams: Array<string | null>
  moreTeams: boolean
  email?: string
}

export type ChannelDirectoryAnswer =
  | { list: 'people'; people: ChannelDirectoryPerson[]; nextCursor?: string }
  | { list: 'teams'; teams: Array<{ name: string | null }>; nextCursor?: string }

export type ChannelDirectoryResult =
  | { ok: true; answer: ChannelDirectoryAnswer }
  | { ok: false; status: 403; error: 'communication_channel_access_denied' }
  | { ok: false; status: 503; error: 'directory_too_large' }

const ACCESS_DENIED = {
  ok: false,
  status: 403,
  error: 'communication_channel_access_denied',
} as const

type ReadChannelDirectoryInput = {
  adapter: ExternalChannelMediumAdapter
  /** The provider identity of the person who asks. */
  identity: OperationalMediumIdentityInput
  /** The Evenfire user the sender check admitted for the turn that asks. */
  admittedUserId: string
  channel: { hostRef: string; namespace: string; name: string }
  query: ChannelDirectoryQuery
}

/**
 * The active link of the sender, read from the two places the sender check
 * reads, in its order. Nothing is written and no provider is asked: a link due
 * for its daily check counts as active until the sender check ends it.
 */
async function linkedUserId(
  adapter: ExternalChannelMediumAdapter,
  identity: OperationalMediumIdentityInput
): Promise<string | null> {
  const account = await findVerifiedOperationalMediumAccount(
    identity,
    undefined,
    adapter.accountRowKey,
    { channelBinding: 'identity-only' }
  )
  if (account) return account.userId
  const key = adapter.identityKey({
    providerWorkspaceId: identity.providerWorkspaceId ?? null,
    providerUserId: identity.providerUserId,
    providerDirectoryUserId: identity.providerDirectoryUserId ?? null,
  })
  return key ? findActiveIdentityUser(pool, adapter, key) : null
}

function peopleRows(members: readonly ChannelDirectoryMember[]) {
  return members.map(member => ({
    id: member.id,
    shownName: shownName(member.displayName) ?? shownName(member.name),
    email: member.email,
    teams: member.teams
      .map(team => ({ id: team.id, shownName: shownName(team.name) }))
      .sort(compareByShownName),
  }))
}

/** Each team that gives access to at least one person of the channel, once. */
function teamRows(members: readonly ChannelDirectoryMember[]) {
  const teams = new Map(members.flatMap(member => member.teams.map(team => [team.id, team.name])))
  return [...teams].map(([id, name]) => ({ id, shownName: shownName(name) }))
}

/**
 * One page of who can use a channel, for a person who can use it now. The
 * caller has already checked that the Host owns the channel. Every refusal is
 * the same answer, so it does not say which check failed. A failed cluster or
 * database read throws.
 */
export async function readChannelDirectory(
  input: ReadChannelDirectoryInput,
  deps: { gateway: K8sGateway }
): Promise<ChannelDirectoryResult> {
  const { adapter, channel, query } = input
  const userId = await linkedUserId(adapter, input.identity)
  if (userId === null || userId !== input.admittedUserId) return ACCESS_DENIED

  const providerScopeId = input.identity.providerWorkspaceId ?? null
  const accessible = await adapter.readAccessibleChannel({
    gateway: deps.gateway,
    userId,
    hostRef: channel.hostRef,
    channelName: channel.name,
    channelNamespace: channel.namespace,
    providerScopeId,
  })
  if (accessible === null) return ACCESS_DENIED

  const candidates = await loadChannelDirectoryCandidates(channel.hostRef)
  if (candidates === null) return { ok: false, status: 503, error: 'directory_too_large' }
  const members = selectChannelDirectoryMembers(
    accessible.spec,
    channel.hostRef,
    { medium: adapter.medium, providerScopeId },
    candidates
  )
  // Access can end between the check above and this read.
  if (!members.some(member => member.id === userId)) return ACCESS_DENIED

  const ref = `${channel.namespace}/${channel.name}`
  if (query.list === 'teams') {
    const { rows, ...next } = channelDirectoryPage(teamRows(members), ref, query)
    return {
      ok: true,
      answer: { list: 'teams', teams: rows.map(row => ({ name: row.shownName })), ...next },
    }
  }
  const { rows, ...next } = channelDirectoryPage(peopleRows(members), ref, query)
  return {
    ok: true,
    answer: {
      list: 'people',
      people: rows.map(row => ({
        name: row.shownName,
        teams: row.teams.slice(0, PERSON_TEAMS_MAX).map(team => team.shownName),
        moreTeams: row.teams.length > PERSON_TEAMS_MAX,
        ...(query.includeEmail ? { email: row.email } : {}),
      })),
      ...next,
    },
  }
}
