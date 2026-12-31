import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import request from 'supertest'
import { parseAllDocuments } from 'yaml'
import { config } from '../src/config.js'
import { resolveExternalGfsAuthority } from '../src/gfs/externalAuthority.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { requireLegacyAdminAuthority } from '../src/middleware/legacyAdminAuthority.js'
import {
  type AuthorityState,
  cachedIdentityFloor,
  readIdentityFloor,
} from '../src/services/identity/authorityMode.js'

const authority = vi.hoisted(() => ({ currentAuthority: vi.fn<() => Promise<AuthorityState>>() }))
vi.mock('../src/services/identity/currentAuthority.js', () => authority)

const NOTHING = { authority: null, deploymentId: null, receiptId: null }
const LEGACY_ROW = {
  mode: 'legacy',
  setup_state: 'initialized',
  deployment_id: null,
}

describe('the identity keys of the release floor', () => {
  let dir: string
  const configured = config.identityFloorDir

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'identity-floor-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    config.identityFloorDir = configured
    await rm(dir, { recursive: true, force: true })
  })

  /** Lays the volume out as the kubelet does: a new directory, then the link. */
  async function mount(version: string, data: { [key: string]: string }) {
    await mkdir(join(dir, version))
    for (const [key, value] of Object.entries(data)) {
      await writeFile(join(dir, version, key), value)
    }
    await rm(join(dir, '..data'), { force: true })
    await symlink(version, join(dir, '..data'))
  }

  it('is mounted where it is read, and not needed for the pod to start', () => {
    const manifest = readFileSync(
      new URL('../../deploy/base/control-plane/control-api.yaml', import.meta.url),
      'utf8'
    )
    const deployment = parseAllDocuments(manifest)
      .map(document => document.toJS() as { kind: string; spec: never })
      .find(document => document.kind === 'Deployment') as unknown as {
      spec: {
        template: {
          spec: {
            volumes: Array<{ name: string; configMap?: unknown }>
            containers: Array<{ volumeMounts: Array<{ name: string; mountPath: string }> }>
          }
        }
      }
    }
    const pod = deployment.spec.template.spec
    const volume = pod.volumes.find(candidate => candidate.name === 'release-floor')
    expect(volume?.configMap).toEqual({ name: 'control-api-release-floor', optional: true })
    expect(pod.containers[0]!.volumeMounts).toContainEqual({
      name: 'release-floor',
      mountPath: configured,
      readOnly: true,
    })
  })

  it('is empty when the volume is not mounted or the ConfigMap does not exist', async () => {
    expect(await readIdentityFloor(join(dir, 'absent'))).toEqual(NOTHING)
    expect(await readIdentityFloor(dir)).toEqual(NOTHING)
    await mount('..1', {})
    expect(await readIdentityFloor(dir)).toEqual(NOTHING)
  })

  it('has the three keys and ignores the others', async () => {
    await mount('..1', {
      identityAuthority: 'canonical\n',
      deploymentId: ' fixture-deployment ',
      requiredCapabilities: 'control-api:identity-canonical',
    })
    expect(await readIdentityFloor(dir)).toEqual({
      authority: 'canonical',
      deploymentId: 'fixture-deployment',
      receiptId: null,
    })
  })

  it('is unreadable when a key cannot be read', async () => {
    await writeFile(join(dir, 'file'), '')
    expect(await readIdentityFloor(join(dir, 'file'))).toBe('unreadable')

    await mount('..1', { identityAuthority: 'canonical' })
    await mkdir(join(dir, '..1', 'deploymentId'))
    expect(await readIdentityFloor(dir)).toBe('unreadable')
  })

  it.skipIf(process.getuid?.() === 0)('is unreadable without permission', async () => {
    await mount('..1', { identityAuthority: 'canonical' })
    await chmod(join(dir, '..1', 'identityAuthority'), 0)
    expect(await readIdentityFloor(dir)).toBe('unreadable')
  })

  // Whoever writes an id writes the authority in the same request, so these
  // are damage and not an ordinary floor of an old deployment.
  it.each<{ [key: string]: string }>([
    { identityAuthority: '' },
    { identityAuthority: ' \n', deploymentId: 'fixture' },
    { identityAuthority: 'canonical', deploymentId: '' },
    { identityAuthority: 'canonical', deploymentId: 'fixture', identityReceiptId: ' ' },
    { deploymentId: 'fixture' },
    { identityReceiptId: 'fixture' },
  ])('is unreadable when it is damaged: %o', async data => {
    await mount('..1', { requiredCapabilities: 'control-api:identity-foundation', ...data })
    expect(await readIdentityFloor(dir)).toBe('unreadable')
  })

  it('is unreadable when it names an authority that this release does not know', async () => {
    await mount('..1', { identityAuthority: 'fixture-later' })
    expect(await readIdentityFloor(dir)).toBe('unreadable')
  })

  // The kubelet switches `..data` and then removes the old directory. A reader
  // in between finds files missing that are in neither version.
  it('never mixes two versions of the volume', async () => {
    await mount('..1', { identityAuthority: 'canonical', deploymentId: 'fixture-one' })
    let changes = 0
    const update = async () => {
      if (changes === 1) return
      changes = 1
      await mount('..2', { identityAuthority: 'canonical', deploymentId: 'fixture-two' })
      await rm(join(dir, '..1'), { recursive: true })
    }
    expect(await readIdentityFloor(dir, update)).toEqual({
      authority: 'canonical',
      deploymentId: 'fixture-two',
      receiptId: null,
    })
  })

  it('is unreadable when the volume keeps changing', async () => {
    let version = 0
    const update = async () => {
      version += 1
      await mount(`..${version}`, {})
    }
    await update()
    expect(await readIdentityFloor(dir, update)).toBe('unreadable')
  })

  it('is read at most every 5 seconds, and once for requests at the same time', async () => {
    let clock = 1_000
    vi.spyOn(performance, 'now').mockImplementation(() => clock)
    config.identityFloorDir = dir
    const first = cachedIdentityFloor()
    expect(cachedIdentityFloor()).toBe(first)
    expect(await first).toEqual(NOTHING)

    await writeFile(join(dir, 'identityAuthority'), 'canonical')
    clock += 4_999
    expect(await cachedIdentityFloor()).toEqual(NOTHING)
    clock += 1
    expect(await cachedIdentityFloor()).toEqual({ ...NOTHING, authority: 'canonical' })

    // A floor that is gone does not live on in the cache.
    await unlink(join(dir, 'identityAuthority'))
    clock += 5_000
    expect(await cachedIdentityFloor()).toEqual(NOTHING)
  })
})

describe('what a deployment without readable authority refuses', () => {
  const app = express()
  app.use(requireLegacyAdminAuthority, (_req, res) => {
    res.status(200).json({ reached: true })
  })
  app.use(clerumErrorHandler)

  it.each<[AuthorityState, number, string | undefined]>([
    [{ mode: 'legacy' }, 200, undefined],
    [{ mode: 'unverifiable', reason: 'record_missing' }, 503, 'authority_unverifiable'],
    [
      { mode: 'canonical', setup: 'setup_pending', deploymentId: 'fixture' },
      503,
      'legacy_accounts_closed',
    ],
    [
      { mode: 'canonical', setup: 'initialized', deploymentId: 'fixture' },
      503,
      'legacy_accounts_closed',
    ],
  ])('%o', async (state, status, error) => {
    authority.currentAuthority.mockResolvedValue(state)
    const response = await request(app).get('/')
    expect(response.status).toBe(status)
    expect(response.body.error).toBe(error)
    // The reason is for the operator's log and not for a stranger.
    expect(JSON.stringify(response.body)).not.toContain('record_missing')
  })

  it('a failed read opens nothing', async () => {
    authority.currentAuthority.mockRejectedValue(new Error('fixture'))
    expect((await request(app).get('/')).status).toBe(500)
  })
})

describe('the file authority of a linked Desktop user', () => {
  const link = {
    desktopUserId: 'fixture-user',
    controlAdminId: 'fixture-admin',
    source: 'initial_setup',
    lineageId: 'fixture-lineage',
    generation: 1,
    desktopUserGeneration: 1,
    controlAdminGeneration: 1,
  }
  const resolve = (currentAuthority?: () => Promise<AuthorityState>) => {
    const resolveActiveLink = vi.fn(async () => link as never)
    return {
      resolveActiveLink,
      result: resolveExternalGfsAuthority('fixture-user', {
        linkingEnabled: true,
        resolveActiveLink,
        isDesktopUserActive: async () => true,
        ...(currentAuthority ? { currentAuthority } : {}),
      }),
    }
  }
  const ORDINARY = {
    kind: 'user-session',
    desktopUserId: 'fixture-user',
    tokenSubject: 'fixture-user',
  }

  it('is the one of an old account only while the record says legacy', async () => {
    expect(await resolve(async () => ({ mode: 'legacy' })).result).toMatchObject({
      kind: 'linked-admin',
      controlAdminId: 'fixture-admin',
    })
    for (const state of [
      { mode: 'unverifiable', reason: 'record_missing' },
      { mode: 'canonical', setup: 'initialized', deploymentId: 'fixture' },
    ] as const) {
      const closed = resolve(async () => state)
      expect(await closed.result).toEqual(ORDINARY)
      expect(closed.resolveActiveLink).not.toHaveBeenCalled()
    }
  })

  it('is unavailable when the record cannot be read', async () => {
    await expect(resolve(() => Promise.reject(new Error('fixture'))).result).rejects.toMatchObject({
      status: 503,
      code: 'gfs_authority_unavailable',
    })
  })

  it('reads the current record when the caller names no other', async () => {
    authority.currentAuthority.mockResolvedValue({
      mode: 'unverifiable',
      reason: 'record_missing',
    })
    expect(await resolve().result).toEqual(ORDINARY)
  })
})

describe('the authority a pod reads', () => {
  const configured = config.identityFloorDir

  afterEach(() => {
    config.identityFloorDir = configured
  })

  it.each<[string, (sql: string) => Promise<{ rows: unknown[] }>]>([
    ['the record says so', async () => ({ rows: [LEGACY_ROW] })],
    [
      'the migration that adds the record has not run',
      async sql => {
        if (sql.includes('schema_migrations')) return { rows: [] }
        throw Object.assign(new Error('fixture'), { code: '42P01' })
      },
    ],
  ])('is legacy without a release floor when %s', async (_name, query) => {
    config.identityFloorDir = join(tmpdir(), 'identity-floor-absent')
    const { currentAuthority } = await vi.importActual<
      typeof import('../src/services/identity/currentAuthority.js')
    >('../src/services/identity/currentAuthority.js')
    expect(await currentAuthority({ query } as never)).toEqual({ mode: 'legacy' })
  })
})
