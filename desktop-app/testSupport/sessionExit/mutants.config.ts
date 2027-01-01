import { mergeConfig } from 'vitest/config'
import path from 'node:path'
import base from '../../vitest.config'
import { mutants } from './mutants'

const root = path.resolve(__dirname, '../..')
const name = process.env.SESSION_EXIT_MUTANT ?? ''
const mutant = mutants[name]
if (!mutant) throw new Error(`unknown mutant: ${name}`)

export default mergeConfig(base, {
  root,
  plugins: [
    {
      name: 'session-exit-mutant',
      enforce: 'pre',
      transform(code: string, id: string) {
        if (id.split('?')[0] !== path.join(root, mutant.file)) return
        if (code.split(mutant.find).length !== 2) throw new Error('MUTANT DOES NOT APPLY')
        return code.replace(mutant.find, () => mutant.replace)
      },
    },
  ],
})
