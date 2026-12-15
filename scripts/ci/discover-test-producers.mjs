import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Test source owns these references. Several references can select the same
// producer, which is installed once in the established order.
const references = [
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
]
const producerOrder = ['channel-reader', 'control-api', 'profile-ui', 'rpc-proxy', 'workflow-recipes']
const commentLine = /^[\t\v\f\r ]*(?:\/\/|\/\*|\*)/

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

  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'dist') visit(path)
      } else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
        const source = readFileSync(path, 'utf8')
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
