import { Router } from 'express'
import { config } from '../../config.js'
import { asyncHandler } from '../../http/asyncHandler.js'
import { enforceNamespace } from '../../http/namespaceAudit.js'
import type { K8sGateway } from '../../k8s.js'
import {
  type TelegramConversationEntry,
  listLinkedPeople,
  listUnlinkedSenders,
} from '../../services/externalChannelPeopleService.js'

/**
 * The reads of an External channel's People page. Each reads the channel first,
 * so a channel that does not exist answers 404 instead of an empty list.
 */
export function createAdminExternalChannelPeopleRouter(gateway: K8sGateway): Router {
  const router = Router()

  router.get(
    '/admin/communication-channels/:name/linked-people',
    enforceNamespace(config.communicationChannelsNamespace),
    asyncHandler(async (req, res) => {
      const ns = config.communicationChannelsNamespace
      const name = req.params.name
      const channel = (await gateway.getResource('communicationchannels', name, ns)) as {
        spec?: { telegram?: TelegramConversationEntry[] }
      }
      res.status(200).json(await listLinkedPeople(`${ns}/${name}`, channel.spec?.telegram ?? []))
    })
  )

  router.get(
    '/admin/communication-channels/:name/unlinked-senders',
    enforceNamespace(config.communicationChannelsNamespace),
    asyncHandler(async (req, res) => {
      const ns = config.communicationChannelsNamespace
      const name = req.params.name
      await gateway.getResource('communicationchannels', name, ns)
      res.status(200).json(await listUnlinkedSenders(`${ns}/${name}`))
    })
  )

  return router
}
