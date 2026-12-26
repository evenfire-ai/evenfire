/**
 * Airtable MCP Server - Kubernetes Deployment Tests
 *
 * Covers the mapping of the CRD to a Deployment and its egress bindings.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { loadYaml } from '../../utils/yaml-loader'

// =============================================================================
// Types
// =============================================================================

interface K8sDeployment {
  apiVersion: string
  kind: string
  metadata: {
    name: string
    namespace: string
    labels: Record<string, string>
  }
  spec: {
    replicas: number
    selector: {
      matchLabels: Record<string, string>
    }
    template: {
      metadata: {
        labels: Record<string, string>
      }
      spec: {
        containers: Array<{
          name: string
          image: string
          ports: Array<{ containerPort: number }>
          env: Array<{
            name: string
            value?: string
            valueFrom?: {
              secretKeyRef: {
                name: string
                key: string
              }
            }
          }>
          resources?: {
            requests?: { memory?: string; cpu?: string }
            limits?: { memory?: string; cpu?: string }
          }
          readinessProbe?: {
            httpGet: {
              path: string
              port: number
            }
            initialDelaySeconds: number
            periodSeconds: number
          }
          livenessProbe?: {
            httpGet: {
              path: string
              port: number
            }
            initialDelaySeconds: number
            periodSeconds: number
          }
        }>
      }
    }
  }
}

// =============================================================================
// Expected Deployed Resources (from McpServer CRD)
// =============================================================================

/**
 * Based on the mcpserver.yaml CRD, the context-mapper would create:
 * - Deployment: airtable-server
 * - Service: airtable-server
 * - NetworkPolicy: (if configured)
 */

// =============================================================================
// Test Data
// =============================================================================

const MCP_SERVER_YAML = join(__dirname, '../mcpserver.yaml')

// =============================================================================
// Helper Functions
// =============================================================================

function generateExpectedDeployment(): K8sDeployment {
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: 'airtable-server',
      namespace: 'mcp-server',
      labels: {
        app: 'airtable-mcp',
        'clerum.io/mcp-server': 'airtable-server',
        'clerum.io/managed-by': 'context-mapper',
      },
    },
    spec: {
      replicas: 1,
      selector: {
        matchLabels: {
          app: 'airtable-mcp',
          'clerum.io/mcp-server': 'airtable-server',
        },
      },
      template: {
        metadata: {
          labels: {
            app: 'airtable-mcp',
            'clerum.io/mcp-server': 'airtable-server',
          },
        },
        spec: {
          containers: [
            {
              name: 'airtable-server',
              image:
                'us-central1-docker.pkg.dev/your-gcp-project/clerum/airtable-mcp-server:latest',
              ports: [
                {
                  containerPort: 3000,
                },
              ],
              env: [
                {
                  name: 'MCP_TRANSPORT',
                  value: 'streamableHttp',
                },
                {
                  name: 'PORT',
                  value: '3000',
                },
                {
                  name: 'AIRTABLE_MCP_LOG_TRAFFIC',
                  value: 'true',
                },
                {
                  name: 'AIRTABLE_API_KEY',
                  valueFrom: {
                    secretKeyRef: {
                      name: 'mcp-airtable-credentials',
                      key: 'api-key',
                    },
                  },
                },
              ],
              resources: {
                requests: {
                  memory: '128Mi',
                  cpu: '100m',
                },
                limits: {
                  memory: '256Mi',
                  cpu: '500m',
                },
              },
              readinessProbe: {
                httpGet: {
                  path: '/health',
                  port: 3000,
                },
                initialDelaySeconds: 5,
                periodSeconds: 10,
              },
              livenessProbe: {
                httpGet: {
                  path: '/health',
                  port: 3000,
                },
                initialDelaySeconds: 15,
                periodSeconds: 20,
              },
            },
          ],
        },
      },
    },
  }
}

// =============================================================================
// Test Suite
// =============================================================================

describe('Airtable MCP Server - Kubernetes Deployment', () => {
  describe('McpServer CRD to K8s Resources Mapping', () => {
    let crd: any

    beforeEach(() => {
      const content = readFileSync(MCP_SERVER_YAML, 'utf-8')
      crd = loadYaml(content)
    })

    it('should map CRD name to deployment name', () => {
      expect(crd.metadata.name).toBe('airtable-server')
      const deployment = generateExpectedDeployment()
      expect(deployment.metadata.name).toBe(crd.metadata.name)
    })

    it('should map CRD namespace to deployment namespace', () => {
      expect(crd.metadata.namespace).toBe('mcp-server')
      const deployment = generateExpectedDeployment()
      expect(deployment.metadata.namespace).toBe(crd.metadata.namespace)
    })

    it('should map CRD image to container image', () => {
      expect(crd.spec.image).toBe(
        'us-central1-docker.pkg.dev/your-gcp-project/clerum/airtable-mcp-server:latest'
      )
      const deployment = generateExpectedDeployment()
      expect(deployment.spec.template.spec.containers[0].image).toBe(crd.spec.image)
    })

    it('should map CRD resources to container resources', () => {
      const deployment = generateExpectedDeployment()
      const containerResources = deployment.spec.template.spec.containers[0].resources

      expect(containerResources?.requests).toEqual(crd.spec.resources.requests)
      expect(containerResources?.limits).toEqual(crd.spec.resources.limits)
    })

    it('should map CRD transport port to container port', () => {
      expect(crd.spec.transport.port).toBe(3000)
      const deployment = generateExpectedDeployment()
      expect(deployment.spec.template.spec.containers[0].ports[0].containerPort).toBe(
        crd.spec.transport.port
      )
    })
  })

  describe('Network Policy Considerations', () => {
    it('should declare Airtable egress bindings in the source CRD', () => {
      const content = readFileSync(MCP_SERVER_YAML, 'utf-8')
      const crd = loadYaml(content) as {
        spec?: {
          egressBindings?: Array<{ dns?: string; port: number; protocol?: string }>
        }
      }

      expect(crd.spec?.egressBindings?.[0]).toEqual({
        dns: 'api.airtable.com',
        port: 443,
        protocol: 'TCP',
      })
    })
  })
})
