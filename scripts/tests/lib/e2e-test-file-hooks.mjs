// `node --import <this file> <test file>` loads a Vitest or Playwright test file without either:
// their functions do nothing, except that Playwright's beforeAll runs at once. So only what a file
// does before its first test happens. Used by scripts/tests/e2e-safe-target.test.mjs.
import { registerHooks } from 'node:module'

const STAND_IN = `
const nothing = new Proxy(function () {}, { get: () => nothing, apply: () => nothing })
export const describe = nothing, it = nothing, expect = nothing, vi = nothing
export const beforeAll = nothing, afterAll = nothing, beforeEach = nothing, afterEach = nothing
export const test = new Proxy(nothing, {
  get: (_target, name) => (name === 'beforeAll' ? hook => hook() : nothing),
})
export const KubeConfig = nothing, CoreV1Api = nothing
// Types that a file imports without saying so.
export const Browser = nothing, Page = nothing`
// Playwright runs its files as CommonJS.
globalThis.__dirname = import.meta.dirname
const packages = new Set(['vitest', '@playwright/test', '@kubernetes/client-node'])

registerHooks({
  resolve(specifier, context, next) {
    if (packages.has(specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(STAND_IN)}`, shortCircuit: true }
    }
    // Loaded with require() and not used before the first test, so any module will do.
    if (specifier === 'jsonwebtoken') return next('node:util', context)
    // TypeScript names a .ts file as .js, and Playwright files leave the ending out.
    const candidates = specifier.startsWith('.')
      ? [specifier.replace(/\.js$/, '.ts'), `${specifier}.ts`, specifier]
      : [specifier]
    for (const candidate of candidates.slice(0, -1)) {
      try {
        return next(candidate, context)
      } catch (error) {
        if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
      }
    }
    return next(candidates.at(-1), context)
  },
})
