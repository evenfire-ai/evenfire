/**
 * The premises of the gateway catch-all fixture, checked against the deployed
 * manifests: the workflow-approval gateway serves the session catalog routes,
 * ends in a bare `return 403` catch-all with no error page of its own, and
 * runs the image the fixture was captured from.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { GATEWAY_CATCH_ALL_403_BODY, GATEWAY_IMAGE } from './gatewayCatchAll'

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

  it('runs the image the body was captured from', () => {
    const deployment = readFileSync(
      path.join(CONTROL_PLANE, 'nginx-workflow-approval-gateway.yaml'),
      'utf8'
    )
    expect(deployment).toContain(`image: ${GATEWAY_IMAGE}`)
    expect(GATEWAY_CATCH_ALL_403_BODY).toContain(
      `nginx/${GATEWAY_IMAGE.split(':')[1]!.split('-')[0]}`
    )
  })
})
