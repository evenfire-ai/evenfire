import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Test source owns these references. Several references can select the same
// producer, which is installed once in the established order.
const references = [
  // Tests that execute channel-reader source resolve its package imports from its own install.
  ['channel-reader/src/', 'channel-reader'],
  // A test that runs channel-reader source resolves that source's package imports
  // (for example `@slack/web-api`) from channel-reader/node_modules.
  ['channel-reader/src/', 'channel-reader'],
  ['control-api/test/fixtures/', 'control-api'],
  // External REST executes Control API source. Other consumers may read or mock it.
  ['control-api/src/', 'control-api', 'external-rest-api'],
  ['profile-ui/app/', 'profile-ui'],
  ['profile-ui/lib/', 'profile-ui'],
  ['rpc-proxy/node_modules/.bin/tsx', 'rpc-proxy'],
  ['workflow-recipes/src/', 'workflow-recipes'],
  ['gfs-controller/src/', 'gfs-controller'],
]
const producerOrder = [
  'channel-reader',
  'control-api',
  'external-rest-api',
  'profile-ui',
  'rpc-proxy',
  'workflow-recipes',
  'gfs-controller',
  'workspace-files-controller',
]
const commentLine = /^[\t\v\f\r ]*(?:\/\/|\/\*|\*)/
// Test helpers that renderer tests import load sibling sources through a URL so
// the renderer typecheck does not take them in. The import can span lines, and
// a line can open with the `/* @vite-ignore */` comment before the URL.
const codeAfterBlockComment = /^[\t\v\f\r ]*\/\*(?:(?!\*\/).)*\*\/\s*(?!\/\/)\S/
const urlImport =
  /\bimport\s*\(\s*(?:\/\*(?:(?!\*\/)[^])*\*\/\s*)?new\s+URL\s*\(\s*(['"])([^'"]+)\1\s*,\s*import\.meta\.url\s*\)/g

/** Discover the installer's declared producer references without following links. */
export function discoverTestProducers(root, service) {
  if (!service || service.startsWith('/') || service.includes('..')) {
    throw new Error('usage: install-test-producer-dependencies.sh <repository service directory>')
  }
  const serviceRoot = join(root, service)
  let hasPackage = false
  try {
    hasPackage = statSync(join(serviceRoot, 'package.json')).isFile()
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error
  }
  if (!hasPackage) throw new Error(`unknown repository service directory: ${service}`)
  const found = new Set()
  const visitedSources = new Set()

  function sourceImports(source) {
    const imports = new Set()
    const lines = source.split('\n')
    const urlCode = lines.filter(line => !commentLine.test(line) || codeAfterBlockComment.test(line))
    for (const match of urlCode.join('\n').matchAll(urlImport)) imports.add(match[2])
    for (const line of lines) {
      if (commentLine.test(line)) continue
      const patterns = [
        /\bfrom\s*['"]([^'"]+)['"]/g,
        /\bimport\s*\(\s*['"]([^'"]+)['"]/g,
        /\brequire\s*\(\s*['"]([^'"]+)['"]/g,
        /^\s*import\s*['"]([^'"]+)['"]/g,
      ]
      for (const pattern of patterns) {
        for (const match of line.matchAll(pattern)) imports.add(match[1])
      }
    }
    return imports
  }

  function resolveLocalImport(sourceFile, specifier) {
    if (!specifier.startsWith('.')) return null
    const base = resolve(dirname(sourceFile), specifier)
    const extensionless = base.replace(/\.(?:mjs|cjs|jsx|js)$/, '')
    const candidates = [
      base,
      ...['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.cjs'].map(ext => `${base}${ext}`),
      ...['.ts', '.tsx', '.mts'].map(ext => `${extensionless}${ext}`),
      ...['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.cjs'].map(ext =>
        join(base, `index${ext}`)
      ),
    ]
    return candidates.find(candidate => existsSync(candidate) && statSync(candidate).isFile()) ?? null
  }

  function visitImports(sourceFile) {
    if (visitedSources.has(sourceFile)) return
    visitedSources.add(sourceFile)
    const source = readFileSync(sourceFile, 'utf8')
    for (const specifier of sourceImports(source)) {
      const imported = resolveLocalImport(sourceFile, specifier)
      if (!imported) continue
      const first = relative(root, imported).split(sep)[0]
      if (producerOrder.includes(first) && first !== service) found.add(first)
      const insideRepository = !relative(root, imported).startsWith(`..${sep}`)
      if (insideRepository && !relative(root, imported).split(sep).includes('node_modules'))
        visitImports(imported)
    }
  }

  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'dist') visit(path)
      } else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
        const source = readFileSync(path, 'utf8')
        visitImports(path)
        for (const line of source.split('\n')) {
          if (commentLine.test(line)) continue
          for (const [needle, producer, consumer] of references) {
            if ((!consumer || service === consumer) && line.includes(needle)) found.add(producer)
          }
        }
      }
    }
  }

  if (!lstatSync(serviceRoot).isSymbolicLink()) visit(serviceRoot)
  return producerOrder.filter(producer => producer !== service && found.has(producer))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const root = fileURLToPath(new URL('../..', import.meta.url))
    const producers = discoverTestProducers(root, process.argv[2])
    if (producers.length) process.stdout.write(producers.join('\n') + '\n')
  } catch (error) {
    process.stderr.write(error.message + '\n')
    process.exitCode = 2
  }
}
