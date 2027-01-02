import { describe, expect, it } from 'vitest'
import {
  isOAuthProvider,
  isRecipePhase,
  isWebhookSetupHandshakeStrategy,
  isWebhookVerificationScheme,
  isWorkloadType,
} from './types'

describe('isWorkloadType', () => {
  it('should return true for valid workload types (Risk 1.1)', () => {
    expect(isWorkloadType('deployment')).toBe(true)
    expect(isWorkloadType('statefulset')).toBe(true)
    expect(isWorkloadType('cronjob')).toBe(true)
    expect(isWorkloadType('job')).toBe(true)
    expect(isWorkloadType('daemonset')).toBe(true)
  })

  it('should return false for invalid workload types (Risk 1.1)', () => {
    expect(isWorkloadType('invalid')).toBe(false)
    expect(isWorkloadType('')).toBe(false)
    expect(isWorkloadType('Deployment')).toBe(false)
  })
})

describe('isRecipePhase', () => {
  it('should return true for all 13 phases (Risk 1.1)', () => {
    const allPhases = [
      'candidate',
      'pending-approval',
      'approved',
      'pending',
      'pending-operator-input',
      'deploying',
      'testing',
      'active',
      'degraded',
      'rolling-back',
      'failed',
      'deprecated',
      'rollback-failed',
    ]
    for (const phase of allPhases) {
      expect(isRecipePhase(phase)).toBe(true)
    }
    expect(allPhases).toHaveLength(13)
  })
})

describe('isWebhookVerificationScheme (W1.1)', () => {
  it('accepts the four schemes from spec §7', () => {
    expect(isWebhookVerificationScheme('hmac-sha256-body')).toBe(true)
    expect(isWebhookVerificationScheme('hmac-sha256-timestamp-body')).toBe(true)
    expect(isWebhookVerificationScheme('jwt-bearer-jwks')).toBe(true)
    expect(isWebhookVerificationScheme('static-bearer')).toBe(true)
  })

  it('rejects misspellings, casing, and unknown schemes', () => {
    expect(isWebhookVerificationScheme('')).toBe(false)
    expect(isWebhookVerificationScheme('hmac')).toBe(false)
    expect(isWebhookVerificationScheme('HMAC-SHA256-BODY')).toBe(false)
    expect(isWebhookVerificationScheme('hmac-sha512-body')).toBe(false)
    expect(isWebhookVerificationScheme('jwt-bearer')).toBe(false)
  })
})

describe('isWebhookSetupHandshakeStrategy (W2.x setupHandshake)', () => {
  it('accepts the three strategies from spec §7.5', () => {
    expect(isWebhookSetupHandshakeStrategy('meta-hub-challenge')).toBe(true)
    expect(isWebhookSetupHandshakeStrategy('slack-url-verification')).toBe(true)
    expect(isWebhookSetupHandshakeStrategy('stripe-verify')).toBe(true)
  })

  it('rejects misspellings, casing, and unknown strategies', () => {
    expect(isWebhookSetupHandshakeStrategy('')).toBe(false)
    expect(isWebhookSetupHandshakeStrategy('meta')).toBe(false)
    expect(isWebhookSetupHandshakeStrategy('META-HUB-CHALLENGE')).toBe(false)
    expect(isWebhookSetupHandshakeStrategy('hub-challenge')).toBe(false)
    expect(isWebhookSetupHandshakeStrategy('slack')).toBe(false)
  })
})

describe('isOAuthProvider (O1.1)', () => {
  it('accepts the eight known-shape providers', () => {
    expect(isOAuthProvider('salesforce')).toBe(true)
    expect(isOAuthProvider('slack')).toBe(true)
    expect(isOAuthProvider('notion')).toBe(true)
    expect(isOAuthProvider('microsoft-graph')).toBe(true)
    expect(isOAuthProvider('google')).toBe(true)
    expect(isOAuthProvider('monday')).toBe(true)
    expect(isOAuthProvider('clickup')).toBe(true)
    expect(isOAuthProvider('vercel')).toBe(true)
  })

  it('rejects misspellings, casing, and unknown providers', () => {
    expect(isOAuthProvider('')).toBe(false)
    expect(isOAuthProvider('Salesforce')).toBe(false)
    expect(isOAuthProvider('github')).toBe(false)
    expect(isOAuthProvider('google-workspace')).toBe(false)
    expect(isOAuthProvider('microsoft')).toBe(false)
    expect(isOAuthProvider('Monday')).toBe(false)
    expect(isOAuthProvider('click-up')).toBe(false)
  })
})
