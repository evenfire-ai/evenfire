import { describe, expect, it } from 'vitest'
import { matchesLabelSelector } from './helpers/temporaryKubernetesApi.js'

describe('label selectors of the temporary Kubernetes API', () => {
  const labels = { 'clerum.io/run': 'r1', tier: 'web' }
  it.each([
    ['tier', true],
    ['!tier', false],
    ['!clerum.io/parent', true],
    ['tier=web', true],
    ['tier==api', false],
    ['tier!=api', true],
    ['missing!=x', true],
    ['missing=x', false],
    ['tier in (api, web)', true],
    ['tier in (api)', false],
    ['tier notin (api,db)', true],
    ['missing notin (x)', true],
    ['missing in (x)', false],
    ['tier in (api,web),!clerum.io/parent,clerum.io/run=r1', true],
    ['tier=web,!clerum.io/run', false],
  ])('%s → %s', (selector, matches) => {
    expect(matchesLabelSelector(labels, selector)).toBe(matches)
  })

  it.each(['a b', 'tier in web', '!'])('refuses %j', selector => {
    expect(() => matchesLabelSelector(labels, selector)).toThrow('label_selector')
  })
})
