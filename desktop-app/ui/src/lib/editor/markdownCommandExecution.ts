import { loadMarkdownCommands } from './markdownCommands'

type CommandName = keyof typeof import('./markdownCommandsCatalog').commands
type Projection = { kind: 'concealed' } | { kind: 'visible'; text: string; revision: number }

/**
 * The host owns this command gesture and its synchronous input handler. Its
 * side-effect-free interaction revision advances for every mount, mode,
 * access, selection-owner, dialog or composition transition, including ABA.
 * `canExecute` checks the exact current entry and native node; neither this
 * projection nor a command grants read or write authority.
 */
type CommandRequest = {
  textarea: HTMLTextAreaElement
  command: CommandName
  current: () => Projection
  canExecute: () => boolean
  interactionRevision: () => number
}

/** Run only a still-current deliberate gesture after the lazy command import. */
export async function executeMarkdownCommand(
  request: CommandRequest
): Promise<'executed' | 'unavailable' | 'obsolete'> {
  const { textarea, command, current, canExecute, interactionRevision } = request
  const revision = interactionRevision()
  const view = current()
  if (!Number.isSafeInteger(revision) || revision < 0 || view.kind !== 'visible')
    return 'unavailable'
  const selection = {
    start: textarea.selectionStart,
    end: textarea.selectionEnd,
    direction: textarea.selectionDirection,
  }
  const stillCurrent = () => {
    if (
      !textarea.isConnected ||
      textarea.value !== view.text ||
      textarea.selectionStart !== selection.start ||
      textarea.selectionEnd !== selection.end ||
      textarea.selectionDirection !== selection.direction ||
      interactionRevision() !== revision
    )
      return false
    const allowed = canExecute()
    const after = current()
    return (
      allowed &&
      after.kind === 'visible' &&
      after.revision === view.revision &&
      after.text === view.text &&
      textarea.isConnected &&
      textarea.value === view.text &&
      textarea.selectionStart === selection.start &&
      textarea.selectionEnd === selection.end &&
      textarea.selectionDirection === selection.direction &&
      interactionRevision() === revision
    )
  }
  if (!stillCurrent()) return 'unavailable'
  const catalog = await loadMarkdownCommands()
  if (!stillCurrent()) return 'obsolete'
  if (
    typeof command !== 'string' ||
    !Object.prototype.hasOwnProperty.call(catalog.commands, command)
  )
    return 'unavailable'
  // UIW focuses before editing. Perform that observable transition first so
  // a focus handler cannot invalidate this gesture after the final check.
  textarea.focus({ preventScroll: true })
  if (!stillCurrent() || document.activeElement !== textarea) return 'obsolete'
  const orchestrator = new catalog.TextAreaCommandOrchestrator(textarea)
  const invalidated = Symbol('obsolete markdown command')
  let expectedText = view.text
  let expectedRevision = view.revision
  let expectedSelection = {
    start: textarea.selectionStart,
    end: textarea.selectionEnd,
    direction: textarea.selectionDirection,
  }
  const active = () => {
    if (
      !textarea.isConnected ||
      document.activeElement !== textarea ||
      interactionRevision() !== revision ||
      textarea.value !== expectedText ||
      textarea.selectionStart !== expectedSelection.start ||
      textarea.selectionEnd !== expectedSelection.end ||
      textarea.selectionDirection !== expectedSelection.direction
    )
      return false
    const allowed = canExecute()
    const after = current()
    return (
      allowed &&
      after.kind === 'visible' &&
      after.text === expectedText &&
      after.revision === expectedRevision &&
      textarea.isConnected &&
      document.activeElement === textarea &&
      interactionRevision() === revision &&
      textarea.value === expectedText &&
      textarea.selectionStart === expectedSelection.start &&
      textarea.selectionEnd === expectedSelection.end &&
      textarea.selectionDirection === expectedSelection.direction
    )
  }
  const requireActive = () => {
    if (!active()) throw invalidated
  }
  const state = () => {
    const result = orchestrator.getState()
    if (!result) throw invalidated
    return result
  }
  // The orchestrator's public text API is scoped to this invocation. Its
  // default replacement falls back after execCommand without another guard.
  orchestrator.textApi.setSelectionRange = range => {
    requireActive()
    textarea.setSelectionRange(range.start, range.end)
    expectedSelection = {
      start: textarea.selectionStart,
      end: textarea.selectionEnd,
      direction: textarea.selectionDirection,
    }
    requireActive()
    return state()
  }
  orchestrator.textApi.replaceSelection = text => {
    requireActive()
    const before = expectedText
    const next =
      before.slice(0, expectedSelection.start) + text + before.slice(expectedSelection.end)
    const inserted =
      typeof document.execCommand === 'function' &&
      document.execCommand(text ? 'insertText' : 'delete', false, text || undefined)
    if (!inserted) {
      // Native command handlers may synchronously revoke this gesture before
      // reporting failure; never perform the fallback against an obsolete node.
      requireActive()
      textarea.setRangeText(text, expectedSelection.start, expectedSelection.end, 'end')
      const event = document.createEvent('UIEvent')
      event.initEvent('input', true, false)
      textarea.dispatchEvent(event)
    }
    const accepted = current()
    if (
      accepted.kind !== 'visible' ||
      accepted.text !== next ||
      accepted.revision !== expectedRevision + (next === before ? 0 : 1)
    )
      throw invalidated
    expectedText = next
    expectedRevision = accepted.revision
    expectedSelection = {
      start: textarea.selectionStart,
      end: textarea.selectionEnd,
      direction: textarea.selectionDirection,
    }
    requireActive()
    return state()
  }
  try {
    orchestrator.executeCommand(catalog.commands[command])
    return 'executed'
  } catch (error) {
    if (error === invalidated) return 'obsolete'
    throw error
  }
}
