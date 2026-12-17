import { TeamsAdapter } from './channels/teams'
import { config } from './config'
import {
  type NotificationDelivery,
  type NotificationDeliveryClient,
  type NotificationDeliveryMedium,
} from './notificationDeliveryClient'
import type { RPCClient } from './rpcClient'
import { logCaughtError } from './safeLog'
import type { ChannelAdapter, CommunicationChannelCRD, Message, ProviderIdentity } from './types'
import type {
  WorkflowApprovalDecisionCallbackCommand,
  WorkflowApprovalDecisionCommand,
} from './workflowApprovalDecision'
import { formatNotificationDelivery } from './workflowApprovalNotificationFormatter'
import { WorkflowApprovalPendingApprovals } from './workflowApprovalPendingApprovals'
import {
  type NotificationPollTarget,
  hostRefForProviderIdentity,
} from './workflowApprovalProviderChannels'

type WorkflowApprovalRpcClient = Pick<
  RPCClient,
  'sendWorkflowApprovalDecision' | 'resolveWorkflowApproval'
>

type WorkflowApprovalNotificationClient = Pick<
  NotificationDeliveryClient,
  'fetchDeliveries' | 'acknowledge' | 'fail'
>

export type WorkflowApprovalCoordinatorOptions = {
  rpcClient: WorkflowApprovalRpcClient
  notificationDeliveryClient: WorkflowApprovalNotificationClient | null
  /**
   * The poll targets of the running channels (`buildNotificationPollTargets`):
   * built when the adapters are initialized, and again when a channel change is
   * applied to the connected adapters. The reader replaces the array when it
   * builds new targets and when it shuts its adapters down, so a poll that
   * finds another array has to stop.
   */
  getNotificationPollTargets: () => readonly NotificationPollTarget[]
  getChannels: () => CommunicationChannelCRD[]
  sendReply: (message: Message, content: string) => Promise<void>
}

type TeamsThreadTarget = {
  conversationId: string
  replyToMessageId: string
}

/** The reply to a workflow decision that failed. The cause is logged, never shown. */
const WORKFLOW_DECISION_FAILED_TEXT =
  "I couldn't record your workflow decision. Please try again. If it keeps happening, contact your admin."

function logWorkflowDecisionRefused(error: string | undefined, approvalRequestId: string): void {
  logCaughtError('warn', 'workflow_decision_refused', error ?? 'no error message', {
    approvalRequestId,
  })
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export class WorkflowApprovalCoordinator {
  private readonly rpcClient: WorkflowApprovalRpcClient
  private readonly notificationDeliveryClient: WorkflowApprovalNotificationClient | null
  private readonly getNotificationPollTargets: () => readonly NotificationPollTarget[]
  private readonly getChannels: () => CommunicationChannelCRD[]
  private readonly sendReply: (message: Message, content: string) => Promise<void>
  private readonly pendingWorkflowApprovals = new WorkflowApprovalPendingApprovals()

  constructor(options: WorkflowApprovalCoordinatorOptions) {
    this.rpcClient = options.rpcClient
    this.notificationDeliveryClient = options.notificationDeliveryClient
    this.getNotificationPollTargets = options.getNotificationPollTargets
    this.getChannels = options.getChannels
    this.sendReply = options.sendReply
  }

  async handleDecisionCommand(
    msg: Message,
    command: WorkflowApprovalDecisionCommand | null
  ): Promise<void> {
    if (!command) return
    if (
      (command.providerIdentity.medium === 'slack' ||
        command.providerIdentity.medium === 'teams') &&
      !command.providerIdentity.providerWorkspaceId
    ) {
      await this.sendReply(msg, 'Unable to verify provider workspace identity for this approval.')
      return
    }

    const resolvedCommand = await this.resolveDecisionCommand(msg, command)
    if (!resolvedCommand) return

    const decisionPayload = {
      approvalRequestId: resolvedCommand.approvalRequestId,
      decision: resolvedCommand.decision,
      providerIdentity: resolvedCommand.providerIdentity,
      ...(resolvedCommand.note ? { note: resolvedCommand.note } : {}),
    }
    const result = await this.rpcClient.sendWorkflowApprovalDecision(decisionPayload)
    if (!result.success) {
      logWorkflowDecisionRefused(result.error, resolvedCommand.approvalRequestId)
      await this.sendReply(msg, WORKFLOW_DECISION_FAILED_TEXT)
      return
    }

    this.pendingWorkflowApprovals.forget(resolvedCommand.approvalRequestId)
    const action = command.decision === 'approve' ? 'Approved' : 'Denied'
    await this.sendReply(
      msg,
      result.duplicate
        ? `${action}. This provider decision was already processed.`
        : `${action}. Workflow approval recorded.`
    )
  }

  async handleDecisionCallback(
    msg: Message,
    command: WorkflowApprovalDecisionCallbackCommand | null
  ): Promise<void> {
    if (!command) return
    if (
      (command.providerIdentity.medium === 'slack' ||
        command.providerIdentity.medium === 'teams') &&
      !command.providerIdentity.providerWorkspaceId
    ) {
      await this.sendReply(msg, 'Unable to verify provider workspace identity for this approval.')
      return
    }

    const decisionPayload = {
      approvalRequestId: command.approvalRequestId,
      decision: command.decision,
      providerIdentity: command.providerIdentity,
      ...(command.note ? { note: command.note } : {}),
    }
    const result = await this.rpcClient.sendWorkflowApprovalDecision(decisionPayload)
    if (!result.success) {
      logWorkflowDecisionRefused(result.error, command.approvalRequestId)
      await this.sendReply(msg, WORKFLOW_DECISION_FAILED_TEXT)
      return
    }

    this.pendingWorkflowApprovals.forget(command.approvalRequestId)
    const action = command.decision === 'approve' ? 'Approved' : 'Denied'
    await this.sendReply(
      msg,
      result.duplicate
        ? `${action}. This provider decision was already processed.`
        : `${action}. Workflow approval recorded.`
    )
  }

  async pollNotifications(): Promise<void> {
    if (!this.notificationDeliveryClient) return

    const targets = this.getNotificationPollTargets()
    for (const target of targets) {
      // The reader replaces the target array when its adapters shut down (or
      // new targets are built). A claim after that could go out through an
      // adapter that is being disconnected, so the poll ends here instead.
      if (this.getNotificationPollTargets() !== targets) return

      let deliveries: NotificationDelivery[]
      try {
        deliveries = await this.notificationDeliveryClient.fetchDeliveries({
          ...target.claim,
          limit: config.notificationDeliveryPollLimit,
        })
      } catch (err) {
        logCaughtError('error', 'workflow_notification_fetch_failed', err, {
          medium: target.medium,
        })
        continue
      }

      for (const delivery of deliveries) {
        await this.deliverNotification(
          target.adapter,
          delivery,
          target.medium,
          target.hostRef,
          target.channelRef
        )
      }
    }
  }

  private async deliverNotification(
    adapter: ChannelAdapter,
    delivery: NotificationDelivery,
    medium: NotificationDeliveryMedium,
    hostRef: string,
    channelRef: { namespace: string; name: string }
  ): Promise<void> {
    try {
      if (delivery.eventType === 'approval.updated') {
        this.pendingWorkflowApprovals.forget(delivery.payload.approvalRequestId)
        await this.notificationDeliveryClient?.acknowledge(delivery.id, {
          medium,
          providerUserId: delivery.providerUserId,
          providerChannelId: delivery.providerChannelId,
          providerWorkspaceId: delivery.providerWorkspaceId,
          hostRef,
        })
        return
      }

      const message = formatNotificationDelivery(delivery, {
        communicationChannelRef: `${channelRef.namespace}/${channelRef.name}`,
      })
      const teamsThreadTarget = this.teamsThreadTarget(delivery, channelRef)
      const sendChannelId = teamsThreadTarget?.conversationId ?? delivery.providerChannelId
      this.rememberTeamsServiceUrl(adapter, delivery, sendChannelId)
      // The delivery id as runId makes the Slack and Telegram adapters throw on
      // a send that did not happen (a disconnected bot or client), so the
      // catch below records fail() instead of acknowledging it.
      await adapter.sendMessage(
        sendChannelId,
        message.content,
        teamsThreadTarget?.replyToMessageId,
        undefined,
        { ...message.sendOptions, runId: delivery.id }
      )
      if (delivery.eventType === 'approval.requested') {
        this.pendingWorkflowApprovals.track(delivery)
      }
      await this.notificationDeliveryClient?.acknowledge(delivery.id, {
        medium,
        providerUserId: delivery.providerUserId,
        providerChannelId: delivery.providerChannelId,
        providerWorkspaceId: delivery.providerWorkspaceId,
        hostRef,
      })
    } catch (err) {
      logCaughtError('error', 'workflow_notification_deliver_failed', err, {
        deliveryId: delivery.id,
      })
      try {
        await this.notificationDeliveryClient?.fail(delivery.id, {
          medium,
          providerUserId: delivery.providerUserId,
          providerChannelId: delivery.providerChannelId,
          providerWorkspaceId: delivery.providerWorkspaceId,
          hostRef,
        })
      } catch (failErr) {
        logCaughtError('error', 'workflow_notification_fail_record_failed', failErr, {
          deliveryId: delivery.id,
        })
      }
    }
  }

  /**
   * Remember the Teams address a claim or a run-completed payload carries
   * before its post (X14). A delivery without one keeps the address map as it
   * was; the post then fails `teams_service_url_missing` as before.
   */
  private rememberTeamsServiceUrl(
    adapter: ChannelAdapter,
    delivery: NotificationDelivery,
    channelId: string
  ): void {
    if (delivery.medium !== 'teams' || !(adapter instanceof TeamsAdapter)) return
    const claimed =
      typeof delivery.serviceUrl === 'string' && delivery.serviceUrl.trim()
        ? delivery.serviceUrl
        : null
    const payloadUrl =
      delivery.eventType === 'workflow.run.completed' &&
      typeof delivery.payload.serviceUrl === 'string' &&
      delivery.payload.serviceUrl.trim()
        ? delivery.payload.serviceUrl
        : null
    const serviceUrl = claimed ?? payloadUrl
    if (serviceUrl) adapter.rememberConversation(channelId, serviceUrl)
  }

  private teamsThreadTarget(
    delivery: NotificationDelivery,
    channelRef: { namespace: string; name: string }
  ): TeamsThreadTarget | null {
    if (delivery.medium !== 'teams') return null
    const channel = this.getChannels().find(
      item => item.namespace === channelRef.namespace && item.name === channelRef.name
    )
    const group = channel?.spec.teams?.find(
      item =>
        item.channelId === delivery.providerChannelId &&
        item.tenantId === delivery.providerWorkspaceId
    )
    if (group?.replyInThreads === false) return null

    if (delivery.eventType === 'approval.requested') {
      const metadata = asRecord(delivery.payload.metadata)
      const workflowTrigger = asRecord(metadata?.workflowTrigger)
      const providerBinding = asRecord(workflowTrigger?.providerBinding)
      if (optionalString(providerBinding?.medium) !== 'teams') return null
      return this.validTeamsThreadTarget(
        optionalString(workflowTrigger?.conversationId),
        optionalString(providerBinding?.providerThreadId)
      )
    }

    if (delivery.eventType === 'workflow.run.completed') {
      return this.validTeamsThreadTarget(
        optionalString(delivery.payload.providerConversationId),
        optionalString(delivery.payload.providerThreadId)
      )
    }

    return null
  }

  private validTeamsThreadTarget(
    conversationId: string | null,
    replyToMessageId: string | null
  ): TeamsThreadTarget | null {
    return conversationId && replyToMessageId ? { conversationId, replyToMessageId } : null
  }

  private async resolveDecisionCommand(
    msg: Message,
    command: WorkflowApprovalDecisionCommand
  ): Promise<(WorkflowApprovalDecisionCommand & { approvalRequestId: string }) | null> {
    const recipeName = command.recipeName.trim()
    if (!recipeName) return null

    const approvals = this.pendingWorkflowApprovals.list(command.providerIdentity, recipeName)
    if (approvals.length === 0) {
      let restoredApprovalRequestId: string | null
      try {
        restoredApprovalRequestId = await this.resolvePendingApprovalFromRuntime(
          command.providerIdentity,
          recipeName
        )
      } catch (err) {
        logCaughtError('error', 'workflow_approval_resolve_failed', err)
        await this.sendReply(
          msg,
          `Could not verify the pending workflow approval for ${recipeName}. Try again after the approval request is delivered.`
        )
        return null
      }
      if (restoredApprovalRequestId) {
        return { ...command, approvalRequestId: restoredApprovalRequestId }
      }
      await this.sendReply(
        msg,
        `No pending workflow approval found for ${recipeName}. Use the workflow name shown in the approval request.`
      )
      return null
    }
    if (approvals.length > 1) {
      let restoredApprovalRequestId: string | null
      try {
        restoredApprovalRequestId = await this.resolvePendingApprovalFromRuntime(
          command.providerIdentity,
          recipeName
        )
      } catch (err) {
        logCaughtError('error', 'workflow_approval_reconcile_failed', err)
        const message = err instanceof Error ? err.message : ''
        await this.sendReply(
          msg,
          message === 'pending_workflow_approval_ambiguous'
            ? `More than one pending workflow approval was found for ${recipeName}. Use the approval button on the specific request.`
            : `Could not verify the pending workflow approval for ${recipeName}. Try again after the approval request is delivered.`
        )
        return null
      }
      if (restoredApprovalRequestId) {
        this.pendingWorkflowApprovals.replace(
          command.providerIdentity,
          recipeName,
          restoredApprovalRequestId
        )
        return { ...command, approvalRequestId: restoredApprovalRequestId }
      }
      this.pendingWorkflowApprovals.clear(command.providerIdentity, recipeName)
      await this.sendReply(
        msg,
        `No pending workflow approval found for ${recipeName}. Use the workflow name shown in the approval request.`
      )
      return null
    }

    return { ...command, approvalRequestId: approvals[0].approvalRequestId }
  }

  private async resolvePendingApprovalFromRuntime(
    identity: ProviderIdentity,
    recipeName: string
  ): Promise<string | null> {
    const hostRef = hostRefForProviderIdentity(identity, this.getChannels())
    if (!hostRef) return null
    const resolved = await this.rpcClient.resolveWorkflowApproval({
      recipeName,
      providerIdentity: identity,
    })
    return resolved?.approvalRequestId ?? null
  }
}
