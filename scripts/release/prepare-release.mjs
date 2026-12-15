#!/usr/bin/env node
// The one release-cut writer. Writes every coordinate in the table, then
// delegates the manifest to update-desktop-release-manifest.mjs rather than
// duplicating its renderer.
//
//   node scripts/release/prepare-release.mjs --version 0.6.0 --release-id <id> \
//        [--minimum-desktop-version 0.6.0] [--service-counters | --no-service-counters] \
//        [--since <ref>]
//
// Before any coordinate is written it raises, once, the counter of every service whose code
// changed since <ref> (default: the highest vX.Y.Z tag), through bumpServiceCounters, and prints
// the ref and the commit it names. Without --since, the tag of the release this one follows,
// v<committed desktop version>, must be in the clone. A release X.Y.0 bumps unless
// --no-service-counters is given. A patch release X.Y.Z, Z > 0, must name its lane: one cut from
// main (the hotfix lane) passes --no-service-counters and ships the counters it finds; one
// prepared on dev passes --service-counters.
import { execFileSync, execFileSync as run } from 'node:child_process'
import process from 'node:process'
import { bumpServiceCounters, latestReleaseTag } from './bump-service-counters.mjs'
import {
  COORDINATES,
  SEMVER_RE,
  argValue,
  compareVersions,
  writtenCoordinatePaths,
} from './release-coordinates.mjs'

const ROOT = process.cwd()

// The monotonic guard below must compare against the last COMMITTED desktop
// version, not the working file. A cut that failed after writing package.json
// leaves the new version on disk; comparing against that makes re-running the
// very command this script and validate-release-tag.mjs tell you to run fail
// with "not greater than", which is a dead end.
function committedDesktopVersion() {
  try {
    const raw = run('git', ['show', 'HEAD:desktop-app/package.json'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return JSON.parse(raw).version
  } catch {
    return null
  }
}

const USAGE =
  'usage: node scripts/release/prepare-release.mjs --version X.Y.Z --release-id <id> ' +
  '[--minimum-desktop-version X.Y.Z] [--service-counters | --no-service-counters] [--since <ref>]'

function die(message) {
  console.error(message)
  process.exit(1)
}

// Whether this clone has the tag. show-ref exits 1 for a missing ref; any other failure is git's.
function hasTag(tag) {
  try {
    run('git', ['show-ref', '--verify', '--quiet', `refs/tags/${tag}`], {
      cwd: ROOT,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    return true
  } catch (error) {
    if (error.status === 1) return false
    die(
      `git show-ref failed looking for tag ${tag}: ${String(error.stderr || error.message).trim()}`
    )
  }
}

// The value of an optional flag. argValue gives undefined for a flag given last, which for these
// would read as "not given" and silently fall back: the default release tag for --since, the
// manifest's current floor for --minimum-desktop-version. --version and --release-id need no
// such guard: a missing value fails their own checks below.
function optionalValue(name) {
  if (!process.argv.includes(name)) return ''
  const value = argValue(name)
  if (!value || value.startsWith('-')) die(`${name} needs a value\n${USAGE}`)
  return value
}

const version = argValue('--version')
const releaseId = argValue('--release-id')
const minimumDesktopVersion = optionalValue('--minimum-desktop-version')
const since = optionalValue('--since')
const withCounters = process.argv.includes('--service-counters')
const withoutCounters = process.argv.includes('--no-service-counters')

if (withCounters && withoutCounters) {
  die(`--service-counters and --no-service-counters cannot both be given\n${USAGE}`)
}
if (withoutCounters && since) {
  die(`--since names the base of the counter bump, which --no-service-counters skips\n${USAGE}`)
}

if (!SEMVER_RE.test(version)) {
  die(`--version must be MAJOR.MINOR.PATCH, got: ${version || '(missing)'}`)
}

// The version alone does not say where a patch release is cut: v0.8.1 was prepared on dev, v0.12.1
// on main. A patch release cut from main must not bump counters, because the hotfix lane ships
// main's tree under the counters it finds, so the operator says which lane this is.
if (Number(version.split('.')[2]) > 0 && !withCounters && !withoutCounters) {
  die(
    `--version ${version} is a patch release; say whether it bumps service counters:\n` +
      `  a patch release cut from main (the hotfix lane) passes --no-service-counters;\n` +
      `  a patch release prepared on dev passes --service-counters.`
  )
}

// releaseId is required, never defaulted. update-desktop-release-manifest.mjs
// falls back to the string 'local', which would ship in a customer-facing
// manifest if this script stayed silent.
if (!releaseId) {
  die('--release-id is required (it reaches a customer-facing manifest)')
}

if (minimumDesktopVersion && !SEMVER_RE.test(minimumDesktopVersion)) {
  die(`--minimum-desktop-version must be MAJOR.MINOR.PATCH, got: ${minimumDesktopVersion}`)
}

// Range-check the floor BEFORE writing anything. The delegated updater rejects
// a floor above desktopVersion, and discovering that after the coordinate loop
// has already written package.json leaves the tree half-cut.
if (minimumDesktopVersion && compareVersions(minimumDesktopVersion, version) > 0) {
  die(
    `--minimum-desktop-version ${minimumDesktopVersion} is greater than --version ${version}. ` +
      `The floor is a compatibility minimum; it can never exceed the release itself.`
  )
}

const onDisk = COORDINATES.find(c => c.name === 'desktop-app/package.json').read(ROOT)
const current = committedDesktopVersion() ?? onDisk
if (compareVersions(version, current) <= 0) {
  die(`--version ${version} is not greater than the current desktop version ${current}`)
}

// The default base is the highest vX.Y.Z tag in this clone. Release tags sit on main's merge
// commits, so a clone that fetched only dev can lack the newest: the base would then be an older
// release, every counter the newest one raised would read as already raised, and a service changed
// again would go unbumped. The newest release is the one this follows, v<committed desktop
// version>, so its tag must be here.
if (!withoutCounters && !since && !hasTag(`v${current}`)) {
  die(
    `tag v${current}, the release this one follows, is not in this clone, so the counter bump ` +
      `cannot tell what that release raised. Fetch the tags with \`git fetch origin --tags\`, ` +
      `or pass --since <ref>.`
  )
}

// Service counters are raised here, at the release, and never on a branch; a release given
// --no-service-counters raises none. This runs before any coordinate is written so a refusal
// (uncommitted counter files, no release tag) leaves the tree untouched. It does not refuse an
// edited release manifest, as bump-service-counters.mjs's CLI does: the manifest call below takes
// the releaseId from --release-id, not from the file, and re-running a cut that is not committed
// yet finds the manifest already rewritten, with the new desktopVersion, which that guard would
// refuse. That call picks the bumped counters up from package.json. A failure inside it still
// reports whatever this wrote, in bumpedPaths.
let bumpedPaths = []
if (withoutCounters) {
  console.log(
    'service counters not bumped: --no-service-counters was given, so this release keeps the counters committed here'
  )
} else {
  try {
    const result = bumpServiceCounters({ cwd: ROOT, since: since || latestReleaseTag(ROOT) })
    bumpedPaths = result.files
    console.log(`service counters: changes since ${result.since} (${result.sinceCommit})`)
    for (const { root, from, to } of result.bumped) {
      console.log(`bumped ${root} ${from} -> ${to}`)
    }
  } catch (error) {
    die(error.message)
  }
}

// Checked BEFORE the first coordinate write, so a coordinate table that cannot
// describe what it is about to touch stops the cut instead of producing a
// half-cut tree plus a recovery instruction that would not fully undo it.
try {
  writtenCoordinatePaths()
} catch (error) {
  // The counter bump above has already written bumpedPaths.
  die(
    bumpedPaths.length
      ? `${error.message}\nThe counter bump already wrote ${bumpedPaths.join(', ')}; discard with \`git checkout -- ${bumpedPaths.join(' ')}\` or re-run once the cause is fixed.`
      : error.message
  )
}

// What a cut that stopped part-way has written, and both ways out. written is every file written
// so far, the counter files first, in the order they were written.
function halfCut(written, cause) {
  return (
    `The release cut for ${version} wrote ${written.join(', ')}, then ${cause}.\n` +
    `The tree is half-cut. Either re-run this same command once the cause is fixed ` +
    `(it compares against the last committed version, so re-running is safe), ` +
    `or discard with \`git checkout -- ${written.join(' ')}\`.`
  )
}

// Every file the cut has written. Each coordinate is added once its write returns, so a write that
// throws (a ghcr component with no newTag row, say) is reported with what came before it.
const written = [...bumpedPaths]
for (const coordinate of COORDINATES) {
  // Rows without a write are owned by the delegated updater below.
  if (!coordinate.write) continue
  try {
    coordinate.write(ROOT, version)
  } catch (error) {
    die(
      written.length
        ? halfCut(written, `writing ${coordinate.name} failed (${error.message})`)
        : error.message
    )
  }
  written.push(coordinate.path)
}

const manifestArgs = [
  'scripts/release/update-desktop-release-manifest.mjs',
  '--release-id',
  releaseId,
]
if (minimumDesktopVersion) {
  manifestArgs.push('--minimum-desktop-version', minimumDesktopVersion)
}
try {
  execFileSync('node', manifestArgs, { cwd: ROOT, stdio: 'inherit' })
} catch (error) {
  // The coordinate loop above has already written every path in written.
  // Say so, rather than leaving a raw stack trace and a half-written tree.
  //
  // The list is DERIVED from the coordinate table, not typed out here. The
  // hardcoded version named the two desktop files and never learned about the
  // ghcr pin, so following the discard command reverted the version and left
  // the pin bumped -- still half-cut, by the command offered to un-cut it.
  die(halfCut(written, `the manifest update failed (${error.message})`))
}

console.log(`prepared release ${version}`)
