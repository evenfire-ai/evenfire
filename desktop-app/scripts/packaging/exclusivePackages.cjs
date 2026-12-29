// Packages that a packaged Desktop app does not need at runtime because only a
// renderer-bundled dependency reaches them (spec 140 r3, C1).
//
// `mermaid` is a production dependency so that `npm audit --omit=dev` keeps
// covering it, but the renderer gets it from the Vite bundle in `ui-dist`; the
// main process never requires it. This module reads `package-lock.json` and
// returns every installed package path reachable from the excluded roots and
// from no other production dependency, so packaging can drop exactly those.
//
// Resolution follows npm's on-disk layout as recorded in the lockfile: a
// dependency `name` of the package at `node_modules/a/node_modules/b` resolves
// to the nearest `…/node_modules/name` walking up to the top-level
// `node_modules`. Linked `file:` packages resolve from their own entry, then
// from the top level (packaging copies them into `node_modules`).
'use strict'

const fs = require('node:fs')
const nodePath = require('node:path')

const RUNTIME_DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies']

function dependencyNames(entry) {
  const names = new Set()
  for (const field of RUNTIME_DEPENDENCY_FIELDS) {
    for (const name of Object.keys(entry[field] ?? {})) names.add(name)
  }
  return names
}

function resolveFrom(packages, fromPath, name) {
  let base = fromPath
  for (;;) {
    const candidate = base ? `${base}/node_modules/${name}` : `node_modules/${name}`
    if (packages[candidate]) return candidate
    if (!base) return null
    const index = base.lastIndexOf('/node_modules/')
    base = index === -1 ? '' : base.slice(0, index)
  }
}

/** The installed package path a `node_modules/…` key really points at. */
function realEntry(packages, path) {
  const entry = packages[path]
  if (entry?.link && typeof entry.resolved === 'string' && packages[entry.resolved]) {
    return { path: entry.resolved, entry: packages[entry.resolved] }
  }
  return { path, entry }
}

function closure(packages, startPaths) {
  const seen = new Set()
  const queue = [...startPaths]
  while (queue.length > 0) {
    const path = queue.pop()
    if (seen.has(path)) continue
    seen.add(path)
    const real = realEntry(packages, path)
    if (!real.entry) continue
    for (const name of dependencyNames(real.entry)) {
      // A linked package resolves from itself first, then from the top level.
      const target = resolveFrom(packages, real.path, name) ?? resolveFrom(packages, path, name)
      if (target) queue.push(target)
    }
  }
  return seen
}

/**
 * Installed package paths (lockfile keys such as `node_modules/mermaid`) that
 * only `excludedRoots` reach among the root package's production dependencies.
 * Throws when the lockfile does not describe an installed root dependency, so a
 * stale or foreign lockfile can never silently drop a needed package.
 */
function computeExclusivePackagePaths(lockfile, excludedRoots) {
  const packages = lockfile?.packages
  if (!packages || !packages['']) {
    throw new Error('package-lock.json has no `packages` map (lockfileVersion 2+ is required)')
  }
  const root = packages['']
  const productionRoots = new Set([
    ...Object.keys(root.dependencies ?? {}),
    ...Object.keys(root.optionalDependencies ?? {}),
  ])
  for (const name of excludedRoots) {
    if (!productionRoots.has(name)) {
      throw new Error(
        `${name} is not a production dependency of ${root.name ?? 'the root package'}`
      )
    }
  }
  const pathOf = name => {
    const path = resolveFrom(packages, '', name)
    if (!path) throw new Error(`package-lock.json does not install ${name}`)
    return path
  }
  const kept = closure(
    packages,
    [...productionRoots].filter(name => !excludedRoots.includes(name)).map(pathOf)
  )
  const reachedOnlyThroughExcluded = closure(packages, excludedRoots.map(pathOf))
  return [...reachedOnlyThroughExcluded]
    .filter(path => !kept.has(path) && path.startsWith('node_modules/'))
    .sort()
}

/**
 * Removes the packages only `excludedRoots` reach from a staged app directory
 * (`buildPath` holds the app's `package.json` and `node_modules`), before it is
 * archived. Returns the removed lockfile paths. Refuses any path that would
 * leave `buildPath/node_modules`.
 */
function removeExclusivePackages(buildPath, lockfile, excludedRoots) {
  const modulesRoot = nodePath.resolve(buildPath, 'node_modules')
  const removed = []
  for (const lockPath of computeExclusivePackagePaths(lockfile, excludedRoots)) {
    const target = nodePath.resolve(buildPath, ...lockPath.split('/'))
    if (!target.startsWith(modulesRoot + nodePath.sep)) {
      throw new Error(`refusing to remove ${lockPath}: outside node_modules`)
    }
    if (!fs.existsSync(target)) continue
    fs.rmSync(target, { recursive: true, force: true })
    removed.push(lockPath)
  }
  return removed
}

module.exports = { computeExclusivePackagePaths, removeExclusivePackages }
