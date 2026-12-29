import { expect, it, vi } from 'vitest'
import { EditorEntryReadOwner } from './entry'

const content = (text: string, version: number) => ({
  kind: 'content' as const,
  text,
  version,
  bytes: new TextEncoder().encode(text),
  codec: { bom: false, newline: 'lf' as const },
  resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
})
const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}
const setup = async (text = 'base') => {
  const read = vi.fn().mockResolvedValue(content(text, 1))
  const owner = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  owner.start()
  await flush()
  return { owner, read }
}

it('owns Preview with the entry and synchronously removes it on accepted input', async () => {
  const { owner, read } = await setup()
  try {
    const preview = owner.attachPreview(
      () => true,
      () => 0
    )!
    expect(preview.activate()).toBe('started')
    const first = preview.project()
    expect(first).toMatchObject({ kind: 'preview', text: 'base', revision: 0 })
    read.mockResolvedValueOnce(content('base', 2))
    owner.start()
    await flush()
    expect(preview.project()).toBe(first)
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'changed')).toBe(true)
    expect(preview.project()).toEqual({ kind: 'edit' })
    expect(preview.activate()).toBe('started')
    expect(preview.project()).toMatchObject({ kind: 'preview', text: 'changed', revision: 1 })
  } finally {
    owner.dispose()
  }
})

it('retains failed-revision suppression across remount and concealment but not retirement', async () => {
  const { owner } = await setup()
  const first = owner.attachPreview(
    () => true,
    () => 0
  )!
  expect(first.activate()).toBe('started')
  const rendered = first.project()
  if (rendered.kind !== 'preview') throw new Error('expected Preview')
  expect(first.fail(rendered.token)).toBe(true)
  first.dispose()
  const second = owner.attachPreview(
    () => true,
    () => 0
  )!
  expect(second.activate()).toBe('failed_revision')
  owner.conceal()
  expect(second.project()).toEqual({ kind: 'concealed' })
  owner.start()
  await flush()
  expect(second.project()).toEqual({ kind: 'edit' })
  expect(second.activate()).toBe('failed_revision')
  owner.dispose()
  expect(second.project()).toEqual({ kind: 'concealed' })
  expect(second.activate()).toBe('unavailable')
  expect(second.fail(rendered.token)).toBe(false)
})

it('fences stale mount callbacks without allowing an old cleanup to detach the successor', async () => {
  const { owner } = await setup()
  try {
    const first = owner.attachPreview(
      () => true,
      () => 0
    )!
    expect(first.activate()).toBe('started')
    const rendered = first.project()
    if (rendered.kind !== 'preview') throw new Error('expected Preview')
    const second = owner.attachPreview(
      () => true,
      () => 0
    )!
    expect(first.project()).toEqual({ kind: 'concealed' })
    expect(first.fail(rendered.token)).toBe(false)
    first.dispose()
    expect(second.activate()).toBe('started')
    expect(second.project()).toMatchObject({ kind: 'preview', text: 'base' })
    owner.detach()
    expect(second.project()).toEqual({ kind: 'concealed' })
    owner.attach()
    expect(second.activate()).toBe('unavailable')
    expect(
      owner
        .attachPreview(
          () => true,
          () => 0
        )!
        .activate()
    ).toBe('started')
  } finally {
    owner.dispose()
  }
})

it('blocks composition and oversized drafts before Preview without changing accepted work', async () => {
  const { owner } = await setup()
  try {
    const preview = owner.attachPreview(
      () => true,
      () => 0
    )!
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    const composition = input.beginComposition()!
    expect(preview.activate()).toBe('unavailable')
    expect(composition.commit(0, 'changed')).toBe(true)
    expect(preview.activate()).toBe('started')
    preview.edit()
    expect(input.accept(1, 'x'.repeat(2 * 1024 * 1024))).toBe(true)
    expect(preview.activate()).toBe('started')
    preview.edit()
    expect(input.accept(2, 'x'.repeat(2 * 1024 * 1024 + 1))).toBe(true)
    expect(preview.activate()).toBe('unavailable')
    expect(owner.view()).toMatchObject({ revision: 3 })
  } finally {
    owner.dispose()
  }
})

it('retains an unencodable local draft and permits Preview after correction', async () => {
  const { owner } = await setup()
  try {
    const preview = owner.attachPreview(
      () => true,
      () => 0
    )!
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, 'draft\ud800')).toBe(true)
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'draft\ud800', revision: 1 })
    expect(preview.activate()).toBe('unavailable')
    expect(input.accept(1, 'draft fixed')).toBe(true)
    expect(preview.activate()).toBe('started')
    expect(preview.project()).toMatchObject({ kind: 'preview', text: 'draft fixed', revision: 2 })
  } finally {
    owner.dispose()
  }
})

it('counts BOM and CRLF expansion at the inclusive Preview size boundary', async () => {
  const text = `${'x'.repeat(2 * 1024 * 1024 - 5)}\n`
  const source = { ...content(text, 1), codec: { bom: true, newline: 'crlf' as const } }
  const owner = new EditorEntryReadOwner({
    read: async () => source,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    const preview = owner.attachPreview(
      () => true,
      () => 0
    )!
    expect(preview.activate()).toBe('started')
    preview.edit()
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, `${text}x`)).toBe(true)
    expect(preview.activate()).toBe('unavailable')
    expect(owner.view()).toMatchObject({ kind: 'visible', revision: 1 })
  } finally {
    owner.dispose()
  }
})

it('does not offer Markdown Preview for a TXT entry', async () => {
  const source = {
    ...content('text', 1),
    resource: { drive: 'main', resourceId: 'resource', name: 'note.txt' } as never,
  }
  const owner = new EditorEntryReadOwner({
    read: async () => source,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await flush()
    expect(owner.view()).toMatchObject({ kind: 'visible', text: 'text' })
    expect(
      owner
        .attachPreview(
          () => true,
          () => 0
        )!
        .activate()
    ).toBe('unavailable')
  } finally {
    owner.dispose()
  }
})

it('fences a Preview gesture if composition begins reentrantly during its eligibility check', async () => {
  const { owner } = await setup()
  try {
    const input = owner.attachInput(
      () => true,
      () => 0
    )!
    let hold: ReturnType<typeof input.beginComposition> = null
    const preview = owner.attachPreview(
      () => {
        hold = input.beginComposition()
        return true
      },
      () => 0
    )!
    expect(preview.activate()).toBe('unavailable')
    expect(hold).not.toBeNull()
    expect(preview.project()).toEqual({ kind: 'edit' })
  } finally {
    owner.dispose()
  }
})

it.each([
  'unsupported_type',
  'invalid_utf8',
  'unsupported_newlines',
  'content_too_large',
  'incompatible_source',
] as const)(
  'removes the current Preview when a later read restricts the source: %s',
  async restriction => {
    const { owner, read } = await setup()
    try {
      const preview = owner.attachPreview(
        () => true,
        () => 0
      )!
      expect(preview.activate()).toBe('started')
      expect(preview.project()).toMatchObject({ kind: 'preview', text: 'base' })
      if (restriction === 'incompatible_source') {
        const changed = content('base', 2)
        read.mockResolvedValueOnce({
          ...changed,
          resource: { drive: 'main', resourceId: 'resource', name: 'note.txt' },
        })
      } else read.mockResolvedValueOnce({ kind: 'failure', reason: restriction })
      owner.start()
      await flush()
      expect(preview.project()).toEqual({ kind: 'edit' })
      expect(preview.activate()).toBe('unavailable')
    } finally {
      owner.dispose()
    }
  }
)
