import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { loadCertificationContract } from '../ci/certification-inputs.mjs'

const shellState = new Set([
  '_', 'PWD', 'OLDPWD', 'SHLVL', 'GATE', 'ARGS', 'IMAGE_SOURCE',
  'MAKEFLAGS', 'MAKELEVEL', 'MAKEOVERRIDES', 'MFLAGS', 'MAKE_TERMOUT', 'MAKE_TERMERR',
  "HOST_CRD_SCHEMA_PROBE_REF",
  "MANPATH",
])

function unitEnvironment(env) {
  // The reusable unit check runs without the profile mutation lease.
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    !shellState.has(name) && !name.startsWith('T0_') && !name.startsWith('T2_')))
}

function fingerprint(projectDir, env) {
  // NODE_PATH can resolve modules outside the input snapshot.
  if (env.NODE_PATH) return ""
  const root = realpathSync(projectDir)
  const git = args => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim()
  if (git(['status', '--porcelain', '--untracked-files=normal'])) return ''

  // RPC Proxy is also imported directly by the Action Authority contract suites.
  const { consumerDependencies } = loadCertificationContract(root)
  // MCP Host also executes Control API fixtures that resolve that package's dependencies.
  const inputs = [
    'mcp-host', 'node_modules', 'rpc-proxy', 'control-api/node_modules',
    ...consumerDependencies['mcp-host'],
  ]
  const digest = createHash('sha256')
  const add = value => digest.update(JSON.stringify(value) + '\n')
  add([root, git(['rev-parse', 'HEAD']), process.execPath, process.version, Object.entries(env).sort()])

  // Track installed dependencies and generated artifacts as well as the Git
  // tree. Inode and change time detect replacement or in-place edits without
  // reading dependency contents. Follow workspace links inside this checkout.
  const visited = new Set()
  function visit(path) {
    if (visited.has(path)) return
    visited.add(path)
    const name = relative(root, path)
    // Vitest rewrites its timing cache even when test inputs are identical.
    if (name.endsWith(`${sep}node_modules${sep}.vite${sep}vitest`)) return
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat) {
      add([name, 'missing'])
    } else if (stat.isSymbolicLink()) {
      const target = realpathSync(path)
      const targetName = relative(root, target)
      if (!targetName || targetName === '..' || targetName.startsWith(`..${sep}`) || isAbsolute(targetName)) {
        throw new Error('test dependency link leaves the checkout')
      }
      add([name, 'link', targetName])
      visit(target)
    } else if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) visit(join(path, entry))
    } else if (stat.isFile()) {
      add([name, ...[stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)])
    } else {
      throw new Error('test input is neither a file nor a directory')
    }
  }
  for (const input of inputs) visit(join(root, input))
  return digest.digest('hex')
}

function fingerprintIfAvailable(root, env) {
  try {
    return fingerprint(root, env)
  } catch {
    return ''
  }
}

const [action, root, value] = process.argv.slice(2)
const env = unitEnvironment(process.env)
if (action === 'test' && root) {
  const before = fingerprintIfAvailable(root, env)
  const result = spawnSync('npm', ['test'], { cwd: join(root, 'mcp-host'), env, stdio: 'inherit' })
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1
  } else if (before && fingerprintIfAvailable(root, env) === before) {
    // The calling T2 process owns this descriptor and only reads it after T0 passes.
    writeFileSync(3, before + '\n')
    console.log('T0_MCP_UNIT_RECEIPT=PASS')
  }
} else if (action === 'match' && root && /^[0-9a-f]{64}$/.test(value ?? '')) {
  process.exitCode = fingerprintIfAvailable(root, env) === value ? 0 : 1
} else {
  process.exitCode = 2
}
