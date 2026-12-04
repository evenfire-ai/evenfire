import { describe, expect, it, vi } from 'vitest'
import { emitLog } from '@clerum/workflow-runtime-core'
import { withGfsWebLinks } from './gfsOutputLinks'

vi.mock('@clerum/workflow-runtime-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@clerum/workflow-runtime-core')>()),
  emitLog: vi.fn(),
}))

describe('withGfsWebLinks', () => {
  it('keeps an output whose gfsUri does not form a link, without webLink, and warns', () => {
    const valid = {
      drive: 'main',
      gfsUri: 'gfs://main/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      name: 'a.json',
    }
    const broken = { drive: 'main', gfsUri: 'gfs://main/not-a-resource-id', name: 'b.json' }

    const logged = withGfsWebLinks([valid, broken], 'https://profile.example.com')

    expect(logged).toHaveLength(2)
    expect(logged[0]!.webLink).toMatch(/^https:\/\/profile\.example\.com\//)
    expect(logged[1]).toEqual(broken)
    expect(emitLog).toHaveBeenCalledTimes(1)
    expect(emitLog).toHaveBeenCalledWith(
      'warn',
      'Published output has a gfsUri that does not form a web link',
      { gfsUri: broken.gfsUri }
    )
  })
})
