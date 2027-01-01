import { Notification } from 'electron'

type Closable = Pick<Notification, 'close'> & {
  on(event: 'close', listener: (details?: { reason?: string }) => void): unknown
  on(event: 'failed', listener: () => void): unknown
}

/**
 * The system notifications that this process showed, until they go. An exit takes them away: they
 * have text of the user who left, and a click would act for whoever is signed in by then.
 */
export class ShownNotifications {
  private readonly shown = new Set<Closable>()
  private exits = 0

  /**
   * Call before showing it. Answers whether the session it was for goes on: the click may be on its
   * way when an exit closes the notification.
   */
  add(notification: Closable): () => boolean {
    const exits = this.exits
    this.shown.add(notification)
    notification.on('close', details => {
      // Windows says so when the banner goes, with the notification still in the Action Center.
      if (details?.reason !== 'timedOut') this.shown.delete(notification)
    })
    notification.on('failed', () => this.shown.delete(notification))
    return () => this.exits === exits
  }

  closeAll(): void {
    this.exits += 1
    for (const notification of [...this.shown]) {
      this.shown.delete(notification)
      try {
        notification.close()
      } catch (error) {
        console.warn('[Desktop] Could not close a system notification:', error)
      }
    }
    if (process.platform !== 'darwin') return
    try {
      // Those of a previous run are still in the Notification Center, and no object of this one closes them.
      Notification.removeAll?.()
    } catch (error) {
      console.warn('[Desktop] Could not remove the earlier system notifications:', error)
    }
  }
}

export const shownNotifications = new ShownNotifications()
