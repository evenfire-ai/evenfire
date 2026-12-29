import { Component, type ReactNode } from 'react'
import { reportPresentationError } from '../../lib/presentationInvalidation'

type Presentation = { receipt: object; failed: boolean; onFailure: (receipt: object) => void }
type Props = {
  revision: string
  active?: boolean
  canShowFailure?: () => boolean
  presentation?: Presentation
  children: ReactNode
}
type State = { revision: string; receipt: object | undefined; failed: boolean }

/** A presentation-local failure remains terminal until its accepted source changes. */
export class MarkdownFailureBoundary extends Component<Props, State> {
  state: State = {
    revision: this.props.revision,
    receipt: this.props.presentation?.receipt,
    failed: false,
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.revision === state.revision && props.presentation?.receipt === state.receipt
      ? null
      : { revision: props.revision, receipt: props.presentation?.receipt, failed: false }
  }

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true }
  }

  componentDidCatch(): void {
    const presentation = this.props.presentation
    if (
      !presentation ||
      this.props.active === false ||
      !this.state.failed ||
      this.state.receipt !== presentation.receipt ||
      this.state.revision !== this.props.revision
    )
      return
    try {
      presentation.onFailure(this.state.receipt)
    } catch {
      // Do not report the callback's exception: it may contain protected source or context.
      reportPresentationError(new Error('Markdown presentation failure bookkeeping failed'))
    }
  }

  render() {
    if (this.props.active === false) return null
    if (this.state.failed || this.props.presentation?.failed)
      return this.props.canShowFailure?.() === false ? null : (
        <p role="status">Could not display Markdown.</p>
      )
    return this.props.children
  }
}
