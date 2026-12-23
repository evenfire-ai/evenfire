import { readFileSync } from 'node:fs'
import path from 'node:path'

interface RecordedAnswer {
  case: string
  status: number
  body: {
    servers: Array<{ name: string }>
    contextDescription?: string
    timestamp: string
  }
}

/** What the HCC inventory route answers, recorded by its own tests. */
export const hccAnswers = JSON.parse(
  readFileSync(
    path.resolve(__dirname, '../../../tests/contracts/hcc-self-mcpservers-response.json'),
    'utf8'
  )
) as { cases: RecordedAnswer[] }

export function hccAnswer(name: string): RecordedAnswer['body'] {
  const recorded = hccAnswers.cases.find(answer => answer.case === name)
  if (!recorded) throw new Error(`No recorded HCC answer named "${name}"`)
  return recorded.body
}
