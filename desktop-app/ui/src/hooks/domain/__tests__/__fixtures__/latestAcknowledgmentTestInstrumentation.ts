import type React from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { resolveBug341SourceLines } from './bug341SourceMode'

type StateAction = React.SetStateAction<unknown>
type StateDispatch = React.Dispatch<StateAction>

export interface LatestAcknowledgmentStateObserver {
  active(): boolean
  settled(): void
  catalogEnqueued(action: StateAction, dispatch: StateDispatch, react: typeof React): void
}

export function instrumentLatestAcknowledgmentReact(
  real: typeof React,
  environment: Record<string, string | undefined>,
  observer: LatestAcknowledgmentStateObserver
): typeof React {
  const source = readFileSync(
    resolve(process.cwd(), 'ui/src/hooks/domain/useChatListController.ts'),
    'utf8'
  )
  const lines = resolveBug341SourceLines(source, environment)
  const stateLines = lines.state.map(String)
  const settleLine = String(lines.settle)
  const catalogLine = String(lines.catalog)
  const wrapped = new WeakMap<Function, StateDispatch>()
  const instrumented = {
    ...real,
    useState<S>(initialState: S | (() => S)) {
      const [value, dispatch] = real.useState(initialState)
      const location = new Error().stack?.split('\n')[2] ?? ''
      if (!stateLines.some(line => location.includes(`useChatListController.ts:${line}:`))) {
        return [value, dispatch] as const
      }
      if (!wrapped.has(dispatch)) {
        wrapped.set(dispatch, action => {
          const caller = new Error().stack?.split('\n')[2] ?? ''
          if (observer.active() && caller.includes(`useChatListController.ts:${settleLine}:`)) {
            observer.settled()
          }
          if (!observer.active() || !caller.includes(`useChatListController.ts:${catalogLine}:`)) {
            return dispatch(action as React.SetStateAction<S>)
          }
          observer.catalogEnqueued(action, dispatch as unknown as StateDispatch, real)
        })
      }
      return [value, wrapped.get(dispatch)! as React.Dispatch<React.SetStateAction<S>>] as const
    },
  }
  return instrumented as typeof React
}
