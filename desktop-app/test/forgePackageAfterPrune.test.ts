import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

// Spec 140 r4 R18: the packaging wiring itself. Forge calls
// `hooks.packageAfterPrune(forgeConfig, buildPath, electronVersion, platform,
// arch)` on the staged app before writing the asar; if the hook is removed or
// renamed, mermaid (~180 MB) ships silently, so this loads the real config.
const require = createRequire(import.meta.url)
const { computeExclusivePackagePaths } = require('../scripts/packaging/exclusivePackages.cjs') as {
  computeExclusivePackagePaths: (lockfile: unknown, excludedRoots: string[]) => string[]
}
type ForgeConfig = {
  hooks: Record<string, unknown> & {
    packageAfterPrune?: (
      forgeConfig: unknown,
      buildPath: string,
      electronVersion: string,
      platform: string,
      arch: string
    ) => Promise<void>
  }
}
const forgeConfig = require('../forge.config.js') as ForgeConfig

function stage(buildPath: string, names: string[]) {
  fs.writeFileSync(
    path.join(buildPath, 'package.json'),
    '{"name":"evenfire","main":"dist/main.js"}'
  )
  for (const name of names) {
    const dir = path.join(buildPath, 'node_modules', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0' }))
  }
}

describe('forge.config.js packageAfterPrune (spec 140 R18)', () => {
  const temporary: string[] = []
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  it('drops mermaid and its exclusive dependencies from the staged app and keeps react', async () => {
    const buildPath = fs.mkdtempSync(path.join(os.tmpdir(), 'evenfire-forge-stage-'))
    temporary.push(buildPath)
    stage(buildPath, ['mermaid', 'dompurify', 'react'])
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    expect(typeof forgeConfig.hooks.packageAfterPrune).toBe('function')
    await forgeConfig.hooks.packageAfterPrune!(
      forgeConfig,
      buildPath,
      '44.11.4',
      process.platform,
      process.arch
    )

    expect(fs.readdirSync(path.join(buildPath, 'node_modules'))).toEqual(['react'])
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/^Dropped 2 renderer-bundled packages \(mermaid /)
    )
  })

  it('includes packages reached through peer dependencies in the prune closure', () => {
    const lockfile = {
      name: 'evenfire',
      packages: {
        '': { name: 'evenfire', dependencies: { mermaid: '12.3.0', react: '19.0.0' } },
        'node_modules/mermaid': {
          peerDependencies: { 'diagram-peer': '^1.0.0' },
        },
        'node_modules/diagram-peer': { dependencies: { 'peer-leaf': '^1.0.0' } },
        'node_modules/peer-leaf': {},
        'node_modules/react': {},
      },
    }

    expect(computeExclusivePackagePaths(lockfile, ['mermaid'])).toEqual([
      'node_modules/diagram-peer',
      'node_modules/mermaid',
      'node_modules/peer-leaf',
    ])
  })

  it('includes the test-only runtime fixture only when the validation package switch is set', async () => {
    const buildPath = fs.mkdtempSync(path.join(os.tmpdir(), 'evenfire-forge-fixture-stage-'))
    const fixtureDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'evenfire-forge-fixture-'))
    temporary.push(buildPath, fixtureDirectory)
    stage(buildPath, ['react'])
    fs.writeFileSync(path.join(fixtureDirectory, 'gfs-mermaid-preview.html'), '<html></html>')
    fs.mkdirSync(path.join(fixtureDirectory, 'assets'))
    fs.writeFileSync(path.join(fixtureDirectory, 'assets', 'mermaid.js'), 'export {}')
    vi.stubEnv('EVENFIRE_PACKAGE_GFS_FIXTURE', '1')
    vi.stubEnv('EVENFIRE_GFS_RUNTIME_FIXTURE_DIR', fixtureDirectory)

    await forgeConfig.hooks.packageAfterPrune!(
      forgeConfig,
      buildPath,
      '44.11.4',
      process.platform,
      process.arch
    )

    expect(
      fs.readFileSync(
        path.join(buildPath, 'ui-dist/gfs-mermaid-runtime-fixture/gfs-mermaid-preview.html'),
        'utf8'
      )
    ).toBe('<html></html>')
    expect(
      fs.readFileSync(
        path.join(buildPath, 'ui-dist/gfs-mermaid-runtime-fixture/assets/mermaid.js'),
        'utf8'
      )
    ).toBe('export {}')
  })
})
