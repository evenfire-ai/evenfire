// Synthetic Teams activities and the reader's own builder outputs for the Team
// provider directory object id (X12). Every value is synthetic.
import {
  type ReaderDecisionCommand,
  type ReaderEnrollmentCommand,
  type ReaderMessageCommand,
  type ReaderTeamsFileConsentCommand,
  normalizeTeamsDecision,
  normalizeTeamsEnrollment,
  normalizeTeamsFileConsent,
  normalizeTeamsMessage,
} from '../../src/decisionHandler.js'

export const TEAMS_FIXTURE = {
  directoryUserId: 'A1B2C3D4-e5f6-4a7b-8C9D-0e1f2a3b4c5d',
  cardDirectoryUserId: '00000000-0000-4000-8000-0000000000c1',
  senderId: 'teams-user-fixture-1',
  tenantId: 'teams-tenant-fixture-1',
  channelId: '19:channel-fixture@thread.tacv2',
  conversationId: '19:channel-fixture@thread.tacv2;messageid=root-fixture-1',
  serviceUrl: 'https://smba.trafficmanager.net/amer/',
  approvalRequestId: '00000000-0000-4000-8000-0000000000a1',
  workflowRunId: '00000000-0000-4000-8000-0000000000b1',
  activityId: 'teams-activity-fixture-1',
} as const

export type TeamsActivityOptions = {
  /** `from.aadObjectId`: omitted defaults to the fixture GUID, `null` omits the field. */
  directoryUserId?: string | null
  /** A GUID-shaped value in the card content; builders must ignore it. `null` omits it. */
  cardDirectoryUserId?: string | null
}

function teamsFrom(options: TeamsActivityOptions): Record<string, unknown> {
  const directoryUserId =
    options.directoryUserId === undefined
      ? TEAMS_FIXTURE.directoryUserId
      : options.directoryUserId
  return {
    id: TEAMS_FIXTURE.senderId,
    ...(directoryUserId === null || directoryUserId === '' ? {} : { aadObjectId: directoryUserId }),
  }
}

function teamsCard(options: TeamsActivityOptions): Record<string, unknown> {
  const cardDirectoryUserId =
    options.cardDirectoryUserId === undefined
      ? TEAMS_FIXTURE.cardDirectoryUserId
      : options.cardDirectoryUserId
  return {
    ...(cardDirectoryUserId === null ? {} : { aadObjectId: cardDirectoryUserId }),
  }
}

function teamsBaseActivity(options: TeamsActivityOptions): Record<string, unknown> {
  return {
    type: 'message',
    id: TEAMS_FIXTURE.activityId,
    serviceUrl: TEAMS_FIXTURE.serviceUrl,
    from: teamsFrom(options),
    conversation: {
      id: TEAMS_FIXTURE.conversationId,
      conversationType: 'channel',
      tenantId: TEAMS_FIXTURE.tenantId,
    },
    channelData: {
      tenant: { id: TEAMS_FIXTURE.tenantId },
      channel: { id: TEAMS_FIXTURE.channelId },
    },
  }
}

export function teamsMessageActivity(
  options: TeamsActivityOptions & { text?: string } = {}
): Record<string, unknown> {
  return {
    ...teamsBaseActivity(options),
    text: options.text ?? 'hello from the Teams fixture',
    value: teamsCard(options),
  }
}

export function teamsEnrollmentActivity(options: TeamsActivityOptions = {}): Record<string, unknown> {
  return {
    ...teamsBaseActivity(options),
    text: 'verify 123456',
    value: teamsCard(options),
  }
}

export function teamsDecisionActivity(options: TeamsActivityOptions = {}): Record<string, unknown> {
  return {
    ...teamsBaseActivity(options),
    id: 'teams-decision-activity-fixture-1',
    replyToId: 'teams-card-fixture-1',
    text: 'Approve',
    value: {
      ...teamsCard(options),
      action: `approve:${TEAMS_FIXTURE.approvalRequestId}`,
    },
  }
}

export function teamsResultDownloadActivity(
  options: TeamsActivityOptions = {}
): Record<string, unknown> {
  return {
    ...teamsBaseActivity(options),
    id: 'teams-download-activity-fixture-1',
    text: `workflow_result_run:${TEAMS_FIXTURE.workflowRunId}`,
    value: {
      ...teamsCard(options),
      action: `workflow_result_run:${TEAMS_FIXTURE.workflowRunId}`,
    },
  }
}

export function teamsFileConsentActivity(
  options: TeamsActivityOptions = {}
): Record<string, unknown> {
  return {
    ...teamsBaseActivity(options),
    type: 'invoke',
    name: 'fileConsent/invoke',
    id: 'teams-file-consent-activity-fixture-1',
    conversation: {
      id: 'teams-personal-conversation-fixture-1',
      conversationType: 'personal',
      tenantId: TEAMS_FIXTURE.tenantId,
    },
    channelData: { tenant: { id: TEAMS_FIXTURE.tenantId } },
    value: {
      ...teamsCard(options),
      action: 'accept',
      context: {
        workflowRunId: TEAMS_FIXTURE.workflowRunId,
        artifactName: 'result-fixture.pdf',
      },
      uploadInfo: {
        contentUrl: 'https://fixture.example/result-fixture.pdf',
        uploadUrl: 'https://fixture.example/upload-fixture',
        uniqueId: 'upload-fixture-1',
        name: 'result-fixture.pdf',
        fileType: 'pdf',
      },
    },
  }
}

export type TeamsBuilderOutputs = {
  decision: ReaderDecisionCommand | null
  enrollment: ReaderEnrollmentCommand | null
  message: ReaderMessageCommand | null
  fileConsent: ReaderTeamsFileConsentCommand | null
}

/** The reader's real builder outputs for one synthetic Teams activity. */
export function teamsBuilderOutputs(activity: unknown): TeamsBuilderOutputs {
  return {
    decision: normalizeTeamsDecision(activity),
    enrollment: normalizeTeamsEnrollment(activity),
    message: normalizeTeamsMessage(activity),
    fileConsent: normalizeTeamsFileConsent(activity),
  }
}
