import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

// Spec 140 r3 C1: packaging drops `mermaid` and every package only it reaches.
const require = createRequire(import.meta.url)
const { computeExclusivePackagePaths, removeExclusivePackages } =
  require('../scripts/packaging/exclusivePackages.cjs') as {
    computeExclusivePackagePaths: (lockfile: unknown, roots: string[]) => string[]
    removeExclusivePackages: (buildPath: string, lockfile: unknown, roots: string[]) => string[]
  }

const desktopRoot = path.resolve(__dirname, '..')
const lockfile = JSON.parse(fs.readFileSync(path.join(desktopRoot, 'package-lock.json'), 'utf8'))
const manifest = JSON.parse(fs.readFileSync(path.join(desktopRoot, 'package.json'), 'utf8'))

type NpmLsNode = { path?: string; dependencies?: Record<string, NpmLsNode> }

/**
 * Independent oracle: npm's own resolved production tree (`npm ls --omit=dev
 * --all --json --long`). Edges are collected per installed path from every
 * occurrence, so a deduplicated subtree is still followed.
 */
function npmLsExclusivePaths(excluded: string): string[] {
  const run = spawnSync('npm', ['ls', '--omit=dev', '--all', '--json', '--long'], {
    cwd: desktopRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const tree = JSON.parse(run.stdout) as NpmLsNode & { path: string; problems?: string[] }
  // With --omit=dev npm reports the linked workspace packages' own
  // devDependencies as missing and exits 1. Accept exactly that, nothing else.
  const problems = tree.problems ?? []
  expect(
    problems.filter(p => !/^missing: \S+, required by \S+@npm:@clerum\//.test(p)),
    'unexpected npm ls problems'
  ).toEqual([])
  expect(run.status === 0 || problems.length > 0).toBe(true)
  const relative = (p: string) => path.relative(tree.path, p).split(path.sep).join('/')
  const edges = new Map<string, Set<string>>()
  const visit = (node: NpmLsNode) => {
    for (const child of Object.values(node.dependencies ?? {})) {
      if (!child.path) continue
      const key = relative(child.path)
      const out = edges.get(key) ?? new Set<string>()
      for (const grandchild of Object.values(child.dependencies ?? {})) {
        if (grandchild.path) out.add(relative(grandchild.path))
      }
      edges.set(key, out)
      visit(child)
    }
  }
  visit(tree)
  const reach = (starts: string[]) => {
    const seen = new Set<string>()
    const queue = [...starts]
    while (queue.length > 0) {
      const next = queue.pop()!
      if (seen.has(next)) continue
      seen.add(next)
      queue.push(...(edges.get(next) ?? []))
    }
    return seen
  }
  const top = Object.entries(tree.dependencies ?? {})
  const kept = reach(top.filter(([name]) => name !== excluded).map(([, c]) => relative(c.path!)))
  const only = reach(top.filter(([name]) => name === excluded).map(([, c]) => relative(c.path!)))
  return [...only].filter(p => !kept.has(p) && p.startsWith('node_modules/')).sort()
}

describe('computeExclusivePackagePaths with the real desktop-app lockfile', () => {
  const exclusive = computeExclusivePackagePaths(lockfile, ['mermaid'])

  it('matches npm’s own resolved production tree', () => {
    expect(exclusive).toEqual(npmLsExclusivePaths('mermaid'))
  })

  it('drops mermaid and keeps every other production dependency', () => {
    expect(manifest.dependencies.mermaid).toBe('12.3.0')
    expect(exclusive).toContain('node_modules/mermaid')
    expect(exclusive.length).toBeGreaterThan(1)
    for (const name of Object.keys(manifest.dependencies)) {
      if (name === 'mermaid') continue
      expect(exclusive, name).not.toContain(`node_modules/${name}`)
    }
  })
})

describe('computeExclusivePackagePaths resolution', () => {
  const lock = (packages: Record<string, unknown>) => ({ lockfileVersion: 3, packages })

  it('keeps a package that another production dependency also reaches, at any depth', () => {
    const result = computeExclusivePackagePaths(
      lock({
        '': { name: 'app', dependencies: { renderer: '1', main: '1' } },
        'node_modules/renderer': { dependencies: { shared: '1', only: '1' } },
        'node_modules/main': { dependencies: { middle: '1' } },
        'node_modules/middle': { dependencies: { shared: '1' } },
        'node_modules/shared': {},
        'node_modules/only': { dependencies: { deeper: '1' } },
        'node_modules/deeper': {},
      }),
      ['renderer']
    )
    expect(result).toEqual(['node_modules/deeper', 'node_modules/only', 'node_modules/renderer'])
  })

  it('resolves a nested copy before the hoisted one, and keeps the hoisted one when main needs it', () => {
    const result = computeExclusivePackagePaths(
      lock({
        '': { name: 'app', dependencies: { renderer: '1', main: '1' } },
        'node_modules/renderer': { dependencies: { lib: '2' } },
        'node_modules/renderer/node_modules/lib': { dependencies: { helper: '1' } },
        'node_modules/lib': {},
        'node_modules/main': { dependencies: { lib: '1' } },
        'node_modules/helper': {},
      }),
      ['renderer']
    )
    expect(result).toEqual([
      'node_modules/helper',
      'node_modules/renderer',
      'node_modules/renderer/node_modules/lib',
    ])
  })

  it('follows optional and peer dependencies and linked file: packages', () => {
    const result = computeExclusivePackagePaths(
      lock({
        '': { name: 'app', dependencies: { renderer: '1', linked: 'file:../linked' } },
        'node_modules/renderer': {
          optionalDependencies: { opt: '1' },
          peerDependencies: { peer: '1', absentPeer: '1' },
        },
        'node_modules/opt': {},
        'node_modules/peer': {},
        'node_modules/linked': { link: true, resolved: '../linked' },
        '../linked': { dependencies: { peer: '1' } },
      }),
      ['renderer']
    )
    // `peer` is kept: the linked main-process package needs it too.
    expect(result).toEqual(['node_modules/opt', 'node_modules/renderer'])
  })

  it('includes peer-only dependencies in the excluded renderer closure', () => {
    const result = computeExclusivePackagePaths(
      lock({
        '': { name: 'app', dependencies: { renderer: '1' } },
        'node_modules/renderer': { peerDependencies: { peer: '1' } },
        'node_modules/peer': {},
      }),
      ['renderer']
    )
    expect(result).toEqual(['node_modules/peer', 'node_modules/renderer'])
  })

  it('refuses a root that is not a production dependency, and a lockfile without packages', () => {
    expect(() =>
      computeExclusivePackagePaths(
        lock({ '': { name: 'app', devDependencies: { renderer: '1' } } }),
        ['renderer']
      )
    ).toThrow(/not a production dependency/)
    expect(() => computeExclusivePackagePaths({ lockfileVersion: 1 }, ['renderer'])).toThrow(
      /lockfileVersion 2\+/
    )
  })
})

describe('removeExclusivePackages', () => {
  const temporary: string[] = []
  afterEach(() => {
    for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  it('removes only the exclusive package directories from a staged app', () => {
    const buildPath = fs.mkdtempSync(path.join(os.tmpdir(), 'evenfire-exclusive-'))
    temporary.push(buildPath)
    for (const dir of ['renderer', 'only', 'main', 'shared']) {
      fs.mkdirSync(path.join(buildPath, 'node_modules', dir), { recursive: true })
      fs.writeFileSync(path.join(buildPath, 'node_modules', dir, 'package.json'), '{}')
    }
    const removed = removeExclusivePackages(
      buildPath,
      {
        lockfileVersion: 3,
        packages: {
          '': { name: 'app', dependencies: { renderer: '1', main: '1' } },
          'node_modules/renderer': { dependencies: { shared: '1', only: '1', missing: '1' } },
          'node_modules/main': { dependencies: { shared: '1' } },
          'node_modules/shared': {},
          'node_modules/only': {},
          'node_modules/missing': {},
        },
      },
      ['renderer']
    )
    expect(removed).toEqual(['node_modules/only', 'node_modules/renderer'])
    expect(fs.readdirSync(path.join(buildPath, 'node_modules')).sort()).toEqual(['main', 'shared'])
  })
})
