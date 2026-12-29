import type { Request, Response } from 'express'
import { safeErrorLogMessage } from '../../http/errorHandler.js'
import { extractK8sReason } from '../../http/k8sError.js'
import { rootLogger } from '../../observability/logger.js'
import { K8sNotFoundError } from '../../services/resourceService.js'

const log = rootLogger.child({ module: 'admin-communication-channels' })

/**
 * Same answer and log event as the global error handler, plus the `code`. The
 * handler forwards only the codes of its own list, so the route answers here.
 */
function sendCodedKubernetesError(
  req: Request,
  res: Response,
  err: unknown,
  status: 404 | 409,
  code: string
): void {
  const error = safeErrorLogMessage(err)
  const correlationId = req.correlationId ?? Math.random().toString(36).slice(2, 10)
  const reqLog = req.log ?? log
  reqLog.warn(
    { event: 'forwarded_client_error', correlationId, status, code, err: error },
    'forwarded client error from upstream'
  )
  res.status(status).json({ error, code, correlationId })
}

/**
 * Answers a failed read or write of the channel itself when the channel does not
 * exist. Returns false for any other error. Pass only errors of an operation on
 * the channel: the 404 of its Secret looks the same.
 */
export function sendChannelNotFound(req: Request, res: Response, err: unknown): boolean {
  if (!(err instanceof K8sNotFoundError) && extractK8sReason(err) !== 'NotFound') return false
  sendCodedKubernetesError(req, res, err, 404, 'communication_channel_not_found')
  return true
}

/**
 * Answers a failed create of a channel, or of the credentials Secret named after
 * it, when that name is in use. Returns false for any other error.
 */
export function sendChannelNameTaken(req: Request, res: Response, err: unknown): boolean {
  if (extractK8sReason(err) !== 'AlreadyExists') return false
  sendCodedKubernetesError(req, res, err, 409, 'communication_channel_name_taken')
  return true
}

/** Refuses a save that needs the credential `key` and does not have it. */
export function sendCredentialRequired(res: Response, key: string, error: string): void {
  res.status(400).json({ error, code: 'channel_credential_required', params: { key } })
}
