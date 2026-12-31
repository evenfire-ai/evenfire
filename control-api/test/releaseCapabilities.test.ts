import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { CONTROL_API_MIGRATIONS } from '../src/db.js'
import { IDENTITY_MIGRATION_FOUNDATION_MIGRATION } from '../src/migrations/identityMigrationFoundation.js'

// The image label and the tooling file state what a release can do. The release
// floor guard reads both, and a release passes only when both have a name.

function read(path: string): string {
  return readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
}

function toolingCapabilities(): string[] {
  const file = read('deploy/scripts/control-api-release-capabilities.json')
  return (JSON.parse(file) as { capabilities: string[] }).capabilities
}

/** The names in the label of the image that ships: labels of earlier stages are lost. */
function imageCapabilities(service = 'control-api'): string[] {
  const finalStage = read(`${service}/Dockerfile`)
    .split(/^FROM /m)
    .at(-1)!
  const labels = [...finalStage.matchAll(/^LABEL ai\.evenfire\.capabilities="([^"]*)"$/gm)]
  expect(labels).toHaveLength(1)
  return labels[0]![1]!.split(',')
}

describe('control-api release capabilities', () => {
  it('are the same in the image label and in the deploy tooling', () => {
    expect(imageCapabilities()).toEqual(toolingCapabilities())
  })

  it('include the runtime role logins', () => {
    expect(toolingCapabilities()).toContain('runtime-role-login')
  })

  // The guard refuses every release without the name once a database holds the
  // schema, so a release that creates the schema has to carry it, and one that
  // does not must not claim it.
  it('the label and tooling file list identity-foundation exactly when the migration list contains it', () => {
    const migrates = CONTROL_API_MIGRATIONS.some(
      migration => migration.version === IDENTITY_MIGRATION_FOUNDATION_MIGRATION
    )
    expect(imageCapabilities().includes('identity-foundation')).toBe(migrates)
    expect(toolingCapabilities().includes('identity-foundation')).toBe(migrates)
  })

  // With member accounts as administrators the floor names all three, and refuses a
  // release in which one of them would still ask the old accounts.
  it.each(['control-api', 'gfs-controller', 'workflow-recipes'])(
    'the image of %s says that it can work with unified accounts',
    service => {
      expect(imageCapabilities(service)).toContain('identity-canonical')
    }
  )
})
