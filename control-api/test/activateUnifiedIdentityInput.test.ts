import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  ACTIVATION_USAGE,
  ActivationUsageError,
  parseActivationCall,
  readEvidenceFile,
} from '../src/activateUnifiedIdentityInput.js'

const MARK = 'zanzibar'

function refusalOf(args: string[]): string | null {
  try {
    parseActivationCall(args)
    return null
  } catch (error) {
    if (!(error instanceof ActivationUsageError)) throw error
    return error.message
  }
}

const DEPLOYMENT = ['--deployment', 'fixture-deployment']
const EVIDENCE = ['--evidence', '/fixture/evidence.json']

describe('the call of the switch', () => {
  it('is a switch, a dry run or the question where it stands', () => {
    const deploymentId = 'fixture-deployment'
    const evidenceFile = '/fixture/evidence.json'
    expect(parseActivationCall([...DEPLOYMENT, ...EVIDENCE])).toEqual({
      deploymentId,
      action: 'activate',
      evidenceFile,
    })
    expect(parseActivationCall([...DEPLOYMENT, ...EVIDENCE, '--dry-run'])).toEqual({
      deploymentId,
      action: 'dry_run',
      evidenceFile,
    })
    expect(parseActivationCall([...DEPLOYMENT, '--status'])).toEqual({
      deploymentId,
      action: 'status',
    })
  })

  it.each([
    ['nothing', []],
    ['no installation', EVIDENCE],
    ['neither evidence nor --status', DEPLOYMENT],
    ['a dry run without evidence', [...DEPLOYMENT, '--dry-run']],
    ['--status and evidence', [...DEPLOYMENT, ...EVIDENCE, '--status']],
    ['--status and a dry run', [...DEPLOYMENT, '--status', '--dry-run']],
    ['two installations', [...DEPLOYMENT, ...DEPLOYMENT, ...EVIDENCE]],
    ['two files', [...DEPLOYMENT, ...EVIDENCE, ...EVIDENCE]],
    ['a blank file', [...DEPLOYMENT, '--evidence', ' ']],
    ['an option that skips a check', [...DEPLOYMENT, ...EVIDENCE, `--ignore-${MARK}`]],
    ['a word more', [...DEPLOYMENT, ...EVIDENCE, MARK]],
  ])('with %s gets the usage, and nothing of what was given', (_name, args) => {
    expect(refusalOf(args)).toBe(ACTIVATION_USAGE)
  })

  it('takes the id of an installation in its form only', () => {
    for (const id of ['a', 'a.b_c-D9', 'x'.repeat(128)]) {
      expect(refusalOf(['--deployment', id, ...EVIDENCE])).toBeNull()
    }
    for (const id of ['.a', 'a b', `${MARK}/x`, 'x'.repeat(129), 'ä']) {
      const refusal = refusalOf(['--deployment', id, ...EVIDENCE])
      expect(refusal).toMatch(/^--deployment must be/)
      expect(refusal).not.toContain(MARK)
    }
  })
})

describe('the evidence file', () => {
  let folder: string
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'activation-evidence-'))
  })
  afterAll(() => rm(folder, { recursive: true, force: true }))

  const nothing = () => Readable.from([])

  it('is JSON in a file, or on the standard input', async () => {
    const file = join(folder, 'evidence.json')
    await writeFile(file, '{"fixture":"ä"}')
    expect(await readEvidenceFile(file, nothing())).toEqual({ fixture: 'ä' })
    // A letter can come in two parts.
    const bytes = Buffer.from('{"fixture":"ä"}')
    const input = Readable.from([bytes.subarray(0, 13), bytes.subarray(13)])
    expect(await readEvidenceFile('-', input)).toEqual({ fixture: 'ä' })
  })

  it('is not repeated when it cannot be read', async () => {
    const refusal = async (file: string, input = nothing()) => {
      const error = await readEvidenceFile(file, input).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(ActivationUsageError)
      expect((error as Error).message).not.toContain(MARK)
      return (error as Error).message
    }
    expect(await refusal(join(folder, MARK))).toMatch(/^the evidence file cannot be read/)
    expect(await refusal(folder)).toMatch(/^the evidence file cannot be read/)
    expect(await refusal('-')).toMatch(/must be JSON/)
    expect(await refusal('-', Readable.from([`{"${MARK}`]))).toMatch(/must be JSON/)
    expect(await refusal('-', Readable.from([Buffer.from([0x22, 0xe4, 0x22])]))).toMatch(
      /must be JSON in UTF-8/
    )
  })

  it('is not read to an end that does not come', async () => {
    const endless = Readable.from(
      (function* () {
        for (;;) yield 'x'.repeat(1024 * 1024)
      })()
    )
    await expect(readEvidenceFile('-', endless)).rejects.toThrow(/too long/)
  })
})
