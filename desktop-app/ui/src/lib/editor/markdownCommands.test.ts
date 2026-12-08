// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { loadMarkdownCommands } from './markdownCommands'

it('loads exactly the approved commands and executes the real bold command on a native textarea', async () => {
  const { commands, TextAreaCommandOrchestrator } = await loadMarkdownCommands()
  expect(Object.keys(commands)).toEqual([
    'bold',
    'italic',
    'strikethrough',
    'title1',
    'title2',
    'title3',
    'title4',
    'title5',
    'title6',
    'hr',
    'link',
    'quote',
    'code',
    'codeBlock',
    'comment',
    'image',
    'table',
    'unorderedListCommand',
    'orderedListCommand',
    'checkedListCommand',
  ])
  expect(Object.values(commands).every(command => typeof command.execute === 'function')).toBe(true)

  const textarea = document.createElement('textarea')
  document.body.append(textarea)
  textarea.value = 'some text'
  textarea.setSelectionRange(5, 9)
  const onInput = vi.fn()
  textarea.addEventListener('input', onInput)
  new TextAreaCommandOrchestrator(textarea).executeCommand(commands.bold)
  expect(textarea.value).toBe('some **text**')
  expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([7, 11])
  expect(onInput).toHaveBeenCalledTimes(1)
  textarea.remove()
})
