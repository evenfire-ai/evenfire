import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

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
function imageCapabilities(): string[] {
  const finalStage = read('control-api/Dockerfile')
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
})
