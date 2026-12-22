import type { TestProject } from 'vitest/node'
import { installControlApiJwtTestKeys } from '../../scripts/testing/controlApiJwtTestKeys.js'

declare module 'vitest' {
  export interface ProvidedContext {
    controlApiJwtTestPrivateKeys: ReturnType<typeof installControlApiJwtTestKeys>
  }
}

export default function setup(project: TestProject): void {
  // An empty input ensures Vitest shares only synthetic keys generated for this run.
  project.provide('controlApiJwtTestPrivateKeys', installControlApiJwtTestKeys({}))
}
