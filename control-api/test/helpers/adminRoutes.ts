import express, { type Express } from 'express'
import { requireAuthForControlUI } from '../../src/middleware/controlUIAuth.js'
import {
  bindAdminWorkflowAuth,
  requireAdminWorkflowCallerMiddleware,
} from '../../src/routes/workflows/shared/auth.js'
import type { AdminEffect } from '../../src/services/identity/adminEffect.js'

/** What the application mounts: a route, or a handler for every method of a path. */
export type Mounted = {
  method: string
  /** Without `/api/v1`. */
  path: string
  /** The file that mounts it, without `src/`. */
  file: string
  /** What `adminRoute` declares, or null. */
  effect: AdminEffect | null
  /** Whether a guard for administrators is one of its own handlers. */
  guarded: boolean
}

type Handler = { stack?: Layer[]; adminEffect?: AdminEffect }
type Route = {
  path: unknown
  methods: Record<string, boolean>
  /** `method` is undefined for a handler of every method, as from `all`. */
  stack: { handle: Handler; method?: string }[]
}
type Layer = { handle: Handler; route?: Route }
type RouterMethods = {
  route: (path: unknown) => object
  use: (this: { stack: Layer[] }, ...args: unknown[]) => unknown
}

const GUARDS: unknown[] = [
  requireAuthForControlUI,
  requireAdminWorkflowCallerMiddleware,
  bindAdminWorkflowAuth,
]

const OWN_FILE = /\/control-api\/(?:src\/)?((?!node_modules\/|test\/helpers\/)[^\s:?)]+)/

/** The nearest file on the stack of the caller that is neither Express nor this helper. */
function mountingFile(): string {
  for (const line of (new Error().stack ?? '').split('\n')) {
    const file = OWN_FILE.exec(line)?.[1]
    if (file) return file
  }
  throw new Error('a route is mounted from outside of control-api')
}

/**
 * Everything `create` mounts, in order. Express keeps neither the file of a route
 * nor the path of a `use`, so both are noted while the application is built.
 */
export function mountedBy(create: () => Express): Mounted[] {
  const origins = new WeakMap<object, { path: string; file: string }>()
  const router = express.Router as unknown as RouterMethods
  const { route, use } = router
  router.route = function (path) {
    const created = route.call(this, path)
    origins.set(created, { path: String(path), file: mountingFile() })
    return created
  }
  router.use = function (...args) {
    const before = this.stack.length
    const result = use.apply(this, args)
    const path = typeof args[0] === 'function' ? '' : String(args[0])
    for (const layer of this.stack.slice(before)) {
      origins.set(layer, { path, file: mountingFile() })
    }
    return result
  }
  let app: Express
  try {
    app = create()
  } finally {
    Object.assign(router, { route, use })
  }

  const found: Mounted[] = []
  const describe = (origin: object, prefix: string, handlers: Handler[], method: string) => {
    const { path, file } = origins.get(origin)!
    found.push({
      method,
      path: `${prefix}${path}`.replace(/^\/api\/v1/, ''),
      file,
      effect: handlers.find(handler => handler.adminEffect)?.adminEffect ?? null,
      guarded: handlers.some(handler => GUARDS.includes(handler)),
    })
  }
  const walk = (stack: Layer[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        const { stack: entries, methods } = layer.route
        for (const method of Object.keys(methods)) {
          const handlers = entries
            .filter(entry => entry.method === undefined || entry.method === method)
            .map(entry => entry.handle)
          describe(layer.route, prefix, handlers, method.toUpperCase())
        }
      } else if (layer.handle.stack) {
        walk(layer.handle.stack, `${prefix}${origins.get(layer)?.path ?? ''}`)
      } else if (origins.has(layer)) {
        describe(layer, prefix, [layer.handle], 'USE')
      }
    }
  }
  walk((app as unknown as { _router: { stack: Layer[] } })._router.stack, '')
  return found
}
