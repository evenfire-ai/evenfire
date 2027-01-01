import React from 'react'
import { createPortal } from 'react-dom'
import { joinClasses } from '@lib/classNames'
import type {
  TitlebarActionsPortalProps,
  WindowControlAction,
  WindowControlsPlatform,
  WindowControlsState,
  WindowTitleBarProps,
} from './types'

const DEFAULT_WINDOW_CONTROLS_STATE: WindowControlsState = {
  fullscreen: false,
  maximized: false,
}

const MAC_CONTROL_ORDER: WindowControlAction[] = ['close', 'minimize', 'toggleMaximize']
const DESKTOP_CONTROL_ORDER: WindowControlAction[] = ['minimize', 'toggleMaximize', 'close']

export function resolveWindowControlsPlatform(platform: string): WindowControlsPlatform {
  const normalized = platform.toLowerCase()
  if (normalized.includes('mac')) return 'mac'
  if (normalized.includes('win')) return 'windows'
  return 'linux'
}

function controlLabel(action: WindowControlAction, state: WindowControlsState): string {
  if (action === 'close') return 'Close window'
  if (action === 'minimize') return 'Minimize window'
  return state.fullscreen || state.maximized ? 'Restore window' : 'Maximize window'
}

function controlClassName(action: WindowControlAction): string {
  return joinClasses('window-control-button', `window-control-button--${action}`)
}

function getWindowControlsApi() {
  return window.clerum?.window
}

function targetOwnsPointerGesture(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(
    target.closest(
      [
        '.window-titlebar__controls',
        '.window-titlebar__leading',
        '.global-search',
        '.notification-bell-wrapper',
        'button',
        'a',
        'input',
        'select',
        'textarea',
        '[role="button"]',
        '[role="link"]',
      ].join(', ')
    )
  )
}

export function TitlebarActionsPortal({ children, container }: TitlebarActionsPortalProps) {
  return container ? createPortal(children, container) : null
}

export function WindowTitleBar({
  actions,
  actionsRef,
  leadingRef,
  contentInert,
}: WindowTitleBarProps) {
  const [controlsState, setControlsState] = React.useState<WindowControlsState>(
    DEFAULT_WINDOW_CONTROLS_STATE
  )
  const platform = resolveWindowControlsPlatform(window.navigator.platform || '')
  const controlOrder = platform === 'mac' ? MAC_CONTROL_ORDER : DESKTOP_CONTROL_ORDER

  React.useEffect(() => {
    const controlsApi = getWindowControlsApi()
    let mounted = true

    void controlsApi
      ?.getControlsState()
      .then(state => {
        if (mounted) setControlsState(state)
      })
      .catch(() => {
        if (mounted) setControlsState(DEFAULT_WINDOW_CONTROLS_STATE)
      })

    const removeListener = controlsApi?.onControlsStateChange(nextState => {
      setControlsState(nextState)
    })

    return () => {
      mounted = false
      removeListener?.()
    }
  }, [])

  const runControl = React.useCallback((action: WindowControlAction) => {
    const controlsApi = getWindowControlsApi()
    if (action === 'close') {
      void controlsApi?.close()
      return
    }
    if (action === 'minimize') {
      void controlsApi?.minimize()
      return
    }
    void controlsApi?.toggleMaximize()
  }, [])

  const handleTitlebarDoubleClick = React.useCallback((event: React.MouseEvent<HTMLElement>) => {
    if (targetOwnsPointerGesture(event.target)) return
    void getWindowControlsApi()?.toggleMaximize()
  }, [])

  return (
    <header
      className={`window-titlebar window-titlebar--platform-${platform}`}
      data-platform={platform}
      onDoubleClick={handleTitlebarDoubleClick}
    >
      <div className="window-titlebar__controls" role="group" aria-label="Window controls">
        {controlOrder.map(action => (
          <button
            key={action}
            type="button"
            aria-label={controlLabel(action, controlsState)}
            className={controlClassName(action)}
            onClick={() => runControl(action)}
          >
            <span
              aria-hidden="true"
              className={joinClasses(
                'window-control-icon',
                `window-control-icon--${action}`,
                action === 'toggleMaximize' &&
                  (controlsState.fullscreen || controlsState.maximized) &&
                  'window-control-icon--restore'
              )}
            />
          </button>
        ))}
      </div>
      <div className="window-titlebar__actions" ref={actionsRef} inert={contentInert || undefined}>
        {actions}
      </div>
      {/* Keep the leading slot after the actions. Chromium resolves overlapping
          app-region boxes in document order (last wins), and the actions box
          inherits `drag` from the title bar while spanning almost the full
          width. Rendered earlier, its drag band would re-cover the leading
          buttons and the OS would treat their clicks as window drags. The cost
          is DOM order: Tab and screen readers reach these buttons after the
          search, drawer toggle and bell, even though they sit further left. */}
      <div
        className="window-titlebar__leading"
        ref={leadingRef}
        inert={contentInert || undefined}
      />
    </header>
  )
}

export type {
  TitlebarActionsPortalProps,
  WindowControlAction,
  WindowControlsPlatform,
  WindowControlsState,
  WindowTitleBarProps,
} from './types'
