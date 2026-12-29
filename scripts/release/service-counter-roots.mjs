import { packageRoots } from '../prettier/paths.mjs'

// Which package roots carry a version counter, and what counts as a change to one. The release
// preparation script and validate-release-version-bumps.mjs both read this file, so the rule is
// stated once.

// Prebuilt runtime packages a service ships through a `file:` dependency. A change to one counts
// for every root whose package.json declares it, because it reaches that root's image.
export const SHARED_RUNTIME_PACKAGES = ['packages/jwt-key-policy/', 'packages/desktop-app-links/']
export const RELEASE_MANIFEST = 'external-rest-api/src/releaseManifest.ts'

// Test code and Markdown under a service. A running service loads neither, so a change to them
// alone leaves what the service does as it was. channel-reader and external-rest-api compile
// the test files under src/ into dist/, so their images hold them; no production module imports
// them.
export const NOT_LOADED = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$|\.testFixtures\.ts$|\.md$/
export const TEST_DIRECTORIES = ['test/', 'tests/', 'e2e/']
// Dev-only files at a service's root. No running image contains them; the same names lower
// down count. DEV_DIRECTORIES names the services whose scripts/ is dev-only as well. Every other
// file under a service counts: lockfiles, Dockerfiles, next.config.js and public/ all reach the
// image.
export const DEV_ONLY_ROOT_FILE = /^(Makefile|makefile|vitest\.config\.[^/]+|\.env\.example)$/
export const DEV_DIRECTORIES = {
  'control-api': ['scripts/'],
  'mcp-host': ['scripts/'],
  'workflow-recipes': ['scripts/'],
}

export function counterRoots() {
  return [...packageRoots].sort()
}

// A file counts only for the innermost counter root that holds it: a change under
// mcp-servers/web-search is that root's, not mcp-servers'.
// sharedPackages: the SHARED_RUNTIME_PACKAGES the root declares (sharedRuntimePackagesOf).
export function codeChangedFor(root, files, sharedPackages = []) {
  const prefixes = [`${root}/`, ...sharedPackages]
  const nestedRoots = counterRoots().filter(other => other.startsWith(`${root}/`))
  const ignoredPrefixes = [
    ...[...TEST_DIRECTORIES, ...(DEV_DIRECTORIES[root] ?? [])].map(
      directory => `${root}/${directory}`
    ),
    ...nestedRoots.map(nested => `${nested}/`),
  ]
  return files.some(filePath => {
    if (filePath === RELEASE_MANIFEST) return false
    if (ignoredPrefixes.some(prefix => filePath.startsWith(prefix))) return false
    if (NOT_LOADED.test(filePath)) return false
    if (
      filePath.startsWith(`${root}/`) &&
      DEV_ONLY_ROOT_FILE.test(filePath.slice(root.length + 1))
    ) {
      return false
    }
    return prefixes.some(prefix => filePath.startsWith(prefix))
  })
}

// The SHARED_RUNTIME_PACKAGES that a `file:` dependency of the package resolves to, from its root.
export function sharedRuntimePackagesOf(packageJson, root) {
  const declared = new Set()
  for (const spec of Object.values(packageJson?.dependencies ?? {})) {
    if (typeof spec !== 'string' || !spec.startsWith('file:')) continue
    const resolved = []
    for (const part of `${root}/${spec.slice(5)}`.split('/')) {
      if (part === '' || part === '.') continue
      if (part === '..') resolved.pop()
      else resolved.push(part)
    }
    const prefix = `${resolved.join('/')}/`
    if (SHARED_RUNTIME_PACKAGES.includes(prefix)) declared.add(prefix)
  }
  return [...declared]
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/

export function bumpPatchVersion(version) {
  const match = version.match(VERSION)
  if (!match) {
    throw new Error(`Unsupported version format: ${version}`)
  }
  const [, major, minor, patch, prerelease = '', build = ''] = match
  return `${major}.${minor}.${Number(patch) + 1}${prerelease}${build}`
}

// Orders the x.y.z cores. Equal cores: no prerelease sorts above one with it; two different
// prereleases, or a value that does not parse, cannot be ordered (null).
export function compareVersions(a, b) {
  const left = typeof a === 'string' ? a.match(VERSION) : null
  const right = typeof b === 'string' ? b.match(VERSION) : null
  if (!left || !right) return null
  for (let i = 1; i <= 3; i++) {
    const delta = Number(left[i]) - Number(right[i])
    if (delta !== 0) return delta > 0 ? 1 : -1
  }
  const leftPre = left[4] ?? ''
  const rightPre = right[4] ?? ''
  if (leftPre === rightPre) return 0
  if (!leftPre) return 1
  if (!rightPre) return -1
  return null
}
