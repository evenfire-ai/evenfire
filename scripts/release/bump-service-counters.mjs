#!/usr/bin/env node
// Raises service counters at release. Branches never change them; the release preparation raises,
// once, the patch of every root in counterRoots() whose code changed since the last release.
//
//   node scripts/release/bump-service-counters.mjs [--since <ref>]
//
// <ref> defaults to the highest vX.Y.Z tag (latestReleaseTag); the run prints the ref it used and
// the commit it names. "Code changed" is codeChangedFor in service-counter-roots.mjs, over the
// committed changes between <ref> and HEAD. Each counter comes from git, not from disk: a root
// whose version at HEAD equals its version at <ref> is raised by one patch, and a root already
// above <ref> is left alone. So a run after the bump is committed bumps nothing, and a run before
// that writes the same bytes again, which keeps a failed release preparation safe to re-run.
//
// bumpServiceCounters and latestReleaseTag are exported for prepare-release.mjs, which
// regenerates the release manifest itself.
// The CLI regenerates it through update-desktop-release-manifest.mjs, keeping its releaseId and
// desktopVersion, so `--validate-only` stays green.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseManifest } from './release-coordinates.mjs'
import {
  RELEASE_MANIFEST,
  bumpPatchVersion,
  codeChangedFor,
  compareVersions,
  counterRoots,
  sharedRuntimePackagesOf,
} from './service-counter-roots.mjs'

const USAGE = 'usage: node scripts/release/bump-service-counters.mjs [--since <ref>]'
// The manifest fields update-desktop-release-manifest.mjs rewrites from package.json, and the
// package.json each comes from. It carries every other field over from the file on disk.
const MANIFEST_COUNTER_PACKAGES = {
  externalRestApiVersion: 'external-rest-api/package.json',
  rpcProxyVersion: 'rpc-proxy/package.json',
}

const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+$/

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function gitFailure(error) {
  return String(error.stderr || error.message).trim()
}

// The paths, of those given, that the tree at ref holds.
function trackedAt(cwd, ref, paths) {
  const listed = git(cwd, ['ls-tree', '-z', '--full-tree', '--name-only', ref, '--', ...paths])
  return new Set(listed.split('\0').filter(Boolean))
}

function jsonAt(cwd, ref, path) {
  const raw = git(cwd, ['show', `${ref}:${path}`])
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(`cannot parse ${path} at ${ref}: ${error.message}`)
  }
}

function render(json) {
  return `${JSON.stringify(json, null, 2)}\n`
}

function readIfPresent(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : null
}

// The highest vX.Y.Z tag by version. A pre-release tag such as v1.0.0-rc.1 is not a release, and
// git's version sort ranks it above v1.0.0, so only MAJOR.MINOR.PATCH tags count. Release tags sit
// on main's merge commits, and dev contains one only once main is merged back, which has not always
// happened before the next release preparation. The nearest tag HEAD contains would then be an
// older release, against which every counter raised since reads as already raised, and a root
// changed again would go unbumped. The change list compares trees, so a tag HEAD does not contain
// still works; it is named on stderr, because a root changed only on main since that tag is bumped
// too (the safe direction). Only the tags in this clone are read: prepare-release.mjs checks that
// the tag of the release it follows is among them.
export function latestReleaseTag(cwd) {
  const [tag] = git(cwd, ['tag', '--list', 'v*', '--sort=-v:refname'])
    .split('\n')
    .filter(name => RELEASE_TAG_RE.test(name))
  if (!tag) throw new Error('no v* release tag found; pass --since <ref>')
  try {
    git(cwd, ['merge-base', '--is-ancestor', tag, 'HEAD'])
  } catch (error) {
    // Exit 1 means "not an ancestor"; anything else is a failure.
    if (error.status !== 1) throw new Error(`git merge-base failed: ${gitFailure(error)}`)
    console.error(
      `warning: ${tag} is not merged into HEAD; services changed only on main since ${tag} may be bumped too. Merge main into dev first if that is not intended.`
    )
  }
  return tag
}

// cwd is the repository root. Computes every write first and writes only when nothing refused.
export function bumpServiceCounters({ cwd, since }) {
  if (!since) throw new Error('bumpServiceCounters needs a since ref')
  let sinceCommit
  try {
    sinceCommit = git(cwd, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${since}^{commit}`,
    ]).trim()
  } catch (error) {
    throw new Error(`${since} does not name a commit: ${gitFailure(error)}`)
  }
  // --no-renames lists both sides of a rename, so a file moved to a test name or out of a root
  // still counts for the root it left. -z prints each path as it is; without it git quotes a path
  // with a non-ASCII character or a double quote, and the quote hides its root.
  const files = git(cwd, ['diff', '-z', '--no-renames', '--name-only', `${sinceCommit}..HEAD`])
    .split('\0')
    .filter(Boolean)

  const roots = counterRoots()
  const packagePaths = roots.map(root => `${root}/package.json`)
  const lockPaths = roots.map(root => `${root}/package-lock.json`)
  const atHead = trackedAt(cwd, 'HEAD', [...packagePaths, ...lockPaths])
  const atSince = trackedAt(cwd, sinceCommit, packagePaths)

  const bumped = []
  const writes = new Map()
  for (const root of roots) {
    const packagePath = `${root}/package.json`
    if (!atHead.has(packagePath)) {
      if (atSince.has(packagePath)) {
        throw new Error(
          `${packagePath} is missing at HEAD but present at ${since}; restore it, or remove ${root} from packageRoots in scripts/prettier/paths.mjs`
        )
      }
      // Neither ref has this root, as in a tree that leaves some roots out.
      continue
    }
    const head = jsonAt(cwd, 'HEAD', packagePath)
    if (!codeChangedFor(root, files, sharedRuntimePackagesOf(head, root))) continue
    // A root added since the release ships its first counter as it is.
    if (!atSince.has(packagePath)) continue

    const from = String(head.version ?? '')
    const released = String(jsonAt(cwd, sinceCommit, packagePath).version ?? '')
    if (from !== released) {
      const order = compareVersions(from, released)
      // Already raised for this release.
      if (order === 1) continue
      if (order === null) {
        // A missing version, or two prerelease labels on the same x.y.z.
        throw new Error(
          `cannot order ${packagePath} from ${released || '(no version)'} at ${since} to ${from || '(no version)'} at HEAD; bump it by hand or fix the version`
        )
      }
      throw new Error(
        `${packagePath} is ${from} at HEAD and ${released} at ${since}; service counters never go down`
      )
    }
    let to
    try {
      to = bumpPatchVersion(from)
    } catch (error) {
      throw new Error(`cannot bump ${packagePath}: ${error.message}`)
    }
    bumped.push({ root, from, to })
    writes.set(packagePath, render({ ...head, version: to }))

    const lockPath = `${root}/package-lock.json`
    if (!atHead.has(lockPath)) continue
    const lock = jsonAt(cwd, 'HEAD', lockPath)
    const next = structuredClone(lock)
    if (Object.hasOwn(next, 'version')) next.version = to
    const rootEntry = next.packages?.['']
    if (rootEntry && Object.hasOwn(rootEntry, 'version')) rootEntry.version = to
    const after = render(next)
    if (after !== render(lock)) writes.set(lockPath, after)
  }

  // A counter file that differs from HEAD holds changes this run would overwrite, or that
  // update-desktop-release-manifest.mjs would read into the manifest, unless it already holds what
  // this run writes (an earlier run for the same release).
  const counterFiles = [...packagePaths, ...lockPaths].filter(path => atHead.has(path))
  // With no paths, git diff would list every changed file in the tree.
  const dirty = counterFiles.length
    ? git(cwd, ['diff', '-z', '--no-renames', '--name-only', 'HEAD', '--', ...counterFiles])
        .split('\0')
        .filter(Boolean)
    : []
  const refused = dirty.filter(path => {
    const disk = readIfPresent(join(cwd, path))
    if (disk !== null && disk === writes.get(path)) return false
    return disk !== git(cwd, ['show', `HEAD:${path}`])
  })
  if (refused.length) {
    throw new Error(
      refused
        .map(path => `${path} has uncommitted changes; commit or discard them first`)
        .join('\n')
    )
  }

  for (const [path, content] of writes) {
    writeFileSync(join(cwd, path), content)
  }
  return { since, sinceCommit, bumped, files: [...writes.keys()] }
}

// The releaseId the regeneration keeps. The regeneration rewrites the whole file, so the manifest,
// on disk and in the index, must be as committed, or as an earlier run for this release left it:
// HEAD's text with its counters set to the package.json versions on disk.
function manifestReleaseId(cwd) {
  let headText
  try {
    headText = git(cwd, ['show', `HEAD:${RELEASE_MANIFEST}`])
  } catch (error) {
    throw new Error(`cannot read ${RELEASE_MANIFEST} at HEAD: ${gitFailure(error)}`)
  }
  let head
  try {
    head = parseManifest(headText)
  } catch (error) {
    throw new Error(`cannot parse ${RELEASE_MANIFEST} at HEAD: ${error.message}`)
  }
  if (!head) throw new Error(`${RELEASE_MANIFEST} at HEAD has no releaseManifest export`)
  if (!head.releaseId) {
    throw new Error(
      `${RELEASE_MANIFEST} at HEAD has no releaseId. update-desktop-release-manifest.mjs would write 'local' in its place; set the release's id there and commit it first`
    )
  }

  let regenerated = headText
  for (const [field, packagePath] of Object.entries(MANIFEST_COUNTER_PACKAGES)) {
    const raw = readIfPresent(join(cwd, packagePath))
    // Without it the regeneration fails on its own; only the committed text is accepted here.
    if (raw === null) continue
    let version
    try {
      version = JSON.parse(raw).version
    } catch (error) {
      throw new Error(`cannot parse ${packagePath}: ${error.message}`)
    }
    regenerated = regenerated.replace(
      new RegExp(`^(  ${field}: ')[^']*(',)$`, 'm'),
      (_, before, after) => `${before}${version}${after}`
    )
  }
  let indexText
  try {
    indexText = git(cwd, ['show', `:${RELEASE_MANIFEST}`])
  } catch {
    // Not in the index: a staged deletion, refused below.
    indexText = null
  }
  const diskText = readIfPresent(join(cwd, RELEASE_MANIFEST))
  const accepted = new Set([headText, regenerated])
  if (!accepted.has(indexText) || !accepted.has(diskText)) {
    throw new Error(
      `${RELEASE_MANIFEST} has uncommitted changes; commit or discard them first (the counter bump regenerates the whole file)`
    )
  }
  return head.releaseId
}

function main() {
  const args = process.argv.slice(2)
  if (!(args.length === 0 || (args.length === 2 && args[0] === '--since' && args[1]))) {
    throw new Error(USAGE)
  }
  const cwd = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim()
  const since = args[1] ?? latestReleaseTag(cwd)
  // Read before any counter is written, so a refusal leaves the tree as it was.
  const releaseId = manifestReleaseId(cwd)

  const { sinceCommit, bumped, files } = bumpServiceCounters({ cwd, since })
  console.log(`service counters: changes since ${since} (${sinceCommit})`)
  for (const { root, from, to } of bumped) {
    console.log(`${root}/package.json: ${from} -> ${to}`)
  }
  if (!bumped.length) console.log(`no service counters to bump since ${since}`)

  const updater = fileURLToPath(new URL('./update-desktop-release-manifest.mjs', import.meta.url))
  try {
    execFileSync(
      process.execPath,
      // --defer-desktop-release: a counter bump is not a desktop release, so desktopVersion stays.
      [updater, '--release-id', releaseId, '--defer-desktop-release'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    )
  } catch (error) {
    const written = files.length
      ? `\nThe counters are written to ${files.join(', ')}. Re-run this command once the cause is fixed (it derives the same counters from HEAD), or discard them with: git checkout HEAD -- ${files.join(' ')}`
      : ''
    throw new Error(
      `update-desktop-release-manifest.mjs could not regenerate ${RELEASE_MANIFEST}:\n${gitFailure(error)}${written}`
    )
  }
}

if (import.meta.main) {
  try {
    main()
  } catch (error) {
    console.error(`bump-service-counters: ${error.message}`)
    process.exit(1)
  }
}
