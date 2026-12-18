// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { EditorEntryReadOwner } from './entry'
import { executeMarkdownCommand } from './markdownCommandExecution'
import { loadMarkdownCommands } from './markdownCommands'

async function setup() {
  const owner = new EditorEntryReadOwner({
    read: async () => ({
      kind: 'content',
      text: 'some text',
      version: 1,
      bytes: new TextEncoder().encode('some text'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  expect(owner.start()).toBe('started')
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  const input = owner.attachInput(
    () => true,
    () => 0
  )!
  const textarea = document.createElement('textarea')
  document.body.append(textarea)
  textarea.value = 'some text'
  textarea.setSelectionRange(5, 9)
  const accepted = vi.fn(() => {
    const view = owner.view()
    if (view.kind === 'visible') input.accept(view.revision, textarea.value)
  })
  textarea.addEventListener('input', accepted)
  let eligibility = 0
  let allowed = true
  const current = () => owner.view()
  const request = () => ({
    textarea,
    command: 'bold' as const,
    current,
    canExecute: () => allowed && owner.captureComposition() === null,
    interactionRevision: () => eligibility,
  })
  return {
    owner,
    input,
    textarea,
    accepted,
    request,
    deny: () => {
      allowed = false
      eligibility += 1
    },
    bumpInteraction: () => {
      eligibility += 1
    },
    cleanup: () => {
      input.dispose()
      owner.dispose()
      textarea.remove()
    },
  }
}

it('executes a current approved command on the native node and accepts its input once', async () => {
  const f = await setup()
  try {
    expect(await executeMarkdownCommand(f.request())).toBe('executed')
    expect(f.textarea.value).toBe('some **text**')
    expect([f.textarea.selectionStart, f.textarea.selectionEnd]).toEqual([7, 11])
    expect(f.accepted).toHaveBeenCalledTimes(1)
    expect(f.owner.view()).toMatchObject({ text: 'some **text**', revision: 1 })
  } finally {
    f.cleanup()
  }
})

it('matches the public orchestrator for every allowlisted command on the fallback path', async () => {
  const catalog = await loadMarkdownCommands()
  for (const command of Object.keys(catalog.commands) as Array<keyof typeof catalog.commands>) {
    const f = await setup()
    const original = document.createElement('textarea')
    document.body.append(original)
    original.value = 'some text'
    original.setSelectionRange(5, 9)
    const originalInput = vi.fn()
    original.addEventListener('input', originalInput)
    try {
      new catalog.TextAreaCommandOrchestrator(original).executeCommand(catalog.commands[command])
      expect(await executeMarkdownCommand({ ...f.request(), command }), command).toBe('executed')
      expect(f.textarea.value, command).toBe(original.value)
      expect([f.textarea.selectionStart, f.textarea.selectionEnd], command).toEqual([
        original.selectionStart,
        original.selectionEnd,
      ])
      expect(f.accepted.mock.calls.length, command).toBe(originalInput.mock.calls.length)
      expect(f.owner.view(), command).toMatchObject({ kind: 'visible', text: original.value })
    } finally {
      original.remove()
      f.cleanup()
    }
  }
})

it.each(['permission', 'revision', 'selection', 'replacement', 'composition'] as const)(
  'rejects a command that becomes stale while the command module loads: %s',
  async change => {
    const f = await setup()
    try {
      const pending = executeMarkdownCommand(f.request())
      if (change === 'permission') f.deny()
      if (change === 'revision') expect(f.input.accept(0, 'new source')).toBe(true)
      if (change === 'selection') f.textarea.setSelectionRange(0, 4)
      if (change === 'replacement') f.textarea.remove()
      if (change === 'composition') {
        expect(f.input.beginComposition()).not.toBeNull()
        f.bumpInteraction()
      }
      expect(await pending).not.toBe('executed')
      expect(f.textarea.value).toBe('some text')
      expect(f.accepted).not.toHaveBeenCalled()
    } finally {
      f.cleanup()
    }
  }
)

it('never executes a non-allowlisted runtime command', async () => {
  const f = await setup()
  try {
    expect(
      await executeMarkdownCommand({ ...f.request(), command: 'fullscreen' as never })
    ).not.toBe('executed')
    expect(f.textarea.value).toBe('some text')
    expect(f.accepted).not.toHaveBeenCalled()
  } finally {
    f.cleanup()
  }
})

it('rejects an interaction ABA even if the same node, text and selection return', async () => {
  const f = await setup()
  try {
    const pending = executeMarkdownCommand(f.request())
    f.textarea.setSelectionRange(0, 4)
    f.bumpInteraction()
    f.textarea.setSelectionRange(5, 9)
    f.bumpInteraction()
    expect(await pending).toBe('obsolete')
    expect(f.textarea.value).toBe('some text')
    expect(f.accepted).not.toHaveBeenCalled()
  } finally {
    f.cleanup()
  }
})

it('rejects a command after composition begins and ends without changing accepted text', async () => {
  const f = await setup()
  try {
    const pending = executeMarkdownCommand(f.request())
    const composition = f.input.beginComposition()!
    f.bumpInteraction()
    expect(composition.commit(0, 'some text')).toBe(true)
    f.bumpInteraction()
    expect(await pending).toBe('obsolete')
    expect(f.accepted).not.toHaveBeenCalled()
    expect(await executeMarkdownCommand(f.request())).toBe('executed')
    expect(f.accepted).toHaveBeenCalledTimes(1)
    expect(f.owner.view()).toMatchObject({ text: 'some **text**', revision: 1 })
  } finally {
    f.cleanup()
  }
})

it('rejects a permission check that synchronously changes its interaction revision', async () => {
  const f = await setup()
  try {
    const request = f.request()
    request.canExecute = () => {
      f.deny()
      return true
    }
    expect(await executeMarkdownCommand(request)).toBe('unavailable')
    expect(f.textarea.value).toBe('some text')
    expect(f.accepted).not.toHaveBeenCalled()
  } finally {
    f.cleanup()
  }
})

it('does not run the command if focusing the native source reentrantly conceals it', async () => {
  const f = await setup()
  try {
    f.textarea.addEventListener(
      'focus',
      () => {
        f.owner.conceal()
        f.bumpInteraction()
        f.textarea.remove()
      },
      { once: true }
    )
    const outcome = await executeMarkdownCommand(f.request())
    expect(f.owner.view()).toEqual({ kind: 'concealed' })
    expect(f.textarea.value).toBe('some text')
    expect(f.accepted).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(f.textarea)
    expect(outcome).not.toBe('executed')
  } finally {
    f.cleanup()
  }
})

it('does not continue a native command fallback after a synchronous authorization loss', async () => {
  const f = await setup()
  const previous = Object.getOwnPropertyDescriptor(document, 'execCommand')
  try {
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: vi.fn(() => {
        f.owner.conceal()
        f.bumpInteraction()
        f.textarea.remove()
        return false
      }),
    })
    const outcome = await executeMarkdownCommand(f.request())
    expect(f.owner.view()).toEqual({ kind: 'concealed' })
    expect(f.textarea.value).toBe('some text')
    expect(f.accepted).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(f.textarea)
    expect(outcome).not.toBe('executed')
  } finally {
    if (previous) Object.defineProperty(document, 'execCommand', previous)
    else Reflect.deleteProperty(document, 'execCommand')
    f.cleanup()
  }
})

it.each([false, true])(
  'checks a successful native command and subsequent input delivery (authority loss: %s)',
  async revoke => {
    const f = await setup()
    const previous = Object.getOwnPropertyDescriptor(document, 'execCommand')
    const native = vi.fn((_command: string, _showUi: boolean, text: string) => {
      f.textarea.setRangeText(text, f.textarea.selectionStart, f.textarea.selectionEnd, 'end')
      f.textarea.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })
    try {
      Object.defineProperty(document, 'execCommand', { configurable: true, value: native })
      if (revoke)
        f.textarea.addEventListener(
          'input',
          () => {
            f.owner.conceal()
            f.bumpInteraction()
            f.textarea.remove()
          },
          { once: true }
        )
      const outcome = await executeMarkdownCommand(f.request())
      expect(native).toHaveBeenCalledOnce()
      expect(f.accepted).toHaveBeenCalledTimes(1)
      if (revoke) {
        expect(outcome).toBe('obsolete')
        expect(f.owner.view()).toEqual({ kind: 'concealed' })
        expect([f.textarea.selectionStart, f.textarea.selectionEnd]).toEqual([13, 13])
        expect(f.owner.start()).toBe('started')
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        expect(f.owner.view()).toMatchObject({ text: 'some **text**', revision: 1 })
      } else {
        expect(outcome).toBe('executed')
        expect(f.owner.view()).toMatchObject({ text: 'some **text**', revision: 1 })
        expect([f.textarea.selectionStart, f.textarea.selectionEnd]).toEqual([7, 11])
      }
    } finally {
      if (previous) Object.defineProperty(document, 'execCommand', previous)
      else Reflect.deleteProperty(document, 'execCommand')
      f.cleanup()
    }
  }
)

it('does not report execution when native success produces no accepted input', async () => {
  const f = await setup()
  const previous = Object.getOwnPropertyDescriptor(document, 'execCommand')
  try {
    const native = vi.fn(() => true)
    Object.defineProperty(document, 'execCommand', { configurable: true, value: native })
    expect(await executeMarkdownCommand(f.request())).toBe('obsolete')
    expect(native).toHaveBeenCalledOnce()
    expect(f.accepted).not.toHaveBeenCalled()
    expect(f.owner.view()).toMatchObject({ text: 'some text', revision: 0 })
    expect(f.textarea.value).toBe('some text')
  } finally {
    if (previous) Object.defineProperty(document, 'execCommand', previous)
    else Reflect.deleteProperty(document, 'execCommand')
    f.cleanup()
  }
})

it('does not continue selection after reentrant extra edits return to the expected text', async () => {
  const f = await setup()
  try {
    f.textarea.addEventListener(
      'input',
      () => {
        expect(f.input.accept(1, 'intermediate')).toBe(true)
        expect(f.input.accept(2, 'some **text**')).toBe(true)
      },
      { once: true }
    )
    expect(await executeMarkdownCommand(f.request())).toBe('obsolete')
    expect(f.accepted).toHaveBeenCalledOnce()
    expect(f.owner.view()).toMatchObject({ text: 'some **text**', revision: 3 })
    expect([f.textarea.selectionStart, f.textarea.selectionEnd]).toEqual([13, 13])
  } finally {
    f.cleanup()
  }
})
