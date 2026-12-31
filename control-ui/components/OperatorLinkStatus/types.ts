import type { Administrator } from '@lib/administrators.types'

export type OperatorLinkStatusProps = {
  administrator: Administrator
  /** Everybody who administers, for the name of a Desktop user among them. */
  administrators: readonly Administrator[]
}
