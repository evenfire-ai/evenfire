import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { DEPLOYMENT_ID } from './deploymentId.js'

export const ACTIVATION_USAGE = `usage: activateUnifiedIdentity.js --deployment <id> --evidence <file, or - for the standard input> [--dry-run]
       activateUnifiedIdentity.js --deployment <id> --status
Only exit code 0 is certain. After every other end, --status says where the installation stands.`

/**
 * The command was called in a wrong way. The message says what was wrong, if that is
 * known, and how to call it. It never repeats what was given.
 */
export class ActivationUsageError extends Error {
  constructor(problem?: string) {
    super(problem ? `${problem}\n${ACTIVATION_USAGE}` : ACTIVATION_USAGE)
    this.name = 'ActivationUsageError'
  }
}

/** Thousands of administrators fit in it. */
const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024

export type ActivationCall =
  | { deploymentId: string; action: 'status' }
  | { deploymentId: string; action: 'activate' | 'dry_run'; evidenceFile: string }

export function parseActivationCall(args: string[]): ActivationCall {
  let given
  try {
    given = parseArgs({
      args,
      options: {
        deployment: { type: 'string', multiple: true },
        evidence: { type: 'string', multiple: true },
        'dry-run': { type: 'boolean', multiple: true },
        status: { type: 'boolean', multiple: true },
      },
    }).values
  } catch {
    // Its message repeats what was given.
    throw new ActivationUsageError()
  }
  const once = (values: string[] | undefined) => {
    const value = values?.length === 1 ? values[0]!.trim() : ''
    if (!value) throw new ActivationUsageError()
    return value
  }
  const deploymentId = once(given.deployment)
  if (!DEPLOYMENT_ID.test(deploymentId)) {
    throw new ActivationUsageError(
      '--deployment must be 1 to 128 letters, digits, dots, underscores or hyphens'
    )
  }
  const isDryRun = given['dry-run'] !== undefined
  if (given.status !== undefined) {
    if (given.evidence !== undefined || isDryRun) throw new ActivationUsageError()
    return { deploymentId, action: 'status' }
  }
  const evidenceFile = once(given.evidence)
  return { deploymentId, action: isDryRun ? 'dry_run' : 'activate', evidenceFile }
}

async function readAll(input: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk as Buffer | string)
    size += bytes.length
    if (size > MAX_EVIDENCE_BYTES) throw new ActivationUsageError('the evidence is too long')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}

/** The JSON of the evidence as it is. What has to be in it is checked by the switch. */
export async function readEvidenceFile(
  file: string,
  input: NodeJS.ReadableStream
): Promise<unknown> {
  let bytes: Buffer
  if (file === '-') {
    bytes = await readAll(input)
  } else {
    try {
      bytes = await readFile(file)
    } catch {
      // The reason has the path, which is what was given.
      throw new ActivationUsageError('the evidence file cannot be read')
    }
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
  } catch {
    // The message of the parser quotes the text.
    throw new ActivationUsageError('the evidence must be JSON in UTF-8')
  }
}
