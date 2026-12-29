// @vitest-environment jsdom
import { StrictMode, createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AuthContext, type AuthContextValue } from '@contexts/AuthContext'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import fc from 'fast-check'
import { desktopQueryDefaults } from '@lib/queryClient'
import {
  accessibleResource,
  affordancesFailureMessage,
  affordancesResult,
  childView,
  heldAffordances,
  listAccessiblePage,
  listChildrenPage,
} from '@/gfs/__fixtures__/gfsProducerFixtures'
import { FilesPage } from '../FilesPage'

const handleFixture = vi.hoisted(() => ({ withheld: false }))
vi.mock('@components/GfsResourceMenu', async importOriginal => {
  const actual = await importOriginal<typeof import('@components/GfsResourceMenu')>()
  return {
    ...actual,
    GfsResourceMenu: (props: React.ComponentProps<typeof actual.GfsResourceMenu>) =>
      createElement(
        actual.GfsResourceMenu,
        handleFixture.withheld ? { ...props, ref: undefined } : props
      ),
  }
})

const workspace = 'folder-fixture'
const auth = {
  isAuthenticated: true,
  sessionGeneration: 0,
  me: { id: 'fixture-user', teamId: 'fixture-team' },
  runtimeConfigState: { envKey: 'fixture-environment' },
} as AuthContextValue
const clients: QueryClient[] = []

afterEach(() => {
  cleanup()
  handleFixture.withheld = false
  vi.useRealTimers()
  for (const client of clients.splice(0)) client.clear()
  Reflect.deleteProperty(window, 'clerum')
})

type RowName = 'report.txt' | 'Projects'

async function browse(
  names: readonly RowName[],
  onChildAffordance: (
    id: string,
    response: Awaited<ReturnType<typeof affordancesResult>>
  ) => Promise<Awaited<ReturnType<typeof affordancesResult>>> = async (_id, value) => value,
  offerInaccessibleChild = false,
  externalParent = false,
  sameId = false
) {
  const root = await listAccessiblePage([
    accessibleResource(workspace, 'Workspace', 'directory', {
      permissions: ['read', 'write', 'delete', 'manage_acl'],
    }),
    ...(externalParent
      ? [
          accessibleResource('subfolder-fixture', 'Projects', 'directory', {
            permissions: ['read', 'write'],
            parentResourceId: 'external-parent-fixture',
          }),
        ]
      : []),
  ])
  const children = await listChildrenPage([
    ...names.map(name =>
      childView(
        sameId ? 'same-fixture' : name === 'Projects' ? 'subfolder-fixture' : 'report-fixture',
        name,
        name === 'Projects' ? 'directory' : 'file',
        { parentResourceId: workspace }
      )
    ),
    ...(offerInaccessibleChild
      ? [
          childView('badge-fixture', 'Badge fixture', 'file', {
            parentResourceId: workspace,
            readable: false,
          }),
        ]
      : []),
  ])
  const permissions = await affordancesResult(
    heldAffordances(['read', 'write', 'create_child', 'delete', 'manage_acl'])
  )
  const copy = vi.fn(async () => undefined)
  const list = vi.fn(async () => children)
  const read = vi.fn(async (id: string) =>
    id === workspace ? permissions : onChildAffordance(id, permissions)
  )
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      auth: { getSessionGeneration: async () => 0 },
      gfs: {
        affordances: read,
        copyDeepLink: copy,
        listAccessible: vi.fn(async () => root),
        listChildren: list,
      },
    },
  })
  const client = new QueryClient({ defaultOptions: desktopQueryDefaults })
  clients.push(client)
  const view = render(
    <StrictMode>
      <AuthContext.Provider value={auth}>
        <QueryClientProvider client={client}>
          <FilesPage />
        </QueryClientProvider>
      </AuthContext.Provider>
    </StrictMode>
  )
  const enter = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Workspace' }))
    if (names.length) await screen.findByRole('button', { name: 'Open ' + names[0] })
    else await screen.findByText('This folder is empty')
  }
  return { enter, view, client, read, list, copy }
}

function itemState(menu: HTMLElement) {
  return within(menu)
    .getAllByRole('menuitem')
    .map(item => [
      item.textContent?.trim(),
      item.hasAttribute('disabled'),
      item.getAttribute('aria-disabled'),
    ])
}

const rows = ['report.txt', 'Projects'] as const
const row = (name: RowName) => screen.getByRole('button', { name: 'Open ' + name })
const trigger = (name: RowName) => screen.getByRole('button', { name: 'Options for ' + name })
const menu = (name: RowName) => screen.queryByRole('menu', { name: 'Actions for ' + name })
const nameButton = (name: RowName) => within(row(name)).getByRole('button', { name })
const actions = (name: RowName) =>
  itemState(screen.getByRole('menu', { name: 'Actions for ' + name }))
const events = ['trigger', 'context', 'escape', 'outside', 'settle', 'remount'] as const
type Event = (typeof events)[number]

// Abstract each mounted row as a visible/closed panel. There is no global
// exclusive owner. Direction of the opening notification, not the visible
// set, defines the inherited selected-row and parent observer slots.
type Model = {
  visible: Set<RowName>
  selected: RowName | null
  parent: string | null
}
type Real = Awaited<ReturnType<typeof browse>>
const initial = (): Model => ({ visible: new Set(), selected: null, parent: null })

function advance(model: Model, event: Event, name: RowName, parent = workspace) {
  if (event === 'settle') return
  const wasOpen = model.visible.has(name)
  if (event === 'context' && wasOpen) return
  if (event === 'context' || (event === 'trigger' && !wasOpen)) {
    model.visible.add(name)
    model.selected = name
    model.parent = parent
    return
  }
  if (event === 'escape' || event === 'outside' || event === 'remount') model.visible.clear()
  else model.visible.delete(name)
  if (wasOpen || !model.visible.size || event === 'escape' || event === 'outside') {
    model.selected = null
    model.parent = null
  }
}

function expectVisibility(model: Model, page: Real) {
  for (const name of rows) {
    expect(Boolean(menu(name))).toBe(model.visible.has(name))
    expect(trigger(name).getAttribute('aria-expanded')).toBe(String(model.visible.has(name)))
    const id = name === 'Projects' ? 'subfolder-fixture' : 'report-fixture'
    const query = page.client
      .getQueryCache()
      .getAll()
      .find(q => q.queryKey.includes(id) && q.queryKey.includes('affordances'))
    expect(query?.getObserversCount()).toBe(model.selected === name ? 2 : 1)
  }
}

function situation(real: Real) {
  return {
    listing: real.list.mock.calls.slice(),
    copy: real.copy.mock.calls.slice(),
    breadcrumb: screen.getByRole('button', { name: 'Workspace' }),
    location: window.location.href,
  }
}

function expectAccepted(real: Real, name: RowName, target: Element, x = 120) {
  const before = situation(real)
  const oldPanel = menu(name)
  const oldFocus = document.activeElement
  expect(fireEvent.contextMenu(target, { button: 2, clientX: x, clientY: 85 })).toBe(false)
  const panel = menu(name)
  expect(panel).not.toBeNull()
  expect(trigger(name).getAttribute('aria-expanded')).toBe('true')
  expect(situation(real)).toEqual(before)
  if (oldPanel) {
    expect(panel).toBe(oldPanel)
    expect(document.activeElement).toBe(oldFocus)
  }
  return panel!
}

function expectDeclined(name: RowName, target: Element) {
  expect(fireEvent.contextMenu(target, { button: 2 })).toBe(true)
  expect(menu(name)).toBeNull()
}

function dismiss() {
  fireEvent.keyDown(window, { key: 'Escape' })
}

async function settle(scheduler: fc.Scheduler) {
  await act(async () => {
    await scheduler.waitIdle()
  })
}

class Gesture implements fc.AsyncCommand<Model, { page: Real; drain(): Promise<void> }> {
  constructor(
    readonly event: Event,
    readonly name: RowName
  ) {}
  check() {
    return true
  }
  async run(model: Model, real: { page: Real; drain(): Promise<void> }) {
    const old = trigger(this.name)
    advance(model, this.event, this.name)
    switch (this.event) {
      case 'trigger':
        fireEvent.click(old)
        break
      case 'context':
        expectAccepted(real.page, this.name, nameButton(this.name))
        break
      case 'escape':
        dismiss()
        break
      case 'outside':
        fireEvent.mouseDown(document.body)
        break
      case 'settle':
        await real.drain()
        break
      case 'remount':
        real.page.view.unmount()
        await real.drain()
        real.page = await browse(rows)
        await real.page.enter()
        expect(trigger(this.name)).not.toBe(old)
        break
    }
    expectVisibility(model, real.page)
  }
  toString() {
    return this.event + '(' + this.name + ')'
  }
}

async function checkModel(vocabulary: readonly Event[]) {
  const commands = vocabulary.flatMap(event =>
    rows.map(name => fc.constant(new Gesture(event, name)))
  )
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.commands(commands, { maxCommands: 8 }),
      async (scheduler, sequence) => {
        const page = await browse(rows, (id, value) =>
          scheduler.schedule(Promise.resolve(value), id)
        )
        const drain = () => settle(scheduler)
        try {
          await page.enter()
          const model = initial()
          const real = { page, drain }
          await fc.asyncModelRun(() => ({ model, real }), sequence)
          await drain()
          expectVisibility(model, real.page)
        } finally {
          cleanup()
          await drain()
          for (const client of clients.splice(0)) client.clear()
        }
      }
    ),
    { seed: 356, numRuns: 20 }
  )
}

it('T2 strict baseline generated trigger, dismissal, overlap and remount schedules', async () => {
  await checkModel(events.filter(event => event !== 'context'))
})
it('T1/T2 complete generated context schedules', async () => {
  await checkModel(events)
})

it.each(rows)('T1 parity, repeated context and Escape focus for %s', async name => {
  const real = await browse(rows)
  await real.enter()
  trigger(name).getBoundingClientRect = () => new DOMRect(250, 50, 32, 24)
  fireEvent.click(trigger(name))
  const baselineActions = actions(name)
  const baselineFocus = document.activeElement?.getAttribute('data-gfs-action')
  const baselineGeometry = menu(name)!.style.cssText
  dismiss()
  expect(document.activeElement).toBe(trigger(name))

  expectAccepted(real, name, nameButton(name))
  expect(actions(name)).toEqual(baselineActions)
  expect(document.activeElement?.getAttribute('data-gfs-action')).toBe(baselineFocus)
  expect(menu(name)!.style.cssText).toBe(baselineGeometry)
  expect(menu(rows.find(other => other !== name)!)).toBeNull()
  const differentFocus = within(menu(name)!).getAllByRole('menuitem').at(-1)!
  differentFocus.focus()
  expect(document.activeElement).toBe(differentFocus)
  expectAccepted(real, name, row(name), 185)
  dismiss()
  expect(document.activeElement).toBe(trigger(name))
  expectAccepted(real, name, row(name))
  fireEvent.mouseDown(document.body)
  expect(menu(name)).toBeNull()
  expectAccepted(real, name, row(name))
})

it.each(['trigger', 'context'] as const)('T1 Share hover resets on reopening via %s', async via => {
  const name = 'Projects'
  const real = await browse(rows)
  await real.enter()
  fireEvent.click(trigger(name))
  const share = () => within(menu(name)!).getByRole('menuitem', { name: 'Share' })
  const flyout = () => screen.queryByRole('menu', { name: 'Share options for ' + name })
  fireEvent.pointerMove(menu(name)!)
  fireEvent.mouseDown(document.body) // closes without consuming the armed move
  expect(menu(name)).toBeNull()
  if (via === 'trigger') fireEvent.click(trigger(name))
  else expectAccepted(real, name, row(name))
  fireEvent.pointerMove(share())
  expect(flyout()).toBeNull()
  fireEvent.pointerMove(menu(name)!)
  fireEvent.pointerMove(share())
  expect(flyout()).not.toBeNull()
})

it.each([
  ['row', (name: RowName) => row(name)],
  ['name', nameButton],
  ['size', (name: RowName) => row(name).querySelector('.da-gfs-drive__size')!],
  ['icon', (name: RowName) => row(name).querySelector('.da-gfs-list__icon svg')!],
] as const)('T3 eligible %s including non-editable selection', async (_label, hit) => {
  const name = 'report.txt'
  const real = await browse(rows)
  await real.enter()
  const focusTarget = row(name)
  focusTarget.focus()
  expect(document.activeElement).toBe(focusTarget)
  for (const source of [row(name), row('Projects')]) {
    const selection = window.getSelection()!
    const range = document.createRange()
    range.selectNodeContents(source.querySelector('.da-gfs-drive__size')!)
    selection.removeAllRanges()
    selection.addRange(range)
    expect(selection.isCollapsed).toBe(false)
    expectAccepted(real, name, hit(name))
    dismiss()
  }
  window.getSelection()?.removeAllRanges()
})

it.each(['Share', 'Download', 'Rename', 'Options'] as const)(
  'T3 excluded inline %s',
  async label => {
    const name = 'report.txt'
    const real = await browse(rows)
    await real.enter()
    const target = await within(row(name)).findByRole('button', {
      name: new RegExp('^' + label + ' (for )?' + name + '$'),
    })
    expectDeclined(name, target.querySelector('svg') ?? target)
    expect(real.copy).not.toHaveBeenCalled()
    expectAccepted(real, name, row(name))
  }
)

it('T3 portal own suppression does not open a row or pull focus', async () => {
  const name = 'Projects'
  const real = await browse(rows)
  await real.enter()
  fireEvent.click(trigger(name))
  const panel = menu(name)!
  expect(row(name).contains(panel)).toBe(false)
  const finalItem = within(panel).getAllByRole('menuitem').at(-1)!
  finalItem.focus()
  const event = new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })
  const prevent = vi.spyOn(event, 'preventDefault')
  const bubble = vi.fn()
  document.addEventListener('contextmenu', bubble, { once: true })
  try {
    expect(fireEvent(finalItem, event)).toBe(false) // the portal itself
    expect(prevent).toHaveBeenCalledTimes(1)
    expect(bubble).toHaveBeenCalledOnce()
    const surfaceEvent = new MouseEvent('contextmenu', {
      button: 2,
      bubbles: true,
      cancelable: true,
    })
    const surfacePrevent = vi.spyOn(surfaceEvent, 'preventDefault')
    expect(fireEvent(panel, surfaceEvent)).toBe(false)
    expect(surfacePrevent).toHaveBeenCalledTimes(1)
  } finally {
    document.removeEventListener('contextmenu', bubble)
  }
  expect(document.activeElement).toBe(finalItem)
  expect(menu(name)).toBe(panel)
  expect(menu('report.txt')).toBeNull()
})

it.each(['trigger', 'context'] as const)(
  'T5 permission loading, refresh and revocation via %s',
  async via => {
    const name = 'Projects'
    const id = 'subfolder-fixture'
    type Permission = Awaited<ReturnType<typeof affordancesResult>>
    const first = Promise.withResolvers<Permission>()
    const next = Promise.withResolvers<Permission>()
    const denied = await affordancesResult(heldAffordances(['read']))
    let result = first.promise
    let allowed!: Permission
    const real = await browse(rows, (resource, value) => {
      if (resource !== id) return Promise.resolve(value)
      allowed = value
      return result
    })
    await real.enter()
    await waitFor(() => expect(real.read).toHaveBeenCalledWith(id, 'main'))
    const beforeCount = real.read.mock.calls.length
    if (via === 'trigger') fireEvent.click(trigger(name))
    else expectAccepted(real, name, row(name))
    const rename = () => within(menu(name)!).getByRole('menuitem', { name: 'Rename' })
    const isDisabled = () =>
      rename().hasAttribute('disabled') || rename().getAttribute('aria-disabled') === 'true'
    expect(isDisabled()).toBe(true)
    await act(async () => first.resolve(allowed))
    await waitFor(() => expect(isDisabled()).toBe(false))
    expect(real.read).toHaveBeenCalledTimes(beforeCount)
    const key = real.client
      .getQueryCache()
      .getAll()
      .find(
        query => query.queryKey.includes(id) && query.queryKey.includes('affordances')
      )!.queryKey
    result = next.promise
    let refresh!: Promise<void>
    act(() => {
      refresh = real.client.invalidateQueries({ queryKey: key })
    })
    await waitFor(() => expect(real.client.isFetching({ queryKey: key })).toBe(1))
    expect(isDisabled()).toBe(false)
    await act(async () => {
      next.resolve(denied)
      await refresh
    })
    await waitFor(() => expect(isDisabled()).toBe(true))
    expect(menu(name)).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Open ' + name })).not.toBeNull()
  }
)

it.each(['trigger', 'context'] as const)(
  'T5 stale cache, producer error, and recovery via %s',
  async via => {
    const name = 'Projects'
    const id = 'subfolder-fixture'
    const failure = await affordancesFailureMessage(
      403,
      { code: 'forbidden', message: 'fixture denial' },
      id
    )
    let fail = false
    const real = await browse(rows, async (resource, value) => {
      if (resource === id && fail) throw new Error(failure)
      return value
    })
    await real.enter()
    const renameButton = await screen.findByRole('button', { name: 'Rename Projects' })
    await waitFor(() => expect((renameButton as HTMLButtonElement).disabled).toBe(false))
    const query = real.client
      .getQueryCache()
      .getAll()
      .find(q => q.queryKey.includes(id) && q.queryKey.includes('affordances'))!
    // Backdate the producer result to exercise the real cache policy without a timer.
    act(() => {
      real.client.setQueryData(query.queryKey, query.state.data, { updatedAt: Date.now() - 20_000 })
    })
    if (via === 'trigger') fireEvent.click(trigger(name))
    else expectAccepted(real, name, row(name))
    const rename = () => within(menu(name)!).getByRole('menuitem', { name: 'Rename' })
    const enabled = () =>
      rename().getAttribute('aria-disabled') !== 'true' && !rename().hasAttribute('disabled')
    expect(enabled()).toBe(true)
    fail = true
    await act(async () => {
      await real.client.invalidateQueries({ queryKey: query.queryKey })
    })
    const notice = await within(row(name)).findByRole('alert')
    expect(notice.textContent).toContain('Could not verify permissions')
    expect(enabled()).toBe(false)
    dismiss()
    if (via === 'context') expectAccepted(real, name, notice)
    else fireEvent.click(trigger(name))
    expect(enabled()).toBe(false)
    fail = false
    await act(async () => {
      await real.client.invalidateQueries({ queryKey: query.queryKey })
    })
    await waitFor(() => expect(enabled()).toBe(true))
  }
)

it('T3 inaccessible resource badge is ordinary content', async () => {
  const real = await browse(rows, undefined, true)
  await real.enter()
  const badge = await screen.findByText('No access')
  const owner = badge.closest('[role="button"]')!
  expect(owner.getAttribute('aria-label')).toContain('Badge fixture')
  expect(fireEvent.contextMenu(badge, { button: 2 })).toBe(false)
  expect(screen.queryByRole('menu', { name: 'Actions for Badge fixture' })).not.toBeNull()
  expect(real.copy).not.toHaveBeenCalled()
})

it('T3 rename input, form, and controls keep native handling', async () => {
  const name = 'Projects'
  const real = await browse(rows)
  await real.enter()
  const rename = await screen.findByRole('button', { name: 'Rename Projects' })
  await waitFor(() => expect((rename as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(rename)
  const input = (await within(row(name)).findByRole('textbox', {
    name: 'New name',
  })) as HTMLInputElement
  input.setSelectionRange(0, 4)
  for (const target of [
    input,
    input.closest('form')!,
    within(row(name)).getByRole('button', { name: 'Save name' }),
    within(row(name)).getByRole('button', { name: 'Cancel rename' }),
  ]) {
    expectDeclined(name, target)
  }
  expect(input.selectionEnd).toBe(4)
  expect(document.activeElement).toBe(input)
  expectAccepted(real, name, row(name).querySelector('.da-gfs-drive__size')!)
})

it.each(['trigger', 'context'] as const)(
  'T5 selected action dismisses before reaching the same resource handler via %s',
  async via => {
    const name = 'Projects'
    const real = await browse(rows)
    await real.enter()
    if (via === 'trigger') fireEvent.click(trigger(name))
    else expectAccepted(real, name, row(name))
    expect(real.copy).not.toHaveBeenCalled()
    fireEvent.click(within(menu(name)!).getByRole('menuitem', { name: 'Share' }))
    const flyout = screen.getByRole('menu', { name: 'Share options for ' + name })
    const copyItem = within(flyout).getByRole('menuitem', { name: 'Copy link' })
    fireEvent.click(copyItem)
    expect(menu(name)).toBeNull()
    expect(real.copy.mock.calls).toEqual([['gfs://main/subfolder-fixture']])
  }
)

it.each(['trigger', 'context'] as const)(
  'T2 late settlement after overlap, dismissal and StrictMode remount via %s',
  async via => {
    const scheduler = fc.schedulerFor([2, 1])
    const real = await browse(rows, (id, value) => scheduler.schedule(Promise.resolve(value), id))
    await real.enter()
    const model = initial()
    for (const name of rows) {
      if (via === 'trigger') fireEvent.click(trigger(name))
      else expectAccepted(real, name, row(name))
      advance(model, via, name)
      expectVisibility(model, real)
    }
    fireEvent.click(trigger('Projects'))
    advance(model, 'trigger', 'Projects')
    expectVisibility(model, real)
    expect(menu('report.txt')).not.toBeNull()
    const old = trigger('report.txt')
    real.view.unmount()
    const again = await browse(rows)
    await again.enter()
    advance(model, 'remount', 'report.txt')
    await settle(scheduler)
    expect(trigger('report.txt')).not.toBe(old)
    expectVisibility(model, again)
    if (via === 'trigger') fireEvent.click(trigger('report.txt'))
    else expectAccepted(again, 'report.txt', row('report.txt'))
    expect(menu('report.txt')).not.toBeNull()
  }
)

it.each(['button', 'input', 'link', 'contenteditable', 'role-control'] as const)(
  'T3 excludes unrelated nested %s without cancelling native context',
  async variant => {
    const name = 'Projects'
    const real = await browse(rows)
    await real.enter()
    const element = document.createElement(
      {
        button: 'button',
        input: 'input',
        link: 'a',
        contenteditable: 'span',
        'role-control': 'span',
      }[variant]
    )
    if (variant === 'button') element.setAttribute('disabled', '')
    if (variant === 'link') element.setAttribute('href', '#fixture')
    if (variant === 'contenteditable') element.setAttribute('contenteditable', 'true')
    if (variant === 'role-control') element.setAttribute('role', 'checkbox')
    row(name).append(element)
    try {
      const before = situation(real)
      expectDeclined(name, element)
      expect(situation(real)).toEqual(before)
      expectAccepted(real, name, row(name))
    } finally {
      element.remove()
    }
  }
)

it('T3 ordinary size cell remains eligible while the same row is renaming', async () => {
  const name = 'Projects'
  const real = await browse(rows)
  await real.enter()
  const rename = await screen.findByRole('button', { name: 'Rename Projects' })
  await waitFor(() => expect((rename as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(rename)
  const input = await within(row(name)).findByRole('textbox', { name: 'New name' })
  expectDeclined(name, input)
  expectAccepted(real, name, row(name).querySelector('.da-gfs-drive__size')!)
})

it('T4 delivered secondary sequence observes no primary navigation (renderer only)', async () => {
  const name = 'Projects'
  const real = await browse(rows)
  await real.enter()
  const target = nameButton(name)
  const before = situation(real)
  fireEvent.mouseDown(target, { button: 2 })
  const panel = expectAccepted(real, name, target)
  fireEvent.mouseUp(target, { button: 2 })
  fireEvent(target, new MouseEvent('auxclick', { button: 2, bubbles: true }))
  expect(menu(name)).toBe(panel)
  expect(situation(real)).toEqual(before)
  dismiss()
  fireEvent.click(target)
  await waitFor(() => expect(real.list.mock.calls.length).toBeGreaterThan(before.listing.length))
})

it.each(['trigger', 'context'] as const)(
  'T5 external source-parent observer follows opening and dismissal via %s',
  async via => {
    const real = await browse(rows, undefined, false, true)
    const name = 'Projects'
    const parent = 'external-parent-fixture'
    const model = initial()
    await screen.findByRole('button', { name: 'Open Projects' })
    const count = () =>
      real.client
        .getQueryCache()
        .getAll()
        .find(q => q.queryKey.includes(parent) && q.queryKey.includes('affordances'))
        ?.getObserversCount() ?? 0
    expect(count()).toBe(0)
    if (via === 'trigger') fireEvent.click(trigger(name))
    else {
      const delivered = fireEvent.contextMenu(row(name), { button: 2 })
      expect(delivered).toBe(false)
    }
    advance(model, via, name, parent)
    await waitFor(() => expect(count()).toBe(Number(model.parent === parent)))
    expect(real.read).toHaveBeenCalledWith(parent, 'main')
    expect(menu(name)).not.toBeNull()
    dismiss()
    advance(model, 'escape', name, parent)
    expect(menu(name)).toBeNull()
    expect(count()).toBe(Number(model.parent === parent))
  }
)

it('T2-H missing handle leaves native context and trigger functional', async () => {
  handleFixture.withheld = true
  const real = await browse(rows)
  await real.enter()
  expectDeclined('report.txt', row('report.txt'))
  fireEvent.click(trigger('report.txt'))
  expect(menu('report.txt')).not.toBeNull()
})

it('T2 same resource ID does not route to another mounted row', async () => {
  const real = await browse(rows, undefined, false, false, true)
  await real.enter()
  expectAccepted(real, 'report.txt', row('report.txt'))
  expect(trigger('Projects').getAttribute('aria-expanded')).toBe('false')
  dismiss()
  expectAccepted(real, 'Projects', row('Projects'))
  expect(trigger('report.txt').getAttribute('aria-expanded')).toBe('false')
})

it('T3 accepted context stops bubbling while excluded context bubbles', async () => {
  const real = await browse(rows)
  await real.enter()
  const bubble = vi.fn()
  document.addEventListener('contextmenu', bubble)
  try {
    expectDeclined('report.txt', trigger('report.txt'))
    expect(bubble).toHaveBeenCalledTimes(1)
    expectAccepted(real, 'report.txt', row('report.txt'))
    expect(bubble).toHaveBeenCalledTimes(1)
  } finally {
    document.removeEventListener('contextmenu', bubble)
  }
})

it('T3 menu wrapper keeps native context handling', async () => {
  const real = await browse(rows)
  await real.enter()
  expectDeclined('report.txt', trigger('report.txt').closest('.da-gfs-resource-menu')!)
  expectAccepted(real, 'report.txt', row('report.txt'))
})
