import type { TestProject } from 'vitest/node'
import { createJwtTestKeys } from './fixtures/jwtTestKeys.js'

declare module 'vitest' {
  export interface ProvidedContext {
    controlApiUnitJwtTestKeys: ReturnType<typeof createJwtTestKeys>
  }
}

export default function setup(project: TestProject): void {
  project.provide('controlApiUnitJwtTestKeys', createJwtTestKeys())
}
