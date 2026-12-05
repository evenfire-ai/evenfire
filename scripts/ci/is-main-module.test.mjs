import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join, relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isMainModule } from './is-main-module.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const HELPER_REL_PATH = 'scripts/ci/is-main-module.mjs'

// Scripts copied standalone into container images without scripts/ci/.
// They cannot import scripts/ci/is-main-module.mjs, but must still resolve
// symlinks with realpathSync and ignore ENOENT for non-file argv[1].
const STANDALONE_CONTAINER_ALLOWLIST = new Set([
  'scripts/e2e/run-subscription-image-journeys.mjs',
  'scripts/tests/lib/subscription-image-source-context.mjs',
  'tests/e2e/fixtures/codex-subscription/approved-tools/server.mjs',
])

const SKIP_DIRS = new Set([
  '.git',
  '.next',
  '.local-notes',
  'coverage',
  'dist',
  'node_modules',
  'playwright-report',
  'test-results',
])

const SOURCE_EXTENSIONS = new Set(['.mjs', '.js', '.ts'])

function isTestFile(relPath) {
  return (
    /(?:^|\/)__tests__\//.test(relPath) ||
    /\.(?:test|spec)\.(?:mjs|js|ts|tsx)$/.test(relPath)
  )
}

function stripCommentsAndStrings(source) {
  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < source.length && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n'
        i++
      }
      i += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      out += quote
      i++
      while (i < source.length && source[i] !== quote && source[i] !== '\n') {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        i++
      }
      if (i < source.length && source[i] === quote) {
        out += quote
        i++
      }
      continue
    }
    if (ch === '`') {
      out += '`'
      i++
      while (i < source.length && source[i] !== '`') {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') out += '\n'
          i += 2
          continue
        }
        if (source[i] === '\n') out += '\n'
        i++
      }
      if (i < source.length) {
        out += '`'
        i++
      }
      continue
    }
    out += ch
    i++
  }
  return out
}

function collectSourceFiles(rootDir, currentDir = rootDir, out = []) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      collectSourceFiles(rootDir, join(currentDir, entry.name), out)
      continue
    }
    if (!entry.isFile() || !SOURCE_EXTENSIONS.has(extname(entry.name))) continue
    out.push(relative(rootDir, join(currentDir, entry.name)).replaceAll('\\', '/'))
  }
  return out
}

function referencesMainGuard(code) {
  const hasArgv1 = /\bprocess\.argv\[1\]/.test(code)
  const hasMetaUrl = /\bimport\.meta\.url\b/.test(code)
  const hasLocalHelper = /\bfunction\s+(?:invokedAsMain|isMainModule)\s*\(/.test(code)
  return hasLocalHelper || (hasArgv1 && hasMetaUrl)
}

function usesRealpathForArgv1(code) {
  return /\brealpathSync\s*\(\s*process\.argv\[1\]\s*\)/.test(code)
}

function handlesNonFileArgv1(rawSource) {
  return /['"`]ENOENT['"`]/.test(rawSource)
}

export function findMainModuleGuardViolations(rootDir) {
  const violations = []
  for (const relPath of collectSourceFiles(rootDir)) {
    if (relPath === HELPER_REL_PATH || isTestFile(relPath)) continue
    const rawSource = readFileSync(join(rootDir, relPath), 'utf8')
    const code = stripCommentsAndStrings(rawSource)
    if (!referencesMainGuard(code)) continue

    if (!usesRealpathForArgv1(code)) {
      violations.push(
        `${relPath}: unsafe main-module guard compares import.meta.url with process.argv[1] without realpathSync; import { isMainModule } from '${HELPER_REL_PATH}' instead`
      )
      continue
    }

    if (STANDALONE_CONTAINER_ALLOWLIST.has(relPath)) {
      if (!handlesNonFileArgv1(rawSource)) {
        violations.push(
          `${relPath}: standalone container main-module guard must catch ENOENT for non-file process.argv[1]`
        )
      }
      continue
    }

    violations.push(
      `${relPath}: duplicated local main-module guard; import { isMainModule } from '${HELPER_REL_PATH}' instead of defining invokedAsMain()`
    )
  }
  return violations.sort()
}

test('isMainModule matches direct paths and symlinks, and rejects non-file argv1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'is-main-module-'))
  try {
    const realDir = join(dir, 'real')
    mkdirSync(realDir)
    const target = join(realDir, 'entry.mjs')
    const other = join(realDir, 'other.mjs')
    writeFileSync(target, 'export {}\n')
    writeFileSync(other, 'export {}\n')

    const fileLink = join(dir, 'entry-link.mjs')
    symlinkSync(target, fileLink)
    const dirLink = join(dir, 'dir-link')
    symlinkSync(realDir, dirLink)

    const metaUrl = pathToFileURL(target).href
    assert.equal(isMainModule(metaUrl, target), true)
    assert.equal(isMainModule(metaUrl, fileLink), true)
    assert.equal(isMainModule(metaUrl, join(dirLink, 'entry.mjs')), true)
    assert.equal(isMainModule(pathToFileURL(fileLink).href, target), true)

    assert.equal(isMainModule(metaUrl, other), false)
    assert.equal(isMainModule(metaUrl, ''), false)
    assert.equal(isMainModule(metaUrl, undefined), false)
    assert.equal(isMainModule(metaUrl, '-e'), false)
    assert.equal(isMainModule(metaUrl, join(dir, 'does-not-exist.mjs')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('findMainModuleGuardViolations rejects raw comparisons and copy-pasted guards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'is-main-module-lint-'))
  try {
    mkdirSync(join(dir, 'scripts/ci'), { recursive: true })
    mkdirSync(join(dir, 'scripts/e2e'), { recursive: true })

    writeFileSync(
      join(dir, 'scripts/ci/is-main-module.mjs'),
      readFileSync(join(REPO_ROOT, HELPER_REL_PATH), 'utf8')
    )
    writeFileSync(
      join(dir, 'scripts/ci/good.mjs'),
      "import { isMainModule } from './is-main-module.mjs'\nif (isMainModule(import.meta.url)) {}\n"
    )
    writeFileSync(
      join(dir, 'scripts/ci/raw-url.mjs'),
      "import { pathToFileURL } from 'node:url'\nif (import.meta.url === pathToFileURL(process.argv[1]).href) {}\n"
    )
    writeFileSync(
      join(dir, 'scripts/ci/duplicated.mjs'),
      "import { realpathSync } from 'node:fs'\nimport { fileURLToPath } from 'node:url'\nfunction invokedAsMain() { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) }\n"
    )
    writeFileSync(
      join(dir, 'scripts/e2e/run-subscription-image-journeys.mjs'),
      "import { realpathSync } from 'node:fs'\nimport { fileURLToPath } from 'node:url'\nif (realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {}\n"
    )

    const violations = findMainModuleGuardViolations(dir)
    assert.equal(violations.length, 3, violations.join('\n'))
    assert.match(violations[0], /^scripts\/ci\/duplicated\.mjs: duplicated local main-module guard/)
    assert.match(violations[1], /^scripts\/ci\/raw-url\.mjs: unsafe main-module guard/)
    assert.match(
      violations[2],
      /^scripts\/e2e\/run-subscription-image-journeys\.mjs: standalone container main-module guard must catch ENOENT/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('every repository entry-point guard uses scripts/ci/is-main-module.mjs', () => {
  const violations = findMainModuleGuardViolations(REPO_ROOT)
  assert.deepEqual(violations, [], violations.join('\n'))
})
