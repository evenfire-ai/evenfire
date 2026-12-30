import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { CONNECTOR_PRESENTATION } from '../../app/constants/connectorPresentation'
import { getConnectorPresentation } from '../connectorPresentation'

const catalog = JSON.parse(
  readFileSync(
    path.resolve(__dirname, '../../../scripts/registry/remote-oauth-catalog.json'),
    'utf8'
  )
) as { name: string }[]
const publicDir = path.resolve(__dirname, '../../public')

describe('friendly names of the curated remote OAuth connectors', () => {
  it('lists connectors to check', () => {
    expect(catalog.length).toBeGreaterThan(0)
  })

  it.each(catalog.map(entry => entry.name))('%s has its own name and icon files', name => {
    const id = `@evenfire/${name}`
    expect(Object.hasOwn(CONNECTOR_PRESENTATION, id)).toBe(true)
    const { icon, darkIcon } = getConnectorPresentation(id)
    expect(existsSync(path.join(publicDir, icon))).toBe(true)
    if (darkIcon) expect(existsSync(path.join(publicDir, darkIcon))).toBe(true)
  })

  it('never shares a name with another connector', () => {
    const names = Object.values(CONNECTOR_PRESENTATION).map(entry => entry.name)
    expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([])
  })
})
