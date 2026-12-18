// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import fc, { type AsyncCommand, type Scheduler } from 'fast-check'
import { resetGfsMermaidForTests } from '@lib/gfsMermaid'
import { MermaidDiagram } from './MermaidDiagram'
import { fakeMermaid, fakeMermaidModule, readDiagramImage } from './__fixtures__/fakeMermaid'

vi.mock('mermaid', async () => (await import('./__fixtures__/fakeMermaid')).fakeMermaidModule)

/*
 * Spec 140 A6 T-SCHED. Generated sequences of the A2 events (source changes
 * including "same text again", unmount, remount, a second diagram) run against
 * the real MermaidDiagram + gfsMermaid adapter, while `fc.scheduler()` decides
 * when the `import('mermaid')` load and every `mermaid.render` settle. At
 * quiescence the DOM is compared with a deliberately trivial model:
 *
 *   expected(fence) = hasSettings(s) ? UNSUPPORTED(s)
 *                   : importFails ? FALLBACK(s) : valid(s) ? IMAGE(s) : FALLBACK(s)
 *
 * where s is the latest source given to that fence, and hasSettings(s) means
 * the fence carries a `%%{…}%%` directive (spec 140 R12). The model knows nothing of
 * effects, tokens or the loader.
 */

const A = 'flowchart LR\n  A --> B\n'
const B = 'sequenceDiagram\n  Alice->>Bob: hi\n'
const INVALID = 'flowchart LR\n  A -->\n'
const DIRECTIVE = '%%{init: {"htmlLabels": true}}%%\nflowchart LR\n  A --> B\n'
const NOTE = 'Diagram could not be rendered.'
const UNSUPPORTED_NOTE = 'Diagram uses settings the preview does not support.'
const SOURCES = { A, B, INVALID, DIRECTIVE, 'A again': 'A again' } as const
type SourceName = keyof typeof SOURCES

// "A again" is A's text as a new string, as a reload of the same file gives.
const textOf = (name: SourceName) => (name === 'A again' ? [...A].join('') : SOURCES[name])
const isValid = (source: string) => source !== INVALID

type Slot = { id: 'first' | 'second'; source: string }

type Model = {
  importFails: boolean
  mounted: boolean
  slots: Slot[]
  /** Effect runs the product contract implies: mounts and real text changes. */
  diagramStarts: number
}

type Real = {
  s: Scheduler
  generation: number
  mounted: boolean
  slots: Slot[]
  rerender: () => void
}

function Harness({ generation, mounted, slots }: Omit<Real, 's' | 'rerender'>) {
  if (!mounted) return null
  return (
    <>
      {slots.map(slot => (
        <section data-slot={slot.id} key={`${generation}-${slot.id}`}>
          <MermaidDiagram source={slot.source} />
        </section>
      ))}
    </>
  )
}

class SetSource implements AsyncCommand<Model, Real> {
  constructor(
    readonly slot: Slot['id'],
    readonly name: SourceName
  ) {}
  check = (m: Readonly<Model>) => m.slots.some(slot => slot.id === this.slot)
  async run(m: Model, r: Real) {
    const source = textOf(this.name)
    const modelSlot = m.slots.find(slot => slot.id === this.slot)!
    if (m.mounted && modelSlot.source !== source) m.diagramStarts += 1
    modelSlot.source = source
    r.slots = r.slots.map(slot => (slot.id === this.slot ? { ...slot, source } : slot))
    r.rerender()
  }
  toString = () => `SetSource(${this.slot}, ${this.name})`
}

class Unmount implements AsyncCommand<Model, Real> {
  check = (m: Readonly<Model>) => m.mounted
  async run(m: Model, r: Real) {
    m.mounted = false
    r.mounted = false
    r.rerender()
  }
  toString = () => 'Unmount'
}

class Remount implements AsyncCommand<Model, Real> {
  check = () => true
  async run(m: Model, r: Real) {
    m.mounted = true
    m.diagramStarts += m.slots.length
    r.mounted = true
    r.generation += 1
    r.rerender()
  }
  toString = () => 'Remount'
}

class AddSecondDiagram implements AsyncCommand<Model, Real> {
  check = (m: Readonly<Model>) => m.slots.length === 1
  async run(m: Model, r: Real) {
    m.slots.push({ id: 'second', source: A })
    if (m.mounted) m.diagramStarts += 1
    r.slots = [...r.slots, { id: 'second', source: A }]
    r.rerender()
  }
  toString = () => 'AddSecondDiagram'
}

/** Lets one pending load or render settle, so events land inside every gap. */
class Settle implements AsyncCommand<Model, Real> {
  check = () => true
  async run(_m: Model, r: Real) {
    if (r.s.count() > 0) await act(async () => void (await r.s.waitOne()))
  }
  toString = () => 'Settle'
}

const sourceName = fc.constantFrom<SourceName>('A', 'B', 'INVALID', 'DIRECTIVE', 'A again')
const COMMANDS = [
  fc
    .tuple(fc.constantFrom<Slot['id']>('first', 'second'), sourceName)
    .map(([slot, name]) => new SetSource(slot, name)),
  fc.constant(new Unmount()),
  fc.constant(new Remount()),
  fc.constant(new AddSecondDiagram()),
  fc.constant(new Settle()),
  fc.constant(new Settle()),
]

async function quiesce(s: Scheduler) {
  for (let round = 0; round < 1_000; round += 1) {
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve()
    })
    if (s.count() === 0) return
    await act(async () => void (await s.waitOne()))
  }
  throw new Error('liveness: scheduled work never drained')
}

function checkAtQuiescence(m: Model, container: HTMLElement, importer: ReturnType<typeof vi.fn>) {
  // S2: the only diagram output is an <img> with an SVG data URI.
  expect(container.querySelector('svg, script, iframe, foreignObject')).toBeNull()
  for (const img of container.querySelectorAll('img')) {
    expect(img.getAttribute('src')).toMatch(/^data:image\/svg\+xml/)
  }

  if (!m.mounted) {
    expect(container.innerHTML).toBe('')
  } else {
    expect(Array.from(container.querySelectorAll('section')).map(el => el.dataset.slot)).toEqual(
      m.slots.map(slot => slot.id)
    )
    for (const slot of m.slots) {
      const el = container.querySelector(`section[data-slot="${slot.id}"]`)!
      const images = Array.from(el.querySelectorAll('img[alt="Mermaid diagram"]'))
      const code = el.querySelector('pre > code.language-mermaid')
      const note = el.querySelector('p.da-gfs-markdown-mermaid__note')
      if (slot.source === DIRECTIVE) {
        // R12: never rendered, whatever the loader does.
        expect(images).toEqual([])
        expect(code?.textContent).toBe(slot.source)
        expect(note?.textContent).toBe(UNSUPPORTED_NOTE)
      } else if (!m.importFails && isValid(slot.source)) {
        // L1 + S1: exactly one image, produced from the current source.
        expect(images.map(img => readDiagramImage(img).source)).toEqual([slot.source])
        expect(code).toBeNull()
        expect(note).toBeNull()
      } else {
        expect(images).toEqual([])
        expect(code?.textContent).toBe(slot.source)
        expect(note?.textContent).toBe(NOTE)
      }
    }
  }

  // C1: one successful import and one initialize per admitted native render; at most one render
  // per diagram start; a failed load is retried only by a new start.
  if (m.importFails) {
    expect(fakeMermaid.initialize).not.toHaveBeenCalled()
    expect(fakeMermaid.render).not.toHaveBeenCalled()
    expect(importer.mock.calls.length).toBeLessThanOrEqual(m.diagramStarts)
  } else {
    expect(importer.mock.calls.length).toBeLessThanOrEqual(1)
    expect(fakeMermaid.initialize.mock.calls.length).toBe(fakeMermaid.render.mock.calls.length)
    expect(fakeMermaid.render.mock.calls.length).toBeLessThanOrEqual(m.diagramStarts)
  }
  // R12: a directive fence never reaches Mermaid.
  expect(fakeMermaid.render.mock.calls.map(call => call[1])).not.toContain(DIRECTIVE)
}

const RUNS = Number(process.env.GFS_MERMAID_ORACLE_RUNS ?? 300)
const SEED_SETTING = process.env.GFS_MERMAID_ORACLE_SEED ?? '20261210'
const SEED = SEED_SETTING === 'random' ? undefined : Number(SEED_SETTING)

let consoleError: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  consoleError = vi.spyOn(console, 'error')
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  cleanup()
  fakeMermaid.reset()
  resetGfsMermaidForTests()
  vi.restoreAllMocks()
})

async function runModel(
  s: Scheduler,
  importFails: boolean,
  commands: Iterable<AsyncCommand<Model, Real>>
) {
  fakeMermaid.reset()
  fakeMermaid.invalid.add(INVALID)
  fakeMermaid.gate = label => s.schedule(Promise.resolve(), label)
  const importer = vi.fn(() =>
    s.schedule(Promise.resolve(), 'import mermaid').then(() => {
      if (importFails) throw new TypeError('Failed to fetch dynamically imported module')
      return fakeMermaidModule
    })
  )
  resetGfsMermaidForTests(importer)
  consoleError.mockClear()

  const model: Model = {
    importFails,
    mounted: true,
    slots: [{ id: 'first', source: A }],
    diagramStarts: 1,
  }
  const real: Real = {
    s,
    generation: 0,
    mounted: true,
    slots: [{ id: 'first', source: A }],
    rerender: () => undefined,
  }
  const view = render(<Harness generation={0} mounted slots={real.slots} />)
  real.rerender = () =>
    view.rerender(
      <Harness generation={real.generation} mounted={real.mounted} slots={real.slots} />
    )
  try {
    await fc.asyncModelRun(() => ({ model, real }), commands)
    await quiesce(s)
    checkAtQuiescence(model, view.container, importer)
    // S4 and act hygiene: React reported no update outside act / after unmount.
    expect(consoleError).not.toHaveBeenCalled()
  } finally {
    view.unmount()
    await quiesce(s)
  }
}

const example = (...commands: AsyncCommand<Model, Real>[]) =>
  [fc.sample(fc.scheduler(), { seed: 140, numRuns: 1 })[0]!, false, commands] as [
    Scheduler,
    boolean,
    Iterable<AsyncCommand<Model, Real>>,
  ]

describe('MermaidDiagram model oracle (spec 140 T-SCHED)', () => {
  it('matches the reference model at quiescence for generated events and resolution orders', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.boolean(),
        fc.commands(COMMANDS, { maxCommands: 16 }),
        async (s, importFails, commands) => runModel(s, importFails, commands)
      ),
      {
        numRuns: RUNS,
        seed: SEED,
        endOnFailure: Boolean(process.env.CI),
        examples: [
          // R10: A -> B -> A while renders are in flight.
          example(
            new Settle(),
            new SetSource('first', 'B'),
            new Settle(),
            new SetSource('first', 'A'),
            new Settle()
          ),
          // R1/R2: change, then unmount, while the module still loads.
          example(new SetSource('first', 'B'), new Unmount(), new Settle(), new Remount()),
          // R3/R7: a second, invalid diagram alongside a valid one.
          example(new AddSecondDiagram(), new SetSource('second', 'INVALID'), new Settle()),
        ],
      }
    )
  })
})
