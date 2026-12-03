#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { RELEASE_MANIFEST, compareVersions, counterRoots } from './service-counter-roots.mjs'

const previousRef = argValue('--previous')
const currentRef = argValue('--current') || 'HEAD'
const allServices = process.argv.includes('--all-services')

// Service counters, the package.json versions of the roots counterRoots() returns, move only at
// release: scripts/release/bump-service-counters.mjs raises them in the release preparation, the
// change that raises desktop-app's version. Branches leave them alone, so two branches can no
// longer reach the same number for different code.
// In both modes a counter never goes down, or moves to a version this check cannot order against
// the base: a lower number would name a tree it has already named.
// --all-services, which the required repo-hygiene job runs on a pull request's merge result
// against dev's tip, also refuses any other counter change outside a release preparation. The
// push leg runs without it: after a merge there is no branch left to reset.
// The tests that run a copy of this file in a fixture copy service-counter-roots.mjs and
// scripts/prettier/paths.mjs with it.
const RELEASE_VERSION_PATH = 'desktop-app/package.json'
// The roots whose versions update-desktop-release-manifest.mjs writes into RELEASE_MANIFEST.
// Resetting one of them leaves the manifest naming the version it was reset from.
const RELEASE_MANIFEST_ROOTS = ['external-rest-api', 'rpc-proxy']

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : ''
}

function git(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function existsAt(ref, filePath) {
  return git(['ls-tree', '--full-tree', '--name-only', ref, '--', filePath]) !== ''
}

function packageVersionAt(ref, filePath) {
  const raw = git(['show', `${ref}:${filePath}`])
  return String(JSON.parse(raw).version || '')
}

function previousCommit() {
  return git(['rev-parse', '--verify', `${previousRef}^{commit}`])
}

// How to put a counter back to the base's version, and for a counter the release manifest carries,
// how to restore the manifest too. The base as a commit: CI passes HEAD^1, which on the author's
// branch names another commit.
function resetHint(root, previousVersion) {
  const manifestHint = RELEASE_MANIFEST_ROOTS.includes(root)
    ? `, then restore the release manifest: git checkout ${previousCommit()} -- ${RELEASE_MANIFEST}`
    : ''
  return `Reset it with: (cd ${root} && npm version --no-git-tag-version ${previousVersion})${manifestHint}`
}

// A release preparation raises desktop-app's version. A change that lowers it, leaves it, or
// adds or removes the file is not one.
function isReleasePreparation() {
  if (!existsAt(previousRef, RELEASE_VERSION_PATH) || !existsAt(currentRef, RELEASE_VERSION_PATH)) {
    return false
  }
  const previousVersion = packageVersionAt(previousRef, RELEASE_VERSION_PATH)
  const currentVersion = packageVersionAt(currentRef, RELEASE_VERSION_PATH)
  return compareVersions(currentVersion, previousVersion) === 1
}

if (!previousRef || /^0+$/.test(previousRef)) {
  console.log('Skipping version bump validation because no previous commit is available.')
  process.exit(0)
}

const releasePreparation = allServices && isReleasePreparation()
const failures = []

for (const root of counterRoots()) {
  const packagePath = `${root}/package.json`
  // A root the base does not have yet has no counter to compare, so one change can add it.
  if (!existsAt(previousRef, packagePath)) continue
  if (!existsAt(currentRef, packagePath)) {
    failures.push(
      `${packagePath} is missing at ${currentRef}; restore it, or remove ${root} from packageRoots in scripts/prettier/paths.mjs`
    )
    continue
  }

  const previousVersion = packageVersionAt(previousRef, packagePath)
  const currentVersion = packageVersionAt(currentRef, packagePath)
  if (previousVersion === currentVersion) continue

  const order = compareVersions(currentVersion, previousVersion)
  if (order === -1 || order === null) {
    failures.push(
      `${packagePath} went from ${previousVersion} to ${currentVersion}; service counters never go down. ${resetHint(root, previousVersion)}`
    )
    continue
  }
  if (allServices && !releasePreparation) {
    failures.push(
      `${packagePath} version changed from ${previousVersion} to ${currentVersion} outside a release preparation. Service counters are bumped only by scripts/release/bump-service-counters.mjs at release. ${resetHint(root, previousVersion)}`
    )
  }
}

// A failure quotes versions from package.json. The runner reads every output line that starts
// with :: as a workflow command, so a newline in a version could start a command of its own.
// These are the characters the runner decodes in a command's message.
function annotationMessage(text) {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}

if (failures.length) {
  for (const failure of failures) {
    console.error(`::error::${annotationMessage(failure)}`)
  }
  process.exit(1)
}

console.log('Release package version bumps are valid.')
