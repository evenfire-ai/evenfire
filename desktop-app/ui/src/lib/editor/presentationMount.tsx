import type { ReactNode } from 'react'
import { Fragment } from 'react'
import { type Root, createRoot } from 'react-dom/client'

type Mount = {
  readonly token: symbol
  readonly container: HTMLElement
  readonly root: Root
  unsubscribe?: () => void
}

function CurrentPresentation({
  isCurrent,
  children,
}: {
  isCurrent: () => boolean
  children: ReactNode
}) {
  return isCurrent() ? <Fragment>{children}</Fragment> : null
}

/**
 * Owns one editor-only React root. Concealment removes its exact container from
 * the document synchronously; React unmount is deferred so an owner notification
 * can safely run during another root's commit. A retired root is never reattached.
 */
export class EditorPresentationMount {
  private current: Mount | null = null

  present(
    host: HTMLElement,
    child: ReactNode,
    isCurrent: () => boolean,
    subscribeCurrent: (listener: () => void) => () => void
  ): boolean {
    if (this.current || !host.isConnected || !isCurrent() || this.current || !host.isConnected)
      return false
    const container = host.ownerDocument.createElement('div')
    container.className = 'editor-presentation-root'
    container.dataset.editorPresentation = 'active'
    const root = createRoot(container)
    const mount: Mount = { token: Symbol('editor presentation mount'), container, root }
    this.current = mount
    try {
      host.append(container)
      const unsubscribe = subscribeCurrent(() => {
        if (this.current !== mount) return
        try {
          if (!isCurrent()) this.conceal(mount.token)
        } catch (error) {
          try {
            this.conceal(mount.token)
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'editor presentation revocation failed')
          }
          throw error
        }
      })
      if (this.current !== mount) {
        unsubscribe()
        return false
      }
      mount.unsubscribe = unsubscribe
      if (!isCurrent() || this.current !== mount || !container.isConnected) {
        this.conceal(mount.token)
        return false
      }
      root.render(<CurrentPresentation isCurrent={isCurrent}>{child}</CurrentPresentation>)
      return this.current === mount && container.isConnected
    } catch (error) {
      this.conceal(mount.token)
      throw error
    }
  }

  rehost(host: HTMLElement, token: symbol, isCurrent: () => boolean): boolean {
    const mount = this.current
    if (!mount || mount.token !== token || !host.isConnected) return false
    try {
      if (!isCurrent() || this.current !== mount || !host.isConnected) return false
      host.append(mount.container)
      if (
        this.current !== mount ||
        !host.isConnected ||
        !isCurrent() ||
        !mount.container.isConnected
      )
        return false
      return true
    } catch (error) {
      try {
        this.conceal(mount.token)
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'editor presentation rehost failed')
      }
      throw error
    }
  }

  conceal(token: symbol): boolean {
    const mount = this.current
    if (!mount || mount.token !== token) return false
    this.current = null
    const errors: unknown[] = []
    try {
      mount.unsubscribe?.()
    } catch (error) {
      errors.push(error)
    }
    try {
      const active = mount.container.ownerDocument.activeElement
      if (active instanceof HTMLElement && mount.container.contains(active)) active.blur()
    } catch (error) {
      errors.push(error)
    }
    try {
      mount.container.remove()
    } catch (error) {
      errors.push(error)
    }
    try {
      queueMicrotask(() => mount.root.unmount())
    } catch (error) {
      errors.push(error)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'editor presentation cleanup failed')
    return true
  }

  currentToken(): symbol | null {
    return this.current?.token ?? null
  }
}
