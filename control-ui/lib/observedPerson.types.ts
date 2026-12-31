/** A person as an administrator saw them. */
export type ObservedPerson = {
  id: string
  name: string
  email: string
  isAdministrator: boolean
  /** Nothing about them can be changed any more. */
  isRemoved: boolean
  /** Changes with the address, the password and the access of the person. Decimal digits. */
  generation: string
}
