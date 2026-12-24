import type { Router } from 'express'
import { config } from '../../config.js'
import { asyncHandler } from '../../http/asyncHandler.js'
import { enforceNamespace } from '../../http/namespaceAudit.js'
import type { K8sGateway } from '../../k8s.js'
import { readRefusedMessages } from '../../services/externalChannelRefusedMessages.js'

export function registerCommunicationChannelRefusedMessagesRoute(
  router: Router,
  gateway: K8sGateway
): void {
  /**
   * The messages this channel refused in the last 30 UTC days. The channel is
   * read first: its uid selects the rows, so one that does not exist is a 404
   * and one created again with the same name has none of the earlier rows.
   */
  router.get(
    '/admin/communication-channels/:name/refused-messages',
    enforceNamespace(config.communicationChannelsNamespace),
    asyncHandler(async (req, res) => {
      const ns = config.communicationChannelsNamespace
      const { name } = req.params
      const channel = (await gateway.getResource('communicationchannels', name, ns)) as {
        metadata: { uid: string }
        spec?: unknown
      }
      res.status(200).json(
        await readRefusedMessages({
          uid: channel.metadata.uid,
          ref: `${ns}/${name}`,
          spec: channel.spec,
        })
      )
    })
  )
}
