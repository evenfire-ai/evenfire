// @vitest-environment jsdom
import { useLayoutEffect } from 'react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as renderer from '@lib/gfsMermaid'
import { downloadResult, resolvedFile } from '@/gfs/__fixtures__/gfsProducerFixtures'
import { GfsMarkdownPreviewBody } from './Body'
import { MermaidDiagram } from './MermaidDiagram'

const diagram = 'flowchart LR\n A[First] --> B[Last]'
type Appearance = 'light' | 'dark'
let real: (typeof import('mermaid'))['default']

beforeAll(async () => {
  real = (await import('mermaid')).default
  Object.assign(globalThis, { CSSStyleSheet: window.CSSStyleSheet })
  Object.defineProperty(SVGElement.prototype, 'getBBox', {
    configurable: true,
    value: () => ({ x: 0, y: 0, width: 100, height: 30 }),
  })
  Object.defineProperty(SVGElement.prototype, 'getComputedTextLength', {
    configurable: true,
    value: () => 100,
  })
})
afterEach(() => {
  cleanup()
  renderer.resetGfsMermaidForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function deferred() {
  let release!: () => void
  const promise = new Promise<void>(resolve => {
    release = resolve
  })
  return { promise, release }
}

it('R4 retires a removed fence for admission by the ancestor layout effects', async () => {
  const importGate = deferred()
  const nativeRender = vi.fn(real.render.bind(real))
  renderer.resetGfsMermaidForTests(async () => {
    await importGate.promise
    return { default: { ...real, render: nativeRender } }
  })
  // Observe the production admission predicate without replacing the service.
  const call = vi.spyOn(renderer, 'renderMermaidToDataUri')
  const sample: Array<boolean | undefined> = []
  function Parent({ live }: { live: boolean }) {
    useLayoutEffect(() => {
      if (!live) sample.push(call.mock.lastCall?.[1]?.())
    }, [live])
    return live ? <MermaidDiagram source={diagram} /> : <p>Preview closed</p>
  }

  const view = render(<Parent live />)
  await waitFor(() => expect(call).toHaveBeenCalledTimes(1))
  expect(call.mock.lastCall?.[1]?.()).toBe(true)
  view.rerender(<Parent live={false} />)
  await act(async () => importGate.release())
  expect(nativeRender).not.toHaveBeenCalled()
  expect(screen.getByText('Preview closed')).toBeDefined()
  expect(sample).toEqual([false])
})

function viewerFixture() {
  const resizeTargets = new Map<Element, () => void>()
  let observerCount = 0
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: () => void) {
        observerCount += 1
      }
      observe(target: Element) {
        resizeTargets.set(target, this.callback)
      }
      disconnect() {
        resizeTargets.clear()
      }
    }
  )
  const bytes = new TextEncoder().encode(
    ['\x60\x60\x60mermaid', diagram, '\x60\x60\x60'].join('\n')
  ).buffer
  vi.stubGlobal('clerum', {
    gfs: {
      downloadPreview: async () => downloadResult(resolvedFile('diagram', 'diagram.md'), bytes),
    },
  })
  let held: ReturnType<typeof deferred> | undefined
  let fail = false
  renderer.resetGfsMermaidForTests(async () => ({
    default: {
      ...real,
      initialize: real.initialize.bind(real),
      render: async (...args: Parameters<typeof real.render>) => {
        const gate = held
        const reject = fail
        await gate?.promise
        return real.render(args[0], reject ? 'flowchart LR\n A[Broken' : args[1], args[2])
      },
    },
  }))
  function page(appearance: Appearance, key: string) {
    const props = {
      appearance,
      byteLength: bytes.byteLength,
      fileName: 'diagram.md',
      gfsUri: 'gfs://main/diagram',
    }
    return (
      <section className="da-gfs-preview-page">
        <button type="button">Outside</button>
        <div className="da-gfs-preview-content">
          <GfsMarkdownPreviewBody key={key} {...props} />
        </div>
      </section>
    )
  }
  const view = render(page('light', 'first'))
  const change = (appearance: Appearance, broken = false) => {
    held = deferred()
    fail = broken
    view.rerender(page(appearance, 'first'))
  }
  const release = async () => {
    await act(async () => held?.release())
    held = undefined
  }
  const open = async () => {
    const opener = await screen.findByRole('button', { name: 'Open Mermaid diagram preview' })
    opener.focus()
    fireEvent.click(opener)
    const region = screen.getByRole('region', { name: 'Mermaid diagram' })
    return {
      opener,
      region,
      canvas: within(region).getByRole('region', { name: /^Diagram canvas/ }),
    }
  }
  return {
    change,
    release,
    open,
    replace: () => view.rerender(page('light', 'second')),
    resizeTargets,
    observerCount: () => observerCount,
  }
}

it('S3 retains the focused canvas and controls through pending, failed and ready content', async () => {
  const r = viewerFixture()
  const { region, canvas } = await r.open()
  const fit = within(region).getByRole('button', { name: 'Fit' })
  const actual = within(region).getByRole('button', { name: '100%' })
  const close = within(region).getByRole('button', { name: 'Close diagram preview' })
  const slider = within(region).getByRole('slider')
  const oldImage = within(canvas).getByRole('img')
  expect(r.resizeTargets.has(canvas)).toBe(true)
  fireEvent.change(slider, { target: { value: '175' } })
  slider.focus()
  r.change('dark', true)
  const pendingHasImage = !!within(canvas).queryByRole('img')
  expect(document.activeElement).toBe(slider)
  expect(within(region).getByRole('button', { name: 'Fit' })).toBe(fit)
  expect(within(region).getByRole('button', { name: '100%' })).toBe(actual)
  expect(within(region).getByRole('button', { name: 'Close diagram preview' })).toBe(close)
  await r.release()
  const failed = within(canvas).queryByText('Diagram could not be rendered.')
  canvas.focus()
  r.change('light')
  await r.release()
  const recovered = await within(canvas).findByRole('img')
  expect(document.activeElement).toBe(canvas)
  expect(r.resizeTargets.has(canvas)).toBe(true)
  expect(r.observerCount()).toBe(1)
  expect(slider.getAttribute('aria-valuetext')).toBe('175%')
  Object.defineProperties(canvas, {
    clientWidth: { value: 200, configurable: true },
    clientHeight: { value: 200 },
  })
  Object.defineProperties(recovered, {
    naturalWidth: { value: 400 },
    naturalHeight: { value: 200 },
  })
  fireEvent.load(recovered)
  expect(slider.getAttribute('aria-valuetext')).toBe('175%')
  fireEvent.click(fit)
  expect(slider.getAttribute('aria-valuetext')).toBe('50%')
  Object.defineProperty(canvas, 'clientWidth', { value: 100 })
  await act(async () => r.resizeTargets.get(canvas)?.())
  expect(slider.getAttribute('aria-valuetext')).toBe('25%')
  expect(document.activeElement).toBe(canvas)
  expect(pendingHasImage, 'withdraw the obsolete image while pending').toBe(false)
  expect(!!failed, 'show a current render failure within the mounted canvas').toBe(true)
  expect(recovered === oldImage).toBe(false)
})

it('S4 restores the original usable opener after recovery, on the same fence', async () => {
  const r = viewerFixture()
  const { opener, region, canvas } = await r.open()
  const first = within(canvas).getByRole('img')
  r.change('dark')
  const readyWhilePending = !!within(canvas).queryByRole('img')
  expect(opener.isConnected).toBe(true)
  await r.release()
  const recovered = await within(canvas).findByRole('img')
  const close = within(region).getByRole('button', { name: 'Close diagram preview' })
  close.focus()
  fireEvent.click(close)
  expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
  expect(document.activeElement).toBe(opener)
  expect(readyWhilePending, 'the focus target survives an actual pending transition').toBe(false)
  expect(recovered === first).toBe(false)
})

it('S4 leaves outside focus alone and a replacement never becomes the old focus target', async () => {
  const r = viewerFixture()
  const { opener, region } = await r.open()
  const outside = screen.getByRole('button', { name: 'Outside' })
  outside.focus()
  fireEvent.click(within(region).getByRole('button', { name: 'Close diagram preview' }))
  expect(document.activeElement).toBe(outside)
  expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
  await r.open()
  outside.focus()
  r.replace()
  const replacement = await screen.findByRole('button', { name: 'Open Mermaid diagram preview' })
  expect(opener.isConnected).toBe(false)
  expect(replacement).not.toBe(opener)
  expect(document.activeElement).toBe(outside)
})

it('R4 retires the old appearance at layout before a waiting caller can enter', async () => {
  const importGate = deferred()
  const nativeRender = vi.fn(real.render.bind(real))
  renderer.resetGfsMermaidForTests(async () => {
    await importGate.promise
    return { default: { ...real, render: nativeRender } }
  })
  const call = vi.spyOn(renderer, 'renderMermaidToDataUri')
  let firstIsCurrent: (() => boolean) | undefined
  const sample: Array<boolean | undefined> = []
  function Parent({ appearance }: { appearance: Appearance }) {
    useLayoutEffect(() => {
      if (appearance === 'dark') sample.push(firstIsCurrent?.())
    }, [appearance])
    return <MermaidDiagram appearance={appearance} source={diagram} />
  }
  const view = render(<Parent appearance="light" />)
  await waitFor(() => expect(call).toHaveBeenCalledTimes(1))
  firstIsCurrent = call.mock.lastCall?.[1]
  expect(firstIsCurrent?.()).toBe(true)
  view.rerender(<Parent appearance="dark" />)
  await act(async () => importGate.release())
  expect(await screen.findByRole('img', { name: 'Mermaid diagram' })).toBeDefined()
  expect(nativeRender).toHaveBeenCalledTimes(1)
  expect(sample).toEqual([false])
})

it.each(['Fit', '100%', 'Zoom out', 'Zoom in', 'Close diagram preview'])(
  'S3 preserves %s focus during image withdrawal and recovery',
  async name => {
    const r = viewerFixture()
    const { region, canvas } = await r.open()
    const control = within(region).getByRole('button', { name, exact: true })
    control.focus()
    r.change('dark')
    expect(within(canvas).queryByRole('img')).toBeNull()
    expect(document.activeElement).toBe(control)
    await r.release()
    expect(await within(canvas).findByRole('img')).toBeDefined()
    expect(document.activeElement).toBe(control)
  }
)

it('S3 applies Fit chosen while pending and ignores a load from the withdrawn image', async () => {
  const r = viewerFixture()
  const { region, canvas } = await r.open()
  const previous = within(canvas).getByRole('img')
  const slider = within(region).getByRole('slider')
  fireEvent.change(slider, { target: { value: '175' } })
  r.change('dark')
  expect(within(canvas).queryByRole('img')).toBeNull()
  const fit = within(region).getByRole('button', { name: 'Fit' })
  fit.focus()
  fireEvent.click(fit)
  Object.defineProperties(canvas, { clientWidth: { value: 180 }, clientHeight: { value: 200 } })
  await r.release()
  const image = await within(canvas).findByRole('img')
  Object.defineProperties(image, { naturalWidth: { value: 360 }, naturalHeight: { value: 200 } })
  fireEvent.load(image)
  expect(slider.getAttribute('aria-valuetext')).toBe('50%')
  Object.defineProperties(previous, { naturalWidth: { value: 900 }, naturalHeight: { value: 450 } })
  fireEvent.load(previous)
  expect(image.getAttribute('width')).toBe('180')
  expect(slider.getAttribute('aria-valuetext')).toBe('50%')
  expect(document.activeElement).toBe(fit)
})

it('S4 closes during withdrawal without focusing the unavailable opener or refocusing on recovery', async () => {
  const r = viewerFixture()
  const { opener, region } = await r.open()
  r.change('dark')
  expect((opener as HTMLButtonElement).disabled).toBe(true)
  expect(opener.closest('[hidden]')).not.toBeNull()
  const close = within(region).getByRole('button', { name: 'Close diagram preview' })
  close.focus()
  fireEvent.click(close)
  expect(document.activeElement).toBe(document.body)
  await r.release()
  expect(await screen.findByRole('button', { name: 'Open Mermaid diagram preview' })).toBe(opener)
  expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
  expect(document.activeElement).toBe(document.body)
})
