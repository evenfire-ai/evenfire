import { describe, expect, it } from 'vitest'
import { isTerminalStepPhase, isTerminalWorkflowPhase } from '../../../src/workflow/types'

describe('Workflow Phase Types', () => {
  describe('isTerminalWorkflowPhase', () => {
    it('returns true for completed', () => {
      expect(isTerminalWorkflowPhase('completed')).toBe(true)
    })
    it('returns true for failed', () => {
      expect(isTerminalWorkflowPhase('failed')).toBe(true)
    })
    it('returns true for cancelled', () => {
      expect(isTerminalWorkflowPhase('cancelled')).toBe(true)
    })
    it('returns false for running', () => {
      expect(isTerminalWorkflowPhase('running')).toBe(false)
    })
    it('returns false for pending', () => {
      expect(isTerminalWorkflowPhase('pending')).toBe(false)
    })
    it('returns false for initializing', () => {
      expect(isTerminalWorkflowPhase('initializing')).toBe(false)
    })
    it('returns false for recovering', () => {
      expect(isTerminalWorkflowPhase('recovering')).toBe(false)
    })
  })

  describe('isTerminalStepPhase', () => {
    it('returns true for completed', () => {
      expect(isTerminalStepPhase('completed')).toBe(true)
    })
    it('returns true for failed', () => {
      expect(isTerminalStepPhase('failed')).toBe(true)
    })
    it('returns true for skipped', () => {
      expect(isTerminalStepPhase('skipped')).toBe(true)
    })
    it('returns false for pending', () => {
      expect(isTerminalStepPhase('pending')).toBe(false)
    })
    it('returns false for running', () => {
      expect(isTerminalStepPhase('running')).toBe(false)
    })
  })
})
