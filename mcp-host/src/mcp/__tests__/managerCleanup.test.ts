import { describe, expect, it } from 'vitest'
import { McpManager } from '../manager'

describe('McpManager without connected servers', () => {
  it('should retain getAllTools() method', () => {
    const manager = new McpManager()
    expect(typeof manager.getAllTools).toBe('function')
    expect(manager.getAllTools()).toEqual([])
  })

  it('should retain callTool() method', async () => {
    const manager = new McpManager()
    expect(typeof manager.callTool).toBe('function')
    const result = await manager.callTool('missing__tool', {})
    expect(result.isError).toBe(true)
  })
})
