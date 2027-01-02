import { config } from '../config.js'
import type { K8sGateway } from '../k8s.js'
import { unreadable } from '../services/access/mcpConsentAccess.js'
import { withReadDeadline } from '../services/access/readDeadline.js'
import { K8sNotFoundError } from '../services/resourceService.js'
import { type McpServerOAuthReader, SecretNotFoundError, type SecretReader } from './callback.js'
import type { McpServerConsentInput } from './mcpServerConsentConfig.js'
import { resolveServerOAuthSubject } from './mcpServerOAuthSpec.js'

/**
 * The Kubernetes reads of connecting and disconnecting an MCP server's account,
 * outside the access gate. Like those of the gate, each has a deadline, and a
 * failure other than "not found" carries no status that reads as an answer
 * about the user.
 */

/** The McpServer `name`, or null when it does not exist. */
export async function readMcpServer(
  gateway: Pick<K8sGateway, 'getResource'>,
  name: string
): Promise<McpServerConsentInput | null> {
  try {
    return (await withReadDeadline(signal =>
      gateway.getResource('mcpservers', name, config.mcpServersNamespace, signal)
    )) as McpServerConsentInput
  } catch (error) {
    if (error instanceof K8sNotFoundError) return null
    throw unreadable(`McpServer ${name}`, error)
  }
}

/**
 * Resolves an OAuth McpServer from its CR, the authoritative source of
 * oauthClientId and grantScope. Its namespace travels with it so that grants and
 * Secret reads stay pinned to it, and its `crUid` seals the grants a consent
 * writes: the uid is unique per object, so a same-name reinstall's teardown never
 * purges this installation's grant and its readers never see it.
 */
export function mcpServerOAuthReader(
  gateway: Pick<K8sGateway, 'getResource'>
): McpServerOAuthReader {
  return {
    async read(mcpServerName) {
      const server = await readMcpServer(gateway, mcpServerName)
      const resolved = server && resolveServerOAuthSubject(server, 'consent')
      return resolved ? { namespace: config.mcpServersNamespace, ...resolved } : null
    },
  }
}

/** `reader`, for the client credentials of an MCP server. */
export function mcpServerSecretReader(reader: SecretReader): SecretReader {
  return {
    async read(name, namespace) {
      try {
        return await withReadDeadline(signal => reader.read(name, namespace, signal))
      } catch (error) {
        if (error instanceof SecretNotFoundError) throw error
        throw unreadable(`Secret ${name}`, error)
      }
    },
  }
}
