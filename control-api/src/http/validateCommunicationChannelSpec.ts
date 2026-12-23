type ValidationIssue = { field: string; message: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Slack bot user ids as `<@U…>` mentions carry them, the same bound the CRD
 * declares for `spec.slackSettings.readableExternalBots`. A legacy `B…` bot id
 * is refused: the context read classifies posts by their `user` id.
 */
const SLACK_BOT_USER_ID_RE = /^[UW][A-Z0-9]{2,31}$/
const READABLE_EXTERNAL_BOTS_MAX = 50

function readableExternalBotsIssues(value: unknown): ValidationIssue[] {
  const field = 'spec.slackSettings.readableExternalBots'
  if (!Array.isArray(value)) {
    return [{ field, message: 'readableExternalBots must be a list of Slack bot user IDs' }]
  }
  const issues: ValidationIssue[] = []
  if (value.length > READABLE_EXTERNAL_BOTS_MAX) {
    issues.push({
      field,
      message: `readableExternalBots can list at most ${READABLE_EXTERNAL_BOTS_MAX} bots`,
    })
  }
  const seen = new Set<string>()
  value.forEach((entry, index) => {
    if (typeof entry !== 'string' || !SLACK_BOT_USER_ID_RE.test(entry)) {
      issues.push({
        field: `${field}[${index}]`,
        message: 'readableExternalBots entries must be Slack bot user IDs (U… or W…)',
      })
      return
    }
    if (seen.has(entry)) {
      issues.push({ field: `${field}[${index}]`, message: `${entry} is listed twice` })
    }
    seen.add(entry)
  })
  return issues
}

export function validateCommunicationChannelSpec(spec: Record<string, unknown>): ValidationIssue[] {
  const errors: ValidationIssue[] = []
  const access = isRecord(spec.access) ? spec.access : null
  if (access) {
    if (access.mode !== undefined && access.mode !== 'workspace' && access.mode !== 'members') {
      errors.push({
        field: 'spec.access.mode',
        message: 'mode must be workspace or members',
      })
    }
    // Email admits senders by its own list and never reads spec.access, so the
    // email side of a workspace channel would stay closed.
    if (access.mode === 'workspace' && Array.isArray(spec.email) && spec.email.length > 0) {
      errors.push({
        field: 'spec.access.mode',
        message: 'mode workspace cannot be used on a channel with email',
      })
    }
    for (const key of ['users', 'teams'] as const) {
      const values = Array.isArray(access[key]) ? access[key] : []
      values.forEach((value, index) => {
        if (typeof value !== 'string' || !value.trim()) {
          errors.push({
            field: `spec.access.${key}[${index}]`,
            message: `${key} cannot contain empty values`,
          })
        }
      })
    }
  }
  const telegramSettings = isRecord(spec.telegramSettings) ? spec.telegramSettings : null
  if (telegramSettings?.botHandle !== undefined) {
    const botHandle =
      typeof telegramSettings.botHandle === 'string' ? telegramSettings.botHandle.trim() : ''
    if (!/^@?[A-Za-z0-9_]{5,32}$/.test(botHandle)) {
      errors.push({
        field: 'spec.telegramSettings.botHandle',
        message: 'botHandle must be a valid Telegram bot handle',
      })
    }
  }
  const slackSettings = isRecord(spec.slackSettings) ? spec.slackSettings : null
  if (slackSettings?.workspaceId !== undefined) {
    const workspaceId =
      typeof slackSettings.workspaceId === 'string' ? slackSettings.workspaceId.trim() : ''
    if (!/^T[A-Z0-9]+$/.test(workspaceId)) {
      errors.push({
        field: 'spec.slackSettings.workspaceId',
        message: 'workspaceId must be a valid Slack workspace/team ID',
      })
    }
  }
  if (slackSettings?.botHandle !== undefined) {
    const botHandle =
      typeof slackSettings.botHandle === 'string' ? slackSettings.botHandle.trim() : ''
    if (!botHandle || botHandle.length > 80) {
      errors.push({
        field: 'spec.slackSettings.botHandle',
        message: 'botHandle must be a non-empty Slack App Name',
      })
    }
  }
  if (
    slackSettings?.replyInThreads !== undefined &&
    typeof slackSettings.replyInThreads !== 'boolean'
  ) {
    errors.push({
      field: 'spec.slackSettings.replyInThreads',
      message: 'replyInThreads must be a boolean',
    })
  }
  if (slackSettings?.readableExternalBots !== undefined) {
    errors.push(...readableExternalBotsIssues(slackSettings.readableExternalBots))
  }
  const teamsSettings = isRecord(spec.teamsSettings) ? spec.teamsSettings : null
  if (teamsSettings?.appName !== undefined) {
    const appName = typeof teamsSettings.appName === 'string' ? teamsSettings.appName.trim() : ''
    if (!appName || appName.length > 80) {
      errors.push({
        field: 'spec.teamsSettings.appName',
        message: 'appName must be a non-empty Teams app name',
      })
    }
  }
  if (teamsSettings?.appId !== undefined) {
    const appId = typeof teamsSettings.appId === 'string' ? teamsSettings.appId.trim() : ''
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId)) {
      errors.push({
        field: 'spec.teamsSettings.appId',
        message: 'appId must be a Microsoft app/client UUID',
      })
    }
  }
  if (teamsSettings?.tenantId !== undefined) {
    const tenantId = typeof teamsSettings.tenantId === 'string' ? teamsSettings.tenantId.trim() : ''
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) {
      errors.push({
        field: 'spec.teamsSettings.tenantId',
        message: 'tenantId must be a Microsoft Entra tenant UUID',
      })
    }
  }
  if (
    teamsSettings?.replyOnlyWhenMentioned !== undefined &&
    typeof teamsSettings.replyOnlyWhenMentioned !== 'boolean'
  ) {
    errors.push({
      field: 'spec.teamsSettings.replyOnlyWhenMentioned',
      message: 'replyOnlyWhenMentioned must be a boolean',
    })
  }
  if (
    teamsSettings?.replyInThreads !== undefined &&
    typeof teamsSettings.replyInThreads !== 'boolean'
  ) {
    errors.push({
      field: 'spec.teamsSettings.replyInThreads',
      message: 'replyInThreads must be a boolean',
    })
  }
  const telegram = spec.telegram
  const slack = spec.slack
  const teams = spec.teams

  if (Array.isArray(telegram))
    telegram.forEach((entry, index) => {
      const group = isRecord(entry) ? entry : {}
      const field = `spec.telegram[${index}]`
      const channelId = typeof group.channelId === 'string' ? group.channelId.trim() : ''
      if (!channelId) {
        errors.push({ field: `${field}.channelId`, message: 'channelId is required' })
      }
      const chatType = typeof group.chatType === 'string' ? group.chatType.trim() : ''
      if (!chatType) {
        errors.push({ field: `${field}.chatType`, message: 'chatType is required' })
      } else if (chatType !== 'private' && chatType !== 'group' && chatType !== 'supergroup') {
        errors.push({
          field: `${field}.chatType`,
          message: 'chatType must be private, group, or supergroup',
        })
      }
      const userIds = Array.isArray(group.userIds) ? group.userIds : []
      userIds.forEach((userId, userIndex) => {
        if (typeof userId !== 'string' || !userId.trim()) {
          errors.push({
            field: `${field}.userIds[${userIndex}]`,
            message: 'userIds cannot contain empty values',
          })
        }
      })
      for (const key of ['title', 'handle', 'confirmedByUserId', 'confirmedAt'] as const) {
        const value = group[key]
        if (value !== undefined && value !== null && typeof value !== 'string') {
          errors.push({
            field: `${field}.${key}`,
            message: `${key} must be a string`,
          })
        }
      }
    })
  if (Array.isArray(slack)) {
    slack.forEach((entry, index) => {
      const group = isRecord(entry) ? entry : {}
      const field = `spec.slack[${index}]`
      const channelId = typeof group.channelId === 'string' ? group.channelId.trim() : ''
      if (!channelId) {
        errors.push({ field: `${field}.channelId`, message: 'channelId is required' })
      }
      const userIds = Array.isArray(group.userIds) ? group.userIds : []
      const userNames = Array.isArray(group.userNames) ? group.userNames : []
      const workspaceId = typeof group.workspaceId === 'string' ? group.workspaceId.trim() : ''
      if (!workspaceId && (userIds.length > 0 || userNames.length === 0)) {
        errors.push({ field: `${field}.workspaceId`, message: 'workspaceId is required' })
      } else if (workspaceId && !/^T[A-Z0-9]+$/.test(workspaceId)) {
        errors.push({
          field: `${field}.workspaceId`,
          message: 'workspaceId must be a valid Slack workspace/team ID',
        })
      }
      userIds.forEach((userId, userIndex) => {
        if (typeof userId !== 'string' || !userId.trim()) {
          errors.push({
            field: `${field}.userIds[${userIndex}]`,
            message: 'userIds cannot contain empty values',
          })
        }
      })
      for (const key of [
        'conversationType',
        'title',
        'confirmedByUserId',
        'confirmedAt',
      ] as const) {
        const value = group[key]
        if (value !== undefined && value !== null && typeof value !== 'string') {
          errors.push({
            field: `${field}.${key}`,
            message: `${key} must be a string`,
          })
        }
      }
    })
  }
  if (Array.isArray(teams)) {
    teams.forEach((entry, index) => {
      const group = isRecord(entry) ? entry : {}
      const field = `spec.teams[${index}]`
      const channelId = typeof group.channelId === 'string' ? group.channelId.trim() : ''
      if (!channelId) {
        errors.push({ field: `${field}.channelId`, message: 'channelId is required' })
      }
      const tenantId = typeof group.tenantId === 'string' ? group.tenantId.trim() : ''
      if (!tenantId) {
        errors.push({ field: `${field}.tenantId`, message: 'tenantId is required' })
      } else if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)
      ) {
        errors.push({
          field: `${field}.tenantId`,
          message: 'tenantId must be a Microsoft Entra tenant UUID',
        })
      }
      const userIds = Array.isArray(group.userIds) ? group.userIds : []
      userIds.forEach((userId, userIndex) => {
        if (typeof userId !== 'string' || !userId.trim()) {
          errors.push({
            field: `${field}.userIds[${userIndex}]`,
            message: 'userIds cannot contain empty values',
          })
        }
      })
      for (const key of [
        'serviceUrl',
        'conversationType',
        'teamId',
        'teamsChannelId',
        'title',
        'confirmedByUserId',
        'confirmedAt',
      ] as const) {
        const value = group[key]
        if (value !== undefined && value !== null && typeof value !== 'string') {
          errors.push({
            field: `${field}.${key}`,
            message: `${key} must be a string`,
          })
        }
      }
    })
  }
  return errors
}
