import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  CATALOG_SECTIONS,
  type CatalogErrorCode,
  catalogSection,
  parseCatalogSections,
} from '../src/services/access/catalogSections.js'

describe('parseCatalogSections', () => {
  it('asks for every section without the parameter', () => {
    expect(parseCatalogSections(undefined)).toEqual(
      new Set(['hosts', 'contexts', 'connectors', 'apps', 'workflows'])
    )
  })

  it('takes any list of distinct names, in any order', () => {
    fc.assert(
      fc.property(fc.shuffledSubarray([...CATALOG_SECTIONS], { minLength: 1 }), names => {
        expect(parseCatalogSections(names.join(','))).toEqual(new Set(names))
      })
    )
  })

  it.each([
    ['empty', ''],
    ['an empty name', 'hosts,'],
    ['only a comma', ','],
    ['a repeated name', 'apps,hosts,apps'],
    ['an unknown name', 'hosts,agents'],
    ['another case', 'Hosts'],
    ['surrounding whitespace', 'hosts, apps'],
    ['repeated, as an array', ['hosts', 'apps']],
    ['bracketed, as an object', { hosts: '1' }],
  ])('refuses it %s', (_what, raw) => {
    expect(parseCatalogSections(raw)).toBeNull()
  })
})

describe('catalogSection', () => {
  const code = fc.constantFrom<CatalogErrorCode>(
    'source_unavailable',
    'timeout',
    'grant_status_unavailable'
  )

  it('has a list exactly when it says something true, and each code once', () => {
    const seen = { ok: 0, partial: 0, error: 0 }
    fc.assert(
      fc.property(
        fc.array(code, { maxLength: 2 }),
        fc.array(code, { maxLength: 3 }),
        fc.array(fc.nat(), { maxLength: 2 }),
        (list, elements, items) => {
          const section = catalogSection({ list, elements, items })
          if (section.status === 'not_requested') throw new Error('nobody asked for that')
          seen[section.status] += 1

          const failed = list.length + elements.length > 0
          const showable = list.length === 0 && (elements.length === 0 || items.length > 0)
          expect(section.status).toBe(!failed ? 'ok' : showable ? 'partial' : 'error')
          expect('items' in section ? section.items : null).toEqual(showable ? items : null)
          const codes = 'errors' in section ? section.errors.map(error => error.code) : null
          expect(codes && [...codes].sort()).toEqual(
            failed ? [...new Set([...list, ...elements])].sort() : null
          )
        }
      ),
      { numRuns: 500 }
    )
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(0)
  })
})
