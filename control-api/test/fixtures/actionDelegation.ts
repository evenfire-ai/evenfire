import { expect } from 'vitest'
import request from 'supertest'
import type { ActionOperationId, CanonicalActionTarget } from '@clerum/action-context-contracts'
import { config } from '../../src/config.js'
import type { K8sGateway } from '../../src/k8s.js'
import type { ExternalAuthedRequest } from '../../src/middleware/externalSessionAuth.js'
import type { CanonicalResourceIdentity } from '../../src/services/access/resourceIdentity.js'
import { authenticateExternalUserSession } from '../../src/services/auth/externalSessionAuthentication.js'
import {
  WORKFLOW_ACTION_DELEGATION_HEADER,
  requireWorkflowActionAuthority,
} from '../../src/services/workflows/workflowAuthorityBindingService.js'

export interface DelegatedAction {
  operationId: ActionOperationId
  resource: { type: CanonicalResourceIdentity['type']; logicalId: string }
  target: CanonicalActionTarget
}

/**
 * A delegation of a V2 session, from the route that issues them, which the check of delegations
 * accepts. Where the user has several ways, it is the one of the direct grant. No deployment can
 * issue one: the suite turns the policy on while `issuing.on`.
 */
export async function issueActionDelegation(input: {
  app: Parameters<typeof request>[0]
  gateway: K8sGateway
  session: string
  action: DelegatedAction
  issuing: { on: boolean }
}): Promise<string> {
  const { session, action } = input
  const issue = (accessPath: Record<string, string> = {}) =>
    request(input.app)
      .post('/api/v1/external/rpc/delegations')
      .set({
        authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': session,
        ...accessPath,
      })
      .send({ version: 2, ...action })
  const issued = await (async () => {
    input.issuing.on = true
    try {
      const first = await issue()
      const paths: Array<{ id: string; kind: string }> = first.body.error?.details?.paths ?? []
      const direct = paths.find(path => path.kind === 'direct')
      return direct ? await issue({ 'x-evenfire-access-path-id': direct.id }) : first
    } finally {
      input.issuing.on = false
    }
  })()
  expect(issued.status, issued.text).toBe(200)
  const token = String(issued.body.delegationToken)

  const authentication = await authenticateExternalUserSession(session, { purpose: 'protected' })
  if (authentication.status !== 'authenticated') throw new Error('the session was refused')
  const authority = await requireWorkflowActionAuthority({
    req: {
      rawHeaders: [WORKFLOW_ACTION_DELEGATION_HEADER, token],
    } as unknown as ExternalAuthedRequest,
    caller: {
      kind: 'user-session',
      claims: authentication.claims,
      session: authentication.authorityContext,
    },
    operationId: action.operationId,
    resourceType: action.resource.type,
    resourceLogicalId: action.resource.logicalId,
    target: action.target,
    gateway: input.gateway,
  })
  expect(authority?.binding.operationId).toBe(action.operationId)
  return token
}
