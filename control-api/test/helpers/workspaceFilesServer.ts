import jwt from 'jsonwebtoken'
import { createPublicKey } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../../../workspace-files-controller/src/server.js'
import { config } from '../../src/config.js'

/**
 * The real workspace-files-controller of one SharedFileSystem that holds `files`, which control-api
 * uses until `stop`. `requests` lists what it was asked, and with which token.
 */
export async function startWorkspaceFiles(
  sharedFileSystemName: string,
  files: Record<string, string>
) {
  const requests: Array<{ url: string; claims: Record<string, unknown> }> = []
  const mountPath = await mkdtemp(join(tmpdir(), 'evenfire-wfc-'))
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(mountPath, name), content)
  }
  const app = createApp({
    port: 0,
    mountPath,
    sharedFileSystemName,
    sharedFileSystemNamespace: config.sharedFilesystemsNamespace,
    jwtPublicKey: String(
      createPublicKey(config.rpcJwtPrivateKey).export({ type: 'spki', format: 'pem' })
    ),
    jwtIssuer: config.rpcJwtIssuer,
    jwtAudience: config.wfcJwtAudience,
    maxUploadBytes: 1_024,
    maxListEntries: 100,
    maxPathDepth: 8,
  })
  const server = createServer((req, res) => {
    const token = String(req.headers.authorization).replace('Bearer ', '')
    requests.push({ url: req.url ?? '', claims: jwt.decode(token) as Record<string, unknown> })
    app(req as never, res as never)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const template = config.wfcServiceUrlTemplate
  config.wfcServiceUrlTemplate = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    requests,
    async stop(): Promise<void> {
      config.wfcServiceUrlTemplate = template
      server.closeAllConnections()
      server.close()
      await rm(mountPath, { recursive: true, force: true })
    },
  }
}
