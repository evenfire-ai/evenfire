// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import fc, { type AsyncCommand, type Scheduler } from 'fast-check'
import {
  downloadResult,
  resolveDeniedMessage,
  resolvedFile,
} from '@/gfs/__fixtures__/gfsProducerFixtures'
import { GfsMarkdownPreviewBody } from './Body'

const uri = 'gfs://main/spec-140-fixture'
const sources = ['Accepted A', 'Accepted B'] as const
const outcomes = ['Accepted A', 'Accepted B', 'ordinary failure', 'session revoked'] as const
type Outcome = (typeof outcomes)[number]
type Request = { id: number; outcome: Outcome }
type Model = { liveRequest?: number; visible?: string }

async function producerResponse(source: string) {
  const bytes = new TextEncoder().encode('# ' + source).buffer as ArrayBuffer
  return downloadResult(
    resolvedFile('spec-140', 'report.md', { gfsUri: uri, bytes: bytes.byteLength }),
    bytes
  )
}

class Harness {
  version = 0
  requests: Request[] = []
  settled: Request[] = []
  outcome: Outcome = 'Accepted A'
  readonly view: ReturnType<typeof render>

  constructor(
    readonly scheduler: Scheduler,
    responses: Map<string, Awaited<ReturnType<typeof producerResponse>>>,
    revoked: string
  ) {
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        gfs: {
          downloadPreview: () => {
            const request = { id: this.requests.length, outcome: this.outcome }
            this.requests.push(request)
            return scheduler.schedule(Promise.resolve(request), String(request.id)).then(result => {
              this.settled.push(result)
              if (result.outcome === 'ordinary failure') throw new Error('Fixture download failed')
              if (result.outcome === 'session revoked') throw new Error(revoked)
              return responses.get(result.outcome)!
            })
          },
        },
      },
    })
    this.view = render(this.element())
  }

  element() {
    return (
      <GfsMarkdownPreviewBody
        fileName="report.md"
        gfsUri={uri}
        byteLength={64}
        contentVersion={this.version}
      />
    )
  }

  check(model: Model) {
    const visible = sources.filter(source =>
      screen.queryByRole('heading', { name: source, level: 1 })
    )
    expect(visible).toEqual(model.visible ? [model.visible] : [])
  }

  async settleNext(model: Model) {
    await act(async () => {
      await this.scheduler.waitOne()
    })
    for (const event of this.settled.splice(0)) {
      if (event.id !== model.liveRequest) continue
      if (event.outcome === 'session revoked') model.visible = undefined
      else if (event.outcome !== 'ordinary failure') model.visible = event.outcome
    }
    this.check(model)
  }
}

class Reload implements AsyncCommand<Model, Harness> {
  constructor(readonly outcome: Outcome) {}
  check() {
    return true
  }
  async run(model: Model, harness: Harness) {
    harness.outcome = this.outcome
    harness.version += 1
    harness.view.rerender(harness.element())
    expect(harness.requests).toHaveLength(harness.version + 1)
    model.liveRequest = harness.requests.at(-1)?.id
    harness.check(model)
  }
  toString() {
    return 'Reload(' + this.outcome + ')'
  }
}

class Settle implements AsyncCommand<Model, Harness> {
  check() {
    return true
  }
  async run(model: Model, harness: Harness) {
    if (harness.scheduler.count()) await harness.settleNext(model)
  }
  toString() {
    return 'Settle'
  }
}

it('shows only live accepted Markdown across scheduled in-place downloads', async () => {
  const responses = new Map(
    await Promise.all(
      sources.map(async source => [source, await producerResponse(source)] as const)
    )
  )
  const revoked = await resolveDeniedMessage(
    uri,
    { code: 'unauthorized', message: 'not authenticated' },
    401
  )
  const commands = fc.commands(
    [fc.constantFrom(...outcomes).map(outcome => new Reload(outcome)), fc.constant(new Settle())],
    { maxCommands: 12 }
  )
  await fc.assert(
    fc.asyncProperty(fc.scheduler(), commands, async (scheduler, sequence) => {
      const harness = new Harness(scheduler, responses, revoked)
      const model: Model = { liveRequest: 0 }
      try {
        await fc.asyncModelRun(() => ({ model, real: harness }), sequence)
        while (scheduler.count()) await harness.settleNext(model)
        harness.check(model)
      } finally {
        harness.view.unmount()
        cleanup()
      }
    }),
    { seed: 20261215, numRuns: 100 }
  )
})
