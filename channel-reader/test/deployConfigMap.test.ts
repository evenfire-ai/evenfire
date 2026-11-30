import { describe, expect, it } from 'vitest'
import { loadAllYaml } from '@kubernetes/client-node'
import { readFileSync } from 'node:fs'
import path from 'node:path'

// channel-reader refuses to start without the queue bounds, and HCC's per-Host
// Deployment reads this ConfigMap through envFrom. scripts/minikube/setup.sh
// applies the minikube overlay's copy on its own, so both files must carry
// both keys.
const repoRoot = path.resolve(__dirname, '..', '..')
const configMapFiles = [
  'deploy/base/channels/channel-reader.yaml',
  'deploy/overlays/minikube/configmaps/channel-reader-config.yaml',
]

function channelReaderConfigMapData(relativePath: string): Record<string, string> {
  const documents = loadAllYaml(readFileSync(path.join(repoRoot, relativePath), 'utf8'))
  const configMaps = documents.filter(
    doc => doc?.kind === 'ConfigMap' && doc.metadata?.name === 'clerum-channel-reader-config'
  )
  expect(configMaps).toHaveLength(1)
  return configMaps[0].data
}

describe.each(configMapFiles)('channel-reader ConfigMap %s', relativePath => {
  it('sets the conversation queue bounds', () => {
    const data = channelReaderConfigMapData(relativePath)
    expect(data.CLERUM_CONVERSATION_QUEUE_MAX_DEPTH).toBe('64')
    expect(data.CLERUM_CONVERSATION_QUEUE_MAX_TOTAL).toBe('256')
  })
})
