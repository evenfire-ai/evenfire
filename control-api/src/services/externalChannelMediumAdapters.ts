import type { K8sGateway } from '../k8s.js'
import type { CommunicationChannelAccessWithChannel } from './communicationChannelAccess.js'
import { lookupSlackSenderEmail } from './externalChannelIdentityService.js'
import { lookupTeamsMemberEmail } from './teamsMemberLookup.js'
import {
  readSlackCommunicationChannelAccess,
  removeSlackAssociations,
} from './workflowApprovalMediumSlackVerificationService.js'
import {
  readTeamsCommunicationChannelAccess,
  removeTeamsAssociations,
} from './workflowApprovalMediumTeamsVerificationService.js'

/** The neutral identity key `(medium, providerScopeId, providerAccountId)`. */
export type ExternalChannelIdentityKey = {
  providerScopeId: string
  providerAccountId: string
}

export type ExternalChannelMedium = 'slack' | 'teams'

/** The provider inputs the identity key and the account row key are built from. */
export type ExternalChannelIdentityInput = {
  providerWorkspaceId: string | null
  providerUserId: string
  providerDirectoryUserId?: string | null
}

export type ExternalChannelAccountRowKey = {
  column: 'provider_user_id' | 'provider_directory_user_id'
  value(input: ExternalChannelIdentityInput): string | null
}

export type ExternalChannelChannelAccessParams = {
  gateway: K8sGateway
  userId: string
  hostRef: string
  channelName: string
  channelNamespace: string
  /** The workspace or tenant the message or the button came from. */
  providerScopeId: string | null
}

/** The parts of a CommunicationChannel the shared external-channel functions use. */
export type ChannelResource = {
  metadata?: {
    annotations?: Record<string, string>
    name?: string
    namespace?: string
  }
  spec?: {
    access?: unknown
    credentialsSecretRef?: { name?: string }
    hostRef?: unknown
    slack?: unknown
    slackSettings?: unknown
    teams?: unknown
    teamsSettings?: unknown
  }
}

/** The inputs of member 5 (`lookupSenderEmail`). */
export type ExternalChannelLookupContext = {
  gateway: K8sGateway
  channelNamespace: string
  channelName: string
  communicationChannelRef: string
  hostRef: string
  providerWorkspaceId: string | null
  providerUserId: string
  /** Teams: the sender's Entra object id (`from.aadObjectId`). */
  providerDirectoryUserId?: string | null
  /** Teams: the conversation id. */
  providerChannelId?: string | null
  /** Teams: the activity's service URL (address). */
  serviceUrl?: string | null
}

export type ExternalChannelLookupOutcome =
  /** `retryAfterSeconds`: the wait the provider asked for, when it named one. */
  | { kind: 'failed'; retryAfterSeconds?: number | null }
  | { kind: 'permission_missing' }
  | { kind: 'refused_unremembered' }
  | { kind: 'refused_remembered' }
  | { kind: 'email'; email: string }

export type ExternalChannelRemoveChannelAssociationsParams = {
  gateway: K8sGateway
  userId: string
  providerUserId: string
  providerWorkspaceId: string | null
  providerChannelId: string
}

/**
 * The medium adapter: the eight provider-specific members the shared
 * external-channel functions take instead of hard-coding Slack.
 */
export type ExternalChannelMediumAdapter = {
  medium: ExternalChannelMedium
  identityKey(input: ExternalChannelIdentityInput): ExternalChannelIdentityKey | null
  accountRowKey: ExternalChannelAccountRowKey
  /**
   * Reads the channel once and says whether the person may talk to its agent.
   * A yes carries that channel. The refusal is `null` when the channel is
   * missing or serves another medium or Host. Every other read error propagates.
   */
  readChannelAccess(
    params: ExternalChannelChannelAccessParams
  ): Promise<CommunicationChannelAccessWithChannel<ChannelResource>>
  lookupSenderEmail(ctx: ExternalChannelLookupContext): Promise<ExternalChannelLookupOutcome>
  removeChannelAssociations(params: ExternalChannelRemoveChannelAssociationsParams): Promise<void>
  claimsReflessBindingsByRow: boolean
  directRefDecisionByRow: boolean
}

function trimmed(value: string | null | undefined): string {
  return value?.trim() || ''
}

export const slackChannelMediumAdapter: ExternalChannelMediumAdapter = {
  medium: 'slack',
  identityKey(input) {
    const scopeId = trimmed(input.providerWorkspaceId)
    if (!scopeId) return null
    return {
      providerScopeId: scopeId,
      providerAccountId: input.providerUserId,
    }
  },
  accountRowKey: {
    column: 'provider_user_id',
    value(input) {
      return input.providerUserId
    },
  },
  readChannelAccess(params) {
    return readSlackCommunicationChannelAccess(params)
  },
  async lookupSenderEmail(ctx) {
    const scopeId = trimmed(ctx.providerWorkspaceId)
    // A message without a workspace has no key and was refused before the
    // base lookup; no provider call can turn it into an email match.
    if (!scopeId) return { kind: 'refused_unremembered' }
    const outcome = await lookupSlackSenderEmail(
      ctx.gateway,
      {
        hostRef: ctx.hostRef,
        namespace: ctx.channelNamespace,
        name: ctx.channelName,
        ref: ctx.communicationChannelRef,
      },
      ctx.providerUserId,
      scopeId,
      null
    )
    switch (outcome.kind) {
      case 'failed':
        return { kind: 'failed', retryAfterSeconds: outcome.retryAfterSeconds }
      case 'permission_missing':
        return { kind: 'permission_missing' }
      case 'workspace_mismatch':
        return { kind: 'refused_unremembered' }
      case 'sender_not_found':
      case 'external_team':
      case 'not_email_linkable':
      case 'no_email':
        return { kind: 'refused_remembered' }
      case 'email':
        return { kind: 'email', email: outcome.email }
      default: {
        const unhandled: never = outcome
        throw new Error(
          `Unhandled Slack sender lookup outcome: ${(unhandled as { kind: string }).kind}`
        )
      }
    }
  },
  removeChannelAssociations(params) {
    return removeSlackAssociations(params)
  },
  claimsReflessBindingsByRow: true,
  directRefDecisionByRow: true,
}

export const teamsChannelMediumAdapter: ExternalChannelMediumAdapter = {
  medium: 'teams',
  identityKey(input) {
    const scopeId = trimmed(input.providerWorkspaceId)
    const objectId = trimmed(input.providerDirectoryUserId).toLowerCase()
    if (!scopeId || !objectId) return null
    return {
      providerScopeId: scopeId,
      providerAccountId: objectId,
    }
  },
  accountRowKey: {
    column: 'provider_directory_user_id',
    value(input) {
      const objectId = trimmed(input.providerDirectoryUserId).toLowerCase()
      return objectId || null
    },
  },
  readChannelAccess(params) {
    return readTeamsCommunicationChannelAccess(params)
  },
  lookupSenderEmail(ctx) {
    return lookupTeamsMemberEmail(ctx)
  },
  removeChannelAssociations(params) {
    return removeTeamsAssociations(params)
  },
  claimsReflessBindingsByRow: false,
  directRefDecisionByRow: false,
}

export function externalChannelMediumAdapterFor(
  medium: string | null | undefined
): ExternalChannelMediumAdapter | null {
  if (medium === 'slack') return slackChannelMediumAdapter
  if (medium === 'teams') return teamsChannelMediumAdapter
  return null
}
