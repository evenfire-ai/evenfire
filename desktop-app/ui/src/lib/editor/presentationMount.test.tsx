// @vitest-environment jsdom
import { useLayoutEffect } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { EditorMarkdownPreview } from '../../components/EditorMarkdownPreview'
import { EditorDocumentOwner } from './documentOwner'
import { EditorPresentationMount } from './presentationMount'

afterEach(cleanup)

async function makePreview() {
  const owner = new EditorDocumentOwner()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  const workspace = owner.getWorkspace()!
  const id = workspace.workspace.identity.workspaceIncarnation
  const admitted = owner.admitReadEntry(
    id,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: '# private',
        version: 1,
        bytes: new TextEncoder().encode('# private'),
        codec: { bom: false, newline: 'lf' },
        resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const reader = admitted.entry.value.reader
  reader.start()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  const preview = reader.attachPreview(
    () => true,
    () => 0
  )!
  preview.activate()
  return { owner, reader, preview, id }
}

it('detaches protected Preview and focus before purge returns, then unmounts after the current commit', async () => {
  const { owner, preview, id } = await makePreview()
  const mount = new EditorPresentationMount()
  const host = document.createElement('div')
  document.body.append(host)
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const current = () => preview.project().kind !== 'concealed'
    act(() => {
      expect(
        mount.present(
          host,
          <EditorMarkdownPreview preview={preview} onChange={() => {}} />,
          current,
          owner.subscribe
        )
      ).toBe(true)
    })
    const edit = screen.getByRole('button', { name: 'Edit' })
    edit.focus()
    expect(document.activeElement).toBe(edit)
    let protectedNodePresentAtReturn: boolean | null = null
    const Trigger = () => {
      useLayoutEffect(() => {
        owner.purgeReadEntries(id)
        protectedNodePresentAtReturn = Boolean(
          document.body.querySelector('[data-editor-presentation]') ||
          screen.queryByRole('heading', { name: 'private' }) ||
          screen.queryByRole('button', { name: 'Edit' })
        )
      }, [])
      return null
    }
    render(<Trigger />)
    expect(protectedNodePresentAtReturn).toBe(false)
    expect(document.activeElement).not.toBe(edit)
    expect(screen.queryByRole('heading', { name: 'private' })).toBeNull()
    await Promise.resolve()
    expect(errors.mock.calls).toEqual([])
  } finally {
    cleanup()
    host.remove()
    owner.destroy()
    errors.mockRestore()
  }
})

it('rejects a stale mount token and keeps a replacement mount attached', async () => {
  const { owner, preview } = await makePreview()
  const mount = new EditorPresentationMount()
  const firstHost = document.createElement('div')
  const secondHost = document.createElement('div')
  document.body.append(firstHost, secondHost)
  try {
    const isCurrent = () => preview.project().kind !== 'concealed'
    act(() => {
      mount.present(
        firstHost,
        <EditorMarkdownPreview preview={preview} onChange={() => {}} />,
        isCurrent,
        owner.subscribe
      )
    })
    const old = mount.currentToken()!
    expect(mount.conceal(old)).toBe(true)
    act(() => {
      mount.present(
        secondHost,
        <EditorMarkdownPreview preview={preview} onChange={() => {}} />,
        isCurrent,
        owner.subscribe
      )
    })
    const current = mount.currentToken()!
    expect(current).not.toBe(old)
    expect(mount.conceal(old)).toBe(false)
    expect(secondHost.querySelector('[data-editor-presentation]')).not.toBeNull()
    expect(mount.currentToken()).toBe(current)
    expect(mount.conceal(current)).toBe(true)
    await act(async () => {
      await Promise.resolve()
    })
  } finally {
    cleanup()
    firstHost.remove()
    secondHost.remove()
    owner.destroy()
  }
})

it('rehosts the same editor DOM and preserves its active selection when the route host returns', async () => {
  const { owner, preview } = await makePreview()
  const mount = new EditorPresentationMount()
  const firstHost = document.createElement('div')
  const returnedHost = document.createElement('div')
  const staleHost = document.createElement('div')
  document.body.append(firstHost, staleHost)
  const current = () => preview.project().kind !== 'concealed'
  try {
    act(() => {
      expect(
        mount.present(firstHost, <textarea defaultValue="draft text" />, current, owner.subscribe)
      ).toBe(true)
    })
    const textarea = firstHost.querySelector('textarea')!
    const token = mount.currentToken()!
    textarea.focus()
    textarea.setSelectionRange(2, 7)
    firstHost.remove()
    document.body.append(returnedHost)
    act(() => expect(mount.rehost(returnedHost, token!, current)).toBe(true))
    expect(returnedHost.querySelector('textarea')).toBe(textarea)
    expect(textarea.value).toBe('draft text')
    expect(textarea.selectionStart).toBe(2)
    expect(textarea.selectionEnd).toBe(7)
    expect(mount.currentToken()).not.toBeNull()
    expect(mount.rehost(staleHost, Symbol('stale mount'), current)).toBe(false)
    expect(mount.rehost(staleHost, token, () => false)).toBe(false)
    expect(returnedHost.querySelector('textarea')).toBe(textarea)
    expect(mount.currentToken()).not.toBeNull()
    await act(async () => {
      await Promise.resolve()
    })
  } finally {
    cleanup()
    firstHost.remove()
    staleHost.remove()
    returnedHost.remove()
    owner.destroy()
  }
})

it('rejects an obsolete authority receipt at mount and queued React render', async () => {
  const { owner, preview } = await makePreview()
  const mount = new EditorPresentationMount()
  const host = document.createElement('div')
  document.body.append(host)
  let activeReceipt = { id: 'A1' }
  const receipt = activeReceipt
  const isCurrent = () => activeReceipt === receipt && preview.project().kind !== 'concealed'
  try {
    const stale = <p>protected</p>
    expect(mount.present(host, stale, () => false, owner.subscribe)).toBe(false)
    expect(host.textContent).toBe('')

    const content = <p>protected</p>
    expect(mount.present(host, content, isCurrent, owner.subscribe)).toBe(true)
    activeReceipt = { id: 'B' }
    activeReceipt = { id: 'A2' }
    await act(async () => {
      await Promise.resolve()
    })
    expect(host.textContent).not.toContain('protected')
    expect(document.body.textContent).not.toContain('protected')
    const token = mount.currentToken()
    if (token) expect(mount.conceal(token)).toBe(true)
    expect(mount.present(host, content, isCurrent, owner.subscribe)).toBe(false)
    await act(async () => {
      await Promise.resolve()
    })
  } finally {
    cleanup()
    host.remove()
    owner.destroy()
  }
})

it('detaches before a reentrant child render can commit after the authority receipt changes', async () => {
  const { owner } = await makePreview()
  const mount = new EditorPresentationMount()
  const host = document.createElement('div')
  document.body.append(host)
  let receipt: object = { id: 'A1' }
  const captured = receipt
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const isCurrent = () => receipt === captured
  function InvalidatingChild() {
    receipt = { id: 'A2' }
    for (const listener of [...listeners]) listener()
    return <p>private in reentrant render</p>
  }
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    act(() => {
      expect(mount.present(host, <InvalidatingChild />, isCurrent, subscribe)).toBe(true)
    })
    expect(document.body.textContent).not.toContain('private in reentrant render')
    expect(host.querySelector('[data-editor-presentation]')).toBeNull()
    await act(async () => {
      await Promise.resolve()
    })
    expect(errors.mock.calls).toEqual([])
  } finally {
    cleanup()
    host.remove()
    owner.destroy()
    errors.mockRestore()
  }
})

it('detaches and schedules root cleanup even when subscription cleanup throws', async () => {
  const { owner } = await makePreview()
  const mount = new EditorPresentationMount()
  const host = document.createElement('div')
  document.body.append(host)
  try {
    act(() => {
      expect(
        mount.present(
          host,
          <p>private cleanup case</p>,
          () => true,
          () => () => {
            throw new Error('unsubscribe failed')
          }
        )
      ).toBe(true)
    })
    const token = mount.currentToken()!
    expect(() => mount.conceal(token)).toThrow('unsubscribe failed')
    expect(host.querySelector('[data-editor-presentation]')).toBeNull()
    expect(document.body.textContent).not.toContain('private cleanup case')
    await act(async () => {
      await Promise.resolve()
    })
  } finally {
    cleanup()
    host.remove()
    owner.destroy()
  }
})

it('fails closed and preserves the authority error when the current predicate throws', async () => {
  const { owner } = await makePreview()
  const mount = new EditorPresentationMount()
  const host = document.createElement('div')
  document.body.append(host)
  let listener: (() => void) | null = null
  let fail = false
  const failure = new Error('authority unavailable')
  try {
    act(() => {
      expect(
        mount.present(
          host,
          <p>private authority case</p>,
          () => {
            if (fail) throw failure
            return true
          },
          notify => {
            listener = notify
            return () => {
              listener = null
            }
          }
        )
      ).toBe(true)
    })
    fail = true
    expect(() => listener?.()).toThrow(failure)
    expect(host.querySelector('[data-editor-presentation]')).toBeNull()
    expect(document.body.textContent).not.toContain('private authority case')
    await act(async () => {
      await Promise.resolve()
    })
  } finally {
    cleanup()
    host.remove()
    owner.destroy()
  }
})
