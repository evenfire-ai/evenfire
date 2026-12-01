// @vitest-environment jsdom
import { createRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { ChatDrawer } from '.'
import { installAntdDomEnvironment } from '../../test/antdDomEnvironment'

beforeEach(() => {
  installAntdDomEnvironment()
  const style = document.createElement('style')
  style.dataset.testStyles = 'chat-drawer'
  style.textContent = `${readFileSync(
    path.join(process.cwd(), 'ui', 'src', 'styles', 'tokens.css'),
    'utf8'
  )}
${readFileSync(path.join(process.cwd(), 'ui', 'src', 'styles.css'), 'utf8')}`
  document.head.append(style)
})

afterEach(() => {
  cleanup()
  document.querySelector('[data-test-styles="chat-drawer"]')?.remove()
})

function renderDrawer(props: Partial<React.ComponentProps<typeof ChatDrawer>> = {}) {
  const onNewChat = props.onNewChat ?? vi.fn()
  const onToggle = props.onToggle ?? vi.fn()
  const onExpandFullScreen = props.onExpandFullScreen ?? vi.fn()
  const onResizeHandleMouseDown = props.onResizeHandleMouseDown ?? vi.fn()
  const onResizeHandleKeyDown = props.onResizeHandleKeyDown ?? vi.fn()
  const containerRef = props.containerRef ?? createRef<HTMLElement>()
  const renderAtReadyState = (ready: boolean) => (
    <ChatDrawer
      header={props.header ?? <span className="chat-drawer__title">Drawer chat</span>}
      onNewChat={onNewChat}
      onExpandFullScreen={onExpandFullScreen}
      onToggle={onToggle}
      containerRef={containerRef}
      ready={ready}
      onResizeHandleMouseDown={onResizeHandleMouseDown}
      onResizeHandleKeyDown={onResizeHandleKeyDown}
      width={props.width ?? 525}
      resizing={props.resizing ?? false}
    >
      {props.children ?? <div data-testid="drawer-chat-page">chat page</div>}
    </ChatDrawer>
  )
  const utils = render(renderAtReadyState(props.ready ?? true))
  return {
    ...utils,
    rerenderReady: (ready: boolean) => utils.rerender(renderAtReadyState(ready)),
    onNewChat,
    onExpandFullScreen,
    onToggle,
    onResizeHandleMouseDown,
    onResizeHandleKeyDown,
  }
}

describe('ChatDrawer', () => {
  it('renders the header slot, the embedded chat page, and its actions', () => {
    renderDrawer()
    expect(screen.getByText('Drawer chat')).toBeTruthy()
    expect(screen.getByTestId('drawer-chat-page')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'New chat' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open chat in full screen' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Collapse chat drawer' })).toBeTruthy()
  })

  it('wires the new-chat, full-screen, and collapse actions', () => {
    const { onNewChat, onExpandFullScreen, onToggle } = renderDrawer()
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open chat in full screen' }))
    fireEvent.click(screen.getByRole('button', { name: 'Collapse chat drawer' }))
    expect(onNewChat).toHaveBeenCalledTimes(1)
    expect(onExpandFullScreen).toHaveBeenCalledTimes(1)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('renders the header actions with Ant Design buttons and icons', () => {
    const { container } = renderDrawer()
    const svgs = container.querySelectorAll('.chat-drawer__header-actions .ant-btn-icon svg')
    expect(svgs.length).toBe(3)
    expect(container.querySelectorAll('.chat-drawer__header-actions .ui-icon-button')).toHaveLength(
      0
    )
  })

  it('stays hidden and inert until the embed acknowledges its shrunk bounds', () => {
    const { container } = renderDrawer({ ready: false })
    const drawer = container.querySelector('.chat-drawer') as HTMLElement
    expect(drawer.getAttribute('data-ready')).toBe('false')
    expect(drawer.classList.contains('is-ready')).toBe(false)
    expect(getComputedStyle(drawer).opacity).toBe('0')
    expect(getComputedStyle(drawer).pointerEvents).toBe('none')
    // pointer-events:none only stops the mouse; `inert` is what also removes the
    // focusable handle/CTAs from the tab order while the drawer is not shown.
    expect(drawer.hasAttribute('inert')).toBe(true)
  })

  it('keeps drawer visibility immediate and the message surface from scrolling around the composer', () => {
    const { container } = renderDrawer()
    const drawer = container.querySelector('.chat-drawer') as HTMLElement
    const surface = container.querySelector('.chat-drawer__surface') as HTMLElement
    const style = getComputedStyle(surface)

    expect(getComputedStyle(drawer).transitionDuration).toBe('0s')
    expect(style.overflowY).toBe('hidden')
    expect(style.display).toBe('flex')
    expect(container.querySelector('.ant-drawer-content-wrapper')).toBeTruthy()
  })

  it('uses a continuous drawer surface for the nested workspace', () => {
    const style = document.createElement('style')
    style.textContent = '.agent-workspace-shell { background: rgb(1, 2, 3); }'
    document.head.append(style)
    const { container } = renderDrawer({
      children: (
        <div className="agent-page">
          <div className="agent-workspace-shell">New chat</div>
        </div>
      ),
    })
    const shell = container.querySelector('.chat-drawer .agent-workspace-shell') as HTMLElement
    expect(getComputedStyle(shell).backgroundColor).not.toBe('rgb(1, 2, 3)')
    style.remove()
  })

  it('exposes a left-edge resize handle that fires the drag callback on mousedown', () => {
    const { container, onResizeHandleMouseDown } = renderDrawer()
    const handle = container.querySelector('.chat-drawer__resize-handle') as HTMLElement
    expect(handle).toBeTruthy()
    expect(handle.getAttribute('aria-orientation')).toBe('vertical')
    expect(getComputedStyle(handle).cursor).toBe('col-resize')
    fireEvent.mouseDown(handle)
    expect(onResizeHandleMouseDown).toHaveBeenCalledTimes(1)
  })

  it('makes the resize handle keyboard-operable per the ARIA separator pattern', () => {
    const { container, onResizeHandleKeyDown } = renderDrawer({ width: 512 })
    const handle = container.querySelector('.chat-drawer__resize-handle') as HTMLElement
    // Focusable, with the value semantics the separator role requires.
    expect(handle.getAttribute('tabindex')).toBe('0')
    expect(handle.getAttribute('aria-valuemin')).toBe('340')
    expect(handle.getAttribute('aria-valuemax')).toBe('1000')
    expect(handle.getAttribute('aria-valuenow')).toBe('512')
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(onResizeHandleKeyDown).toHaveBeenCalledTimes(1)
  })

  it('reveals once ready', () => {
    const { container } = renderDrawer({ ready: true })
    const drawer = container.querySelector('.chat-drawer') as HTMLElement
    expect(drawer.getAttribute('data-ready')).toBe('true')
    expect(drawer.classList.contains('is-ready')).toBe(true)
    expect(getComputedStyle(drawer).opacity).toBe('1')
    expect(getComputedStyle(drawer).pointerEvents).toBe('auto')
    expect(drawer.hasAttribute('inert')).toBe(false)
  })

  it('keeps the AntD drawer mounted while the existing readiness gate controls visibility', () => {
    const { container, rerenderReady } = renderDrawer({ ready: false })
    const drawer = container.querySelector('.chat-drawer') as HTMLElement
    const isAntDrawerOpen = () => Boolean(container.querySelector('.ant-drawer-open'))

    expect(drawer.hasAttribute('inert')).toBe(true)
    expect(getComputedStyle(drawer).opacity).toBe('0')
    expect(getComputedStyle(drawer).pointerEvents).toBe('none')
    expect(isAntDrawerOpen()).toBe(true)

    rerenderReady(true)
    expect(drawer.getAttribute('data-ready')).toBe('true')
    expect(drawer.classList.contains('is-ready')).toBe(true)
    expect(drawer.hasAttribute('inert')).toBe(false)
    expect(isAntDrawerOpen()).toBe(true)

    rerenderReady(false)
    expect(drawer.getAttribute('data-ready')).toBe('false')
    expect(isAntDrawerOpen()).toBe(true)
    expect(drawer.classList.contains('is-ready')).toBe(false)
    expect(drawer.hasAttribute('inert')).toBe(true)
  })
})
