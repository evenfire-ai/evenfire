/**
 * Contract of the credentials Secret name of a CommunicationChannel.
 *
 * control-api creates the Secret under this name, HCC grants the channel reader
 * that name only, and the reader refuses any other name. The services share no
 * code, so each is pinned to one vector file.
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  CredentialsResolver,
  SecretAccessDeniedError,
  communicationChannelCredentialsSecretName,
} from '../src/credentials'

const vectors = JSON.parse(
  readFileSync(
    path.join(
      __dirname,
      '../../tests/contracts/communication-channel-credentials-secret-names.json'
    ),
    'utf8'
  )
) as Array<{ channel: string; secret: string }>

describe('CommunicationChannel credentials Secret name contract', () => {
  it('has vectors', () => {
    expect(vectors.length).toBeGreaterThan(0)
  })

  it.each(vectors)('names $secret for channel $channel', ({ channel, secret }) => {
    expect(communicationChannelCredentialsSecretName(channel)).toBe(secret)
  })

  it.each(vectors)('reads $secret for channel $channel and no other name', async vector => {
    const readNamespacedSecret = vi.fn(async () => ({ data: {} }))
    const resolver = new CredentialsResolver({ readNamespacedSecret } as never, 'channels')
    const resolve = (secret: string) =>
      resolver.resolve({
        name: vector.channel,
        namespace: 'channels',
        spec: { hostRef: 'h', credentialsSecretRef: { name: secret } },
      })

    await resolve(vector.secret)
    expect(readNamespacedSecret.mock.calls).toEqual([
      [{ name: vector.secret, namespace: 'channels' }],
    ])
    await expect(resolve(`${vector.secret}-other`)).rejects.toBeInstanceOf(SecretAccessDeniedError)
    expect(readNamespacedSecret).toHaveBeenCalledTimes(1)
  })
})
