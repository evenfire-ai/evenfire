import { describe, expect, it, vi } from 'vitest'
import { HOST_EDGE_RPC_PROXY_ROUTE_SCOPES } from '@clerum/action-context-contracts'

// Every runtimeEdgeGuard call made while the Host modules load and the server
// registers its routes, with the middleware each call returned.
const guardCalls = vi.hoisted(
  () => [] as Array<{ callers: string[]; scope: unknown; middleware: unknown }>
)

vi.mock('../edgeRuntimeAuth', async importOriginal => {
  const actual = await importOriginal<typeof import('../edgeRuntimeAuth')>()
  return {
    ...actual,
    runtimeEdgeGuard: (...args: Parameters<typeof actual.runtimeEdgeGuard>) => {
      const middleware = actual.runtimeEdgeGuard(...args)
      guardCalls.push({ callers: [...args[0]], scope: args[2], middleware })
      return middleware
    },
  }
})

type RouteLayer = {
  route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> }
}

function routeKeysUsing(stack: RouteLayer[], handle: unknown): string[] {
  const keys: string[] = []
  for (const layer of stack) {
    if (!layer.route || !layer.route.stack.some(entry => entry.handle === handle)) continue
    for (const [method, enabled] of Object.entries(layer.route.methods)) {
      if (enabled) keys.push(`${method.toUpperCase()} ${layer.route.path}`)
    }
  }
  return keys
}

describe('runtime route registrations that admit caller rpc-proxy', () => {
  it('pass the route scope of the shared table for each of the 19 routes', async () => {
    const { RPCServer } = await import('../../server')
    const { sessionSearchAuthority } = await import('../sessionSearchAuth')
    const server = new RPCServer(0)
    const stack = (server as unknown as { app: { router: { stack: RouteLayer[] } } }).app.router
      .stack

    const rpcProxyCalls = guardCalls.filter(call => call.callers.includes('rpc-proxy'))
    expect(rpcProxyCalls).toHaveLength(19)

    const registered = new Map<string, unknown>()
    for (const call of rpcProxyCalls) {
      const direct = routeKeysUsing(stack, call.middleware)
      // Session search wraps its guard in sessionSearchAuthority, which is the
      // middleware mounted on the route.
      const keys = direct.length > 0 ? direct : routeKeysUsing(stack, sessionSearchAuthority)
      expect(keys).toHaveLength(1)
      expect(registered.has(keys[0]!)).toBe(false)
      registered.set(keys[0]!, call.scope)
    }

    expect(Object.fromEntries(registered)).toEqual(HOST_EDGE_RPC_PROXY_ROUTE_SCOPES)
  })

  it('refuses to register an rpc-proxy route without a known route scope', async () => {
    const { runtimeEdgeGuard } = await import('../edgeRuntimeAuth')
    const message = 'A runtime route that admits caller rpc-proxy requires its edge route scope'
    expect(() => runtimeEdgeGuard(['rpc-proxy'], ['session.read'])).toThrow(message)
    expect(() =>
      runtimeEdgeGuard(['rpc-proxy', 'channel-reader'], undefined, 'host:unknown' as never)
    ).toThrow(message)
    // Witness: the same registration with its scope, and a route without
    // caller rpc-proxy, both register.
    expect(typeof runtimeEdgeGuard(['rpc-proxy'], ['session.read'], 'host:session:read')).toBe(
      'function'
    )
    expect(typeof runtimeEdgeGuard(['channel-reader'])).toBe('function')
  })
})

// What a reader caller (any caller other than rpc-proxy) can do on a route:
// - 'decides': decide an approval-map entry. A reader caller must name a
//   non-empty channel type other than rpc (handleApprovalRoute).
// - 'reads-task': read a task's result or progress stream. The same refusal
//   applies (runtimeCallerCanReadTask in main.ts).
// - 'other': neither.
type ReaderRouteKind = 'decides' | 'reads-task' | 'other'

const READER_ROUTES: Record<string, { callers: string[]; kind: ReaderRouteKind }> = {
  'POST /v1/runtime/messages': {
    callers: ['rpc-proxy', 'channel-reader', 'workflow-approval-request-reader'],
    kind: 'other',
  },
  'POST /v1/runtime/channel-attachments/ingest': { callers: ['channel-reader'], kind: 'other' },
  'POST /v1/runtime/approvals/approve': {
    callers: ['rpc-proxy', 'channel-reader'],
    kind: 'decides',
  },
  'POST /v1/runtime/approvals/deny': { callers: ['rpc-proxy', 'channel-reader'], kind: 'decides' },
  'POST /v1/runtime/provider-messages/authorize': {
    callers: ['channel-reader', 'workflow-approval-request-reader'],
    kind: 'other',
  },
  // A workflow approval is decided by control-api, not in the Host approval map.
  'POST /v1/runtime/workflow-approvals/decide': {
    callers: ['channel-reader', 'workflow-approval-request-reader'],
    kind: 'other',
  },
  'POST /v1/runtime/workflow-approval-mediums/link-sessions/confirm': {
    callers: ['channel-reader', 'workflow-approval-request-reader'],
    kind: 'other',
  },
  'POST /v1/runtime/workflow-approvals/resolve': { callers: ['channel-reader'], kind: 'other' },
  'POST /v1/runtime/workflow-results/latest': { callers: ['channel-reader'], kind: 'other' },
  'POST /v1/runtime/workflow-approval-notifications/claim': {
    callers: ['channel-reader'],
    kind: 'other',
  },
  'POST /v1/runtime/workflow-approval-notifications/deliveries/:id/:action': {
    callers: ['channel-reader'],
    kind: 'other',
  },
  'POST /v1/runtime/workflow-approval-mediums/telegram/challenges/confirm-provider-event': {
    callers: ['channel-reader'],
    kind: 'other',
  },
  'GET /v1/runtime/tasks/:taskId/result': {
    callers: ['rpc-proxy', 'channel-reader', 'workflow-approval-request-reader'],
    kind: 'reads-task',
  },
  // Cron result routes do not read tasks.
  'GET /v1/runtime/cron/results': { callers: ['channel-reader'], kind: 'other' },
  'DELETE /v1/runtime/cron/results/:taskId': { callers: ['channel-reader'], kind: 'other' },
  'GET /v1/runtime/tasks/:taskId/progress/stream': {
    callers: ['rpc-proxy', 'channel-reader', 'workflow-approval-request-reader'],
    kind: 'reads-task',
  },
}

describe('runtime route registrations that admit a caller other than rpc-proxy', () => {
  it('guard: every route whose guard admits a caller other than rpc-proxy is pinned and classified', async () => {
    const { RPCServer } = await import('../../server')
    // Only the guards this server registers: an earlier test may have built another.
    const first = guardCalls.length
    const server = new RPCServer(0)
    const stack = (server as unknown as { app: { router: { stack: RouteLayer[] } } }).app.router
      .stack

    const nonRpcProxyRoutes: Record<string, string[]> = {}
    for (const call of guardCalls.slice(first)) {
      if (call.callers.every(caller => caller === 'rpc-proxy')) continue
      const keys = routeKeysUsing(stack, call.middleware)
      expect(keys).toHaveLength(1)
      expect(nonRpcProxyRoutes[keys[0]!]).toBeUndefined()
      nonRpcProxyRoutes[keys[0]!] = call.callers
    }

    // A new route that admits a reader caller fails here until it is pinned
    // with its kind.
    expect(nonRpcProxyRoutes).toEqual(
      Object.fromEntries(Object.entries(READER_ROUTES).map(([key, route]) => [key, route.callers]))
    )
  })
})
