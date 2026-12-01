import { Button, Drawer, Flex } from 'antd'
import { IconMaximize, IconNewChat, IconPanelRightClose } from '@components/SidebarNav/icons'
import { CHAT_DRAWER_MAX_ABSOLUTE, CHAT_DRAWER_MIN_WIDTH } from '@hooks/useChatDrawerResize'
import type { ChatDrawerProps } from './types'

/**
 * The chat drawer remains in the app-owned right rail alongside the live
 * sandbox-ui embed. Its mount, readiness, width, and dismissal stay with the
 * existing App and RightRailShell owners.
 */
export function ChatDrawer({
  header,
  onNewChat,
  onExpandFullScreen,
  onToggle,
  containerRef,
  ready,
  onResizeHandleMouseDown,
  onResizeHandleKeyDown,
  width,
  resizing,
  children,
}: ChatDrawerProps) {
  return (
    <aside
      className={`chat-drawer${ready ? ' is-ready' : ''}${resizing ? ' is-resizing' : ''}`}
      aria-label="Chat"
      data-ready={ready ? 'true' : 'false'}
      inert={!ready}
    >
      <div
        className="chat-drawer__resize-handle"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="Resize chat drawer"
        aria-valuemin={CHAT_DRAWER_MIN_WIDTH}
        aria-valuemax={CHAT_DRAWER_MAX_ABSOLUTE}
        aria-valuenow={Math.round(width)}
        onMouseDown={onResizeHandleMouseDown}
        onKeyDown={onResizeHandleKeyDown}
      />
      <Drawer
        aria-label="Chat"
        aria-modal={false}
        autoFocus={false}
        classNames={{ header: 'chat-drawer__header' }}
        closable={false}
        destroyOnHidden={false}
        extra={
          <Flex align="center" className="chat-drawer__header-actions" gap="small">
            <Button
              aria-label="New chat"
              htmlType="button"
              icon={<IconNewChat aria-hidden="true" width={16} height={16} />}
              onClick={onNewChat}
              size="small"
              title="New chat"
              type="text"
            />
            <Button
              aria-label="Open chat in full screen"
              htmlType="button"
              icon={<IconMaximize aria-hidden="true" width={16} height={16} />}
              onClick={onExpandFullScreen}
              size="small"
              title="Open chat in full screen"
              type="text"
            />
            <Button
              aria-label="Collapse chat drawer"
              htmlType="button"
              icon={<IconPanelRightClose aria-hidden="true" width={16} height={16} />}
              onClick={onToggle}
              size="small"
              title="Collapse chat drawer"
              type="text"
            />
          </Flex>
        }
        forceRender
        focusable={{ trap: false, focusTriggerAfterClose: false }}
        getContainer={false}
        keyboard={false}
        mask={false}
        motion={{ motionAppear: false, motionEnter: false, motionLeave: false }}
        open
        placement="right"
        rootStyle={{ position: 'absolute', inset: 0 }}
        size={width}
        title={<div className="chat-drawer__header-main">{header}</div>}
        zIndex={1}
      >
        <div className="chat-drawer__surface" ref={containerRef as React.RefObject<HTMLDivElement>}>
          {children}
        </div>
      </Drawer>
    </aside>
  )
}
