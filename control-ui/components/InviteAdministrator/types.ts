import type { AddressLookup } from '@lib/administrators.types'

export type InviteAdministratorProps = {
  /** A refusal said that administrators are managed in another way now. */
  onModeChanged: () => void
}

/** An address with what control-api has said about it. */
export type CheckedAddress = { email: string; found: AddressLookup }

export type PromotedPerson = {
  userId: string
  /** The number after the promotion. */
  generation: string
  name: string
  email: string
  already: boolean
}
