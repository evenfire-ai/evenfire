import { describe, expect, it } from 'vitest'
import { missingRequiredWorkflowField } from '../missingWorkflowInput'

describe('missingRequiredWorkflowField', () => {
  it('names the one omitted required field and ignores a default', () => {
    const recipe = {
      inputContract: {
        required: ['company', 'region'],
        properties: { region: { type: 'string', default: 'eu' } },
      },
    }
    expect(missingRequiredWorkflowField(recipe, {})).toBe('company')
    expect(missingRequiredWorkflowField(recipe, { company: 'Acme' })).toBe(null)
  })

  it('reads the inputs array shape', () => {
    expect(
      missingRequiredWorkflowField(
        {
          inputs: [
            { name: 'company', required: true },
            { name: 'note', required: false },
          ],
        },
        {}
      )
    ).toBe('company')
  })
})
