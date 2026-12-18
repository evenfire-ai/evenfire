export interface SessionPresentation {
  /** Unique among the sessions every surface names. */
  label: string
  /** The disambiguator when the title collides, the agent label otherwise. */
  secondary: string
  /** The title the label was allocated from: the one copy every surface shows. */
  title: string
}
