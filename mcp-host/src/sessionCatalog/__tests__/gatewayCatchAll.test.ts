/**
 * The premises of the gateway catch-all fixture, checked against the deployed
 * manifests: the workflow-approval gateway serves the session catalog routes,
 * ends in a bare `return 403` catch-all with no error page of its own, and
 * runs nginx. The image tag is not pinned: a version bump only changes the
 * version line of the page, and any body without a contract error classifies
 * the same.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { GATEWAY_CATCH_ALL_403_BODY } from './gatewayCatchAll'

const CONTROL_PLANE = path.resolve(__dirname, '../../../../deploy/base/control-plane')

function gatewayConfigMap(): string {
  const all = readFileSync(path.join(CONTROL_PLANE, 'configmaps.yaml'), 'utf8')
  const doc = all
    .split(/^---$/m)
    .find(part => /^\s+name: nginx-workflow-approval-gateway$/m.test(part))
  if (!doc) throw new Error('nginx-workflow-approval-gateway configmap not found')
  return doc
}

describe('gateway catch-all fixture premises', () => {
  it('the gateway serving the catalog routes ends in a bare 403 catch-all with no error page', () => {
    const config = gatewayConfigMap()
    expect(config).toContain('location = /api/v1/mcp-host/session-catalog/events {')
    expect(config).toContain('location = /api/v1/mcp-host/session-catalog/rebuild {')
    expect(config).toMatch(/location \/ \{\s*return 403;\s*\}/)
    expect(config).not.toMatch(/error_page[^;]*\b403\b/)
    expect(config).not.toMatch(/server_tokens/)
  })

  it('runs nginx, whose built-in page the body is (any version: the classifier ignores it)', () => {
    const deployment = readFileSync(
      path.join(CONTROL_PLANE, 'nginx-workflow-approval-gateway.yaml'),
      'utf8'
    )
    expect(deployment).toMatch(/^\s+image: nginx:/m)
    expect(GATEWAY_CATCH_ALL_403_BODY).toContain('<center>nginx/')
  })
})
