import { describe, expect, it } from 'vitest'
import { editorServiceBinding } from './editorAuthority.js'

describe('editor service binding', () => {
  it('preserves the exact REST route prefix and uses only the configured RPC origin', () => {
    const base = 'https://api.example.test/a#fragment'
    const first = editorServiceBinding('environment', base, 'https://rpc.example.test/one')
    const second = editorServiceBinding('environment', `${base}/`, 'https://rpc.example.test/two')
    expect(first).toEqual({
      environmentKey: 'environment',
      restRouteBase: base,
      configuredRpcOrigin: 'https://rpc.example.test',
    })
    expect(second).toEqual(first)
    expect(
      editorServiceBinding('environment', 'https://api.example.test/a%23fragment', '')
    ).not.toEqual(first)
  })

  it('refuses unusable REST or RPC bindings without inventing an authority', () => {
    for (const rest of [
      '',
      'not a URL',
      'ftp://api.example.test',
      'https://user:pass@api.example.test',
    ]) {
      expect(editorServiceBinding('environment', rest, '')).toBeNull()
    }
    expect(editorServiceBinding('environment', 'https://api.example.test', 'not a URL')).toBeNull()
    expect(editorServiceBinding('environment', 'https://api.example.test', '')).toEqual({
      environmentKey: 'environment',
      restRouteBase: 'https://api.example.test',
      configuredRpcOrigin: null,
    })
  })
})

describe('editor service equality', () => {
  it('compares every routing field exactly', async () => {
    const { sameEditorService } = await import('./editorAuthority.js')
    const current = editorServiceBinding(
      'env-a',
      'https://api.example.test/root#x',
      'https://rpc.example.test/path'
    )!
    expect(sameEditorService(current, { ...current })).toBe(true)
    expect(sameEditorService(current, { ...current, environmentKey: 'env-b' })).toBe(false)
    expect(
      sameEditorService(current, { ...current, restRouteBase: 'https://api.example.test/root#x/' })
    ).toBe(false)
    expect(sameEditorService(current, { ...current, configuredRpcOrigin: null })).toBe(false)
  })
})

describe('editor request deadline', () => {
  it('uses the tightest receipt budget and refuses expired or invalid inputs', async () => {
    const { editorDeadlineAtReceipt } = await import('./editorAuthority.js')
    expect(editorDeadlineAtReceipt(10000, 1008000, 1000000, 500, 300000)).toBe(8500)
    expect(editorDeadlineAtReceipt(900000, 2000000, 1000000, 500, 300000)).toBe(300500)
    expect(editorDeadlineAtReceipt(10000, 999999, 1000000, 500, 300000)).toBeNull()
    expect(editorDeadlineAtReceipt(NaN, 1008000, 1000000, 500, 300000)).toBeNull()
  })
})
