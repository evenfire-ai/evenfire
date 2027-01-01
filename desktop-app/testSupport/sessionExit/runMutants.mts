/**
 * node testSupport/sessionExit/runMutants.mts [part of a name]
 *
 * Runs the tests of the session exits against each mutant of `mutants.ts`, and fails if one survives
 * or is found for another reason.
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { mutants } from './mutants.ts'

const root = path.resolve(import.meta.dirname, '../..')
const tests = (name: string) => `src/__tests__/main.sessionExit.${name}.test.ts`
let bad = 0
for (const [name, { cause, by }] of Object.entries(mutants)) {
  if (process.argv[2] && !name.includes(process.argv[2])) continue
  const file = by === undefined ? tests('model') : by === 'scenarios' ? tests(by) : by
  const { stdout, stderr } = spawnSync(
    'npx',
    ['vitest', 'run', '--config', 'testSupport/sessionExit/mutants.config.ts', file],
    {
      cwd: root,
      env: {
        ...process.env,
        SESSION_EXIT_MUTANT: name,
        SESSION_EXIT_CAUSE: by === undefined ? cause.source : '',
        SESSION_EXIT_RUNS: process.env.SESSION_EXIT_RUNS ?? '4000',
        NO_COLOR: '1',
      },
      encoding: 'utf8',
      timeout: 120_000,
    }
  )
  const text = stdout + stderr
  // What the model lists as broken, or the title of a test that failed.
  const found = [
    ...text.matchAll(by === undefined ? /^\+ {3}["'](.*)["'],$/gm : /FAIL .* > (.*)$/gm),
  ].map(match => match[1]!)
  const killed = found.some(problem => cause.test(problem))
  if (!killed) bad += 1
  console.log(
    `${killed ? 'found   ' : 'SURVIVES'} ${name} by ${by ?? 'the model'}: ${found.join(' | ') || text.slice(-300)}`
  )
}
process.exitCode = bad ? 1 : 0
