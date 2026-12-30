import { beforeAll, describe, expect, it } from 'vitest'
import { buildGfsResourceWebLink, parseGfsResourceLink } from '@clerum/desktop-app-links'
import {
  buildGfsFileReference,
  buildGfsLocationReference,
  classifyBytes,
} from '@clerum/gfs-interaction-policy'
import {
  referencedFilesForTurnContext,
  referencedFoldersForTurnContext,
  resolveMessageReferences,
} from '../../../agent/fileReferenceResolver'
import {
  type GfscProducer,
  type GfscResource,
  gfscProducer,
  memoryStore,
} from '../../../internalTools/__tests__/gfscProducer'
import { type TurnContextInput, buildTurnContextBlock, gfsLinkInstruction } from '../turnContext'

/**
 * The link instruction and the reference-line webLinks. The lines come from
 * the real admission resolver and turn-context mappers, resolving against
 * gfs-controller's own resolve output.
 */

const BASE = 'https://profile.example.com'
const DRIVE = 'main'
const FILE_ID = '11111111-2222-4333-8444-555555555555'
const FILE_RID = FILE_ID.replace(/-/g, '')
const OLD_ID = '22222222-3333-4444-8555-666666666666'
const OLD_RID = OLD_ID.replace(/-/g, '')
const FOLDER_ID = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f'
const FOLDER_RID = FOLDER_ID.replace(/-/g, '')

function resource(overrides: Partial<GfscResource>): GfscResource {
  return {
    resourceId: FILE_ID,
    drive: DRIVE,
    parentResourceId: FOLDER_RID,
    name: 'notes.md',
    kind: 'file',
    pathCache: '/Reports/notes.md',
    version: 3,
    bytes: 12,
    blobKey: null,
    contentSha256: null,
    deletedAt: null,
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...overrides,
  }
}

const store = memoryStore([
  resource({}),
  resource({ resourceId: OLD_ID, name: 'old.md', version: 9 }),
  resource({ resourceId: FOLDER_ID, parentResourceId: null, name: 'Reports', kind: 'directory' }),
])

let producer: GfscProducer
beforeAll(async () => {
  producer = await gfscProducer()
})

function fileReference(rid: string, name: string, version: number) {
  const built = buildGfsFileReference({
    drive: DRIVE,
    resourceId: rid,
    gfsUri: `gfs://${DRIVE}/${rid}`,
    version,
    name,
    declaredMediaType: 'text/markdown',
    byteLength: 12,
    classification: classifyBytes({
      bytes: new Uint8Array(0),
      totalByteLength: 12,
      declaredMediaType: 'text/markdown',
      filename: name,
    }),
  })
  if (!built.ok) throw new Error(built.message)
  return built.value
}

function folderReference(resourceId: string) {
  const built = buildGfsLocationReference({
    drive: DRIVE,
    resourceId,
    gfsUri: `gfs://${DRIVE}/${resourceId.replace(/-/g, '')}`,
    name: 'Reports',
  })
  if (!built.ok) throw new Error(built.message)
  return built.value
}

/** Admission's view of the references: the available file, a stale one, and the folder. */
async function referenceLines(folderId = FOLDER_ID) {
  const result = await resolveMessageReferences(
    [fileReference(FILE_RID, 'notes.md', 3), fileReference(OLD_RID, 'old.md', 4)],
    [folderReference(folderId)],
    {
      resolve: async ({ uri }) => {
        const rid = uri.slice(uri.lastIndexOf('/') + 1)
        return producer.ok(await producer.statResource(store, DRIVE, rid))
      },
    }
  )
  if (!result.ok) throw new Error(`resolution failed: ${JSON.stringify(result)}`)
  return {
    referencedFiles: referencedFilesForTurnContext(result.resolutions),
    referencedFolders: referencedFoldersForTurnContext(result.locationResolutions),
  }
}

/**
 * References none of which gets a link: a stale file (named so that its quoted
 * name spells " webLink=") and a folder reference that points at a file.
 */
async function unavailableLines() {
  const result = await resolveMessageReferences(
    [fileReference(OLD_RID, 'old webLink=x.md', 4)],
    [folderReference(FILE_ID)],
    {
      resolve: async ({ uri }) => {
        const rid = uri.slice(uri.lastIndexOf('/') + 1)
        return producer.ok(await producer.statResource(store, DRIVE, rid))
      },
    }
  )
  if (!result.ok) throw new Error(`resolution failed: ${JSON.stringify(result)}`)
  return {
    referencedFiles: referencedFilesForTurnContext(result.resolutions),
    referencedFolders: referencedFoldersForTurnContext(result.locationResolutions),
  }
}

function block(extra: Partial<TurnContextInput>) {
  return buildTurnContextBlock({
    channelProfile: undefined,
    date: new Date('2026-12-01T10:00:00Z'),
    channel: { type: 'slack', sender: 'user-1' },
    ...extra,
  })
}

function line(text: string, prefix: string, needle: string): string {
  const found = text.split('\n').find(l => l.startsWith(prefix) && l.includes(needle))
  if (!found) throw new Error(`no ${prefix} line with ${needle}`)
  return found
}

function webLinkOf(text: string): string | undefined {
  const match = / webLink=("(?:[^"\\]|\\.)*")/.exec(text)
  return match ? (JSON.parse(match[1]!) as string) : undefined
}

describe('turn context EvenDrive links', () => {
  it('without a base has neither the instruction nor any webLink', async () => {
    for (const profileUiBaseUrl of [undefined, null]) {
      const text = block({ ...(await referenceLines()), profileUiBaseUrl })
      expect(text).toContain('referenced_file:')
      expect(text).toContain('referenced_folder:')
      expect(text).not.toContain('EvenDrive links always start')
      expect(text).not.toContain('webLink')
    }
  })

  it('with a base and GFS tools has the instruction, even with nothing referenced', () => {
    const text = block({ profileUiBaseUrl: BASE, gfsTools: true })
    expect(text.split('\n').filter(l => l === gfsLinkInstruction(BASE))).toHaveLength(1)
  })

  it("tells the model to get a listed entry's link with clerum__gfs_stat, only for entries it links", () => {
    const text = block({ profileUiBaseUrl: BASE, gfsTools: true, gfsStatLinkLookup: true })
    const [instruction] = text.split('\n').filter(l => l.includes('EvenDrive links always start'))
    expect(instruction).toContain(
      'A clerum__gfs_list or clerum__gfs_accessible result carries no webLink: when you need the link of one of its entries, call clerum__gfs_stat for that entry, and only for the entries you link.'
    )
    // The stat route comes before the gfsUri fallback, which it narrows.
    expect(instruction!.indexOf('clerum__gfs_stat')).toBeLessThan(
      instruction!.indexOf('cite its gfsUri')
    )
  })

  it('sends a reference line without a webLink to its name, not to a gfsUri it does not carry', async () => {
    const lines = await unavailableLines()
    const text = block({ ...lines, profileUiBaseUrl: BASE, gfsTools: true })
    const refLines = text
      .split('\n')
      .filter(l => l.startsWith('referenced_file:') || l.startsWith('referenced_folder:'))
    expect(refLines).toHaveLength(2)
    for (const refLine of refLines) {
      expect(webLinkOf(refLine)).toBeUndefined()
      expect(refLine).not.toContain('gfs://')
    }
    const [instruction] = text.split('\n').filter(l => l.includes('EvenDrive links always start'))
    expect(instruction).toContain(
      'When a clerum__gfs_* tool result gives a resource no webLink, cite its gfsUri instead.'
    )
    expect(instruction).toContain(
      'When a referenced_file or referenced_folder line has no webLink, refer to that resource by its name and do not build a gfs:// URI for it.'
    )
    expect(instruction).not.toContain('When the resource has no webLink, cite its gfsUri instead.')
  })

  it('names no clerum__gfs_stat route when the turn cannot call it', async () => {
    for (const input of [
      { profileUiBaseUrl: BASE, gfsTools: true },
      { ...(await referenceLines()), profileUiBaseUrl: BASE, gfsTools: false },
    ]) {
      const [instruction] = block(input)
        .split('\n')
        .filter(l => l.includes('EvenDrive links always start'))
      expect(instruction).toBe(gfsLinkInstruction(BASE))
      expect(instruction).not.toContain('clerum__gfs_stat')
    }
  })

  it('with a base but no GFS tools and nothing referenced has no instruction', () => {
    const text = block({ profileUiBaseUrl: BASE, gfsTools: false })
    // Witness: the block was built.
    expect(text).toContain('channel: slack')
    expect(text).not.toContain('EvenDrive links always start')
  })

  it('with a base and no GFS tools has the instruction when a reference line carries a link', async () => {
    const text = block({ ...(await referenceLines()), profileUiBaseUrl: BASE, gfsTools: false })
    expect(webLinkOf(line(text, 'referenced_file:', '"notes.md"'))).toBeDefined()
    expect(text.split('\n')).toContain(gfsLinkInstruction(BASE))
  })

  it('with a base and no GFS tools has no instruction when no reference line carries a link', async () => {
    const lines = await unavailableLines()
    expect(lines.referencedFiles.map(f => f.availability)).toEqual(['stale'])
    expect(lines.referencedFolders.map(f => f.availability)).toEqual(['not_a_folder'])
    const text = block({ ...lines, profileUiBaseUrl: BASE, gfsTools: false })
    expect(text).toContain(' webLink=x.md')
    expect(text).not.toContain('EvenDrive links always start')
  })

  it('names the only sources of a link and the origin every link starts with', async () => {
    const text = block({
      ...(await referenceLines()),
      profileUiBaseUrl: 'https://Profile.Example.com/',
    })
    const [instruction] = text.split('\n').filter(l => l.includes('EvenDrive links always start'))
    expect(instruction).toBe(gfsLinkInstruction(BASE))
    expect(instruction).toContain(`EvenDrive links always start with ${BASE}/open/files?uri=`)
    expect(instruction).toContain('clerum__gfs_* tool result')
    expect(instruction).toContain('referenced_file or referenced_folder line')
    const links = text
      .split('\n')
      .map(webLinkOf)
      .filter(link => link !== undefined)
    expect(links.length).toBeGreaterThan(0)
    for (const link of links) expect(link.startsWith(`${BASE}/open/files?uri=`)).toBe(true)
  })

  it('has no instruction and no link for a base that is not an origin', async () => {
    const text = block({ ...(await referenceLines()), profileUiBaseUrl: 'profile.example.com' })
    expect(text).toContain('referenced_file:')
    expect(text).not.toContain('EvenDrive links always start')
    expect(text).not.toContain('webLink')
  })

  it('links an available file and folder to their canonical gfs URI', async () => {
    const lines = await referenceLines()
    expect(lines.referencedFolders[0]!.resourceId).toBe(FOLDER_ID)
    const text = block({ ...lines, profileUiBaseUrl: BASE })
    const fileLink = webLinkOf(line(text, 'referenced_file:', '"notes.md"'))
    expect(parseGfsResourceLink(fileLink ?? '')?.uri).toBe(`gfs://${DRIVE}/${FILE_RID}`)
    expect(fileLink?.startsWith(`${BASE}/open/files?`)).toBe(true)
    const folderLink = webLinkOf(line(text, 'referenced_folder:', '"Reports"'))
    expect(parseGfsResourceLink(folderLink ?? '')?.uri).toBe(`gfs://${DRIVE}/${FOLDER_RID}`)
  })

  it('gives no link to a reference that is not available', async () => {
    const lines = await referenceLines()
    expect(lines.referencedFiles.map(f => f.availability)).toEqual(['available', 'stale'])
    const text = block({ ...lines, profileUiBaseUrl: BASE })
    expect(webLinkOf(line(text, 'referenced_file:', '"old.md"'))).toBeUndefined()
    // Witness: the available reference in the same block is linked.
    expect(webLinkOf(line(text, 'referenced_file:', '"notes.md"'))).toBe(
      buildGfsResourceWebLink(BASE, `gfs://${DRIVE}/${FILE_RID}`)
    )
  })

  it('gives no link to a folder that is not available', async () => {
    // The reference points at a file, so admission reports not_a_folder.
    const lines = await referenceLines(FILE_ID)
    expect(lines.referencedFolders.map(f => f.availability)).toEqual(['not_a_folder'])
    const text = block({ ...lines, profileUiBaseUrl: BASE })
    expect(webLinkOf(line(text, 'referenced_folder:', 'source=gfs'))).toBeUndefined()
    expect(text).toContain(gfsLinkInstruction(BASE))
  })
})
