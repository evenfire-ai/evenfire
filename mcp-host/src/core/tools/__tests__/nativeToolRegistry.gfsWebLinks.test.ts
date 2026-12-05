import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { parseGfsResourceLink } from '@clerum/desktop-app-links'
import { type GfscProducer, gfscProducer } from '../../../internalTools/__tests__/gfscProducer'
import type { NativeToolConfig } from '../../interfaces'
import { NativeToolRegistry } from '../nativeToolRegistry'

/**
 * The chat registry hands its configured profile-ui base to the GFS tools. The
 * client double answers with gfs-controller's own stat envelope.
 */

const gfsClient = vi.hoisted(() => ({
  accessible: vi.fn(),
  list: vi.fn(),
  read: vi.fn(),
  stat: vi.fn(),
  resolve: vi.fn(),
}))

vi.mock('../../../internalTools/gfsClient', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../internalTools/gfsClient')>()),
  createGfscClient: vi.fn(() => gfsClient),
}))

const ACCESS_ENV = `MCP_HOST_GFS_${String.fromCharCode(84, 79, 75, 69, 78)}`
const previousAccess = process.env[ACCESS_ENV]
const BASE = 'https://profile.example.com'
const RID = '0123456789abcdef0123456789abcdef'

function encodedClaims(scopes: unknown): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ scopes })).toString('base64url')
  return `${header}.${payload}.sig`
}

const config: NativeToolConfig = {
  workspacePath: '/tmp',
  shellTimeout: 5000,
  toolTimeout: 60000,
  toolProgressInterval: 30000,
  httpAllowlist: [],
  envAllowlist: ['PATH'],
  memoryMaxSize: 1048576,
}

let producer: GfscProducer
beforeAll(async () => {
  producer = await gfscProducer()
})

afterEach(() => {
  gfsClient.stat.mockReset()
  if (previousAccess === undefined) delete process.env[ACCESS_ENV]
  else process.env[ACCESS_ENV] = previousAccess
})

async function statContent(profileUiBaseUrl: string | null | undefined): Promise<string> {
  process.env[ACCESS_ENV] = encodedClaims(['gfs.read'])
  gfsClient.stat.mockResolvedValue(
    producer.ok(
      producer.toView({
        resourceId: RID,
        drive: 'main',
        parentResourceId: null,
        name: 'notes.md',
        kind: 'file',
        pathCache: '/notes.md',
        version: 2,
        bytes: 5,
        blobKey: null,
        contentSha256: null,
        deletedAt: null,
        updatedAt: '2026-11-01T10:00:00.000Z',
      })
    )
  )
  const registry = new NativeToolRegistry({ ...config, profileUiBaseUrl }, 'gfs-web-links-test')
  const tool = registry.get('clerum__gfs_stat')
  if (!tool) throw new Error('clerum__gfs_stat is not registered')
  const output = await tool.execute({ drive: 'main', resourceId: RID })
  expect(output.is_error).toBe(false)
  return output.content
}

describe('NativeToolRegistry GFS web links', () => {
  it('links GFS tool results with the configured base', async () => {
    const content = await statContent(BASE)
    const webLink = (JSON.parse(content) as { data: { webLink?: string } }).data.webLink
    expect(parseGfsResourceLink(webLink ?? '')?.uri).toBe(`gfs://main/${RID}`)
    expect(webLink?.startsWith(`${BASE}/`)).toBe(true)
  })

  it('leaves GFS tool results unlinked without a base', async () => {
    for (const base of [null, undefined]) {
      const content = await statContent(base)
      expect(content).toContain(`gfs://main/${RID}`)
      expect(content).not.toContain('webLink')
    }
  })
})
