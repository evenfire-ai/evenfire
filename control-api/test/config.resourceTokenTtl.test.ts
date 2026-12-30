import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import * as YAML from 'yaml'

const ENV = 'CONTROL_API_RESOURCE_TOKEN_TTL_SECONDS'

async function ttlWith(value: string | undefined): Promise<number> {
  vi.resetModules()
  vi.stubEnv(ENV, value)
  return (await import('../src/config.js')).config.resourceTokenTtlSeconds
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe(ENV, () => {
  it.each([
    [undefined, 120],
    ['', 120],
    ['60', 60],
    ['120', 120],
    ['300', 300],
  ])('%j gives %i seconds', async (value, seconds) => {
    expect(await ttlWith(value)).toBe(seconds)
  })

  it.each(['59', '301', '1', '3600'])('control-api does not start with %j', async value => {
    await expect(ttlWith(value)).rejects.toThrow(`${ENV} must be an integer between 60 and 300`)
  })

  it.each(['0', '-120', '120.5', '1e2', 'two minutes'])(
    'control-api does not start with %j',
    async value => {
      await expect(ttlWith(value)).rejects.toThrow(`${ENV} must be a positive integer`)
    }
  )

  it('is in the ConfigMap that control-api reads, with the default of the code', async () => {
    const manifest = new URL('../../deploy/base/control-plane/configmaps.yaml', import.meta.url)
    const configMap = YAML.parseAllDocuments(readFileSync(manifest, 'utf8'))
      .map(doc => doc.toJS())
      .find(doc => doc?.kind === 'ConfigMap' && doc.metadata?.name === 'control-api-config')
    expect(configMap.data[ENV]).toBe(String(await ttlWith(undefined)))
  })
})
