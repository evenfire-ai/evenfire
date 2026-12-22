import { relative } from 'node:path'

// T1 runs one file at a time. Leave verdicts and test details to Vitest's
// JSON reporter. Only these events can cross the launcher's live log filter.
export default class T1ProgressReporter {
  #index = 0
  #started
  #timer
  #vitest
  #estimate

  onInit(vitest) {
    this.#vitest = vitest
  }

  onTestRunStart(specs) {
    // Vitest can run the slowest files first. Only use the sequencer's cache
    // when it has a successful duration for every selected file.
    const times = new Map()
    this.#estimate = undefined
    let total = 0
    for (const { moduleId, project } of specs) {
      const file = relative(this.#vitest.config.root, moduleId)
      const result = this.#vitest.cache.getFileTestResults(`${project.name}:${file}`)
      if (result?.failed || !Number.isFinite(result?.duration) || result.duration <= 0) return
      times.set(file, result.duration)
      total += result.duration
    }
    this.#estimate = { times, total, start: performance.now(), testMs: 0, overhead: 0 }
  }

  #remaining(state, module, now) {
    const estimate = this.#estimate
    const current = estimate?.times.get(module.relativeModuleId)
    if (current === undefined) return ''

    const active = state === 'start' || state === 'running'
    if (!active) {
      estimate.times.delete(module.relativeModuleId)
      estimate.total -= current
      // Vitest caches test and hook time only. Measure import and worker
      // overhead here, where the clock also includes gaps between files.
      estimate.testMs += module.diagnostic().duration
      estimate.overhead = Math.max(0, now - estimate.start - estimate.testMs) / this.#index
    }
    const total = estimate.total + estimate.overhead * estimate.times.size
    const spent = active ? Math.min(current + estimate.overhead, now - this.#started) : 0
    return ` cached=${Math.max(0, Math.ceil((total - spent) / 1000))}`
  }

  #emit(state, module) {
    const now = performance.now()
    const seconds = Math.floor((now - this.#started) / 1000)
    const file = module.relativeModuleId
    const estimate = this.#remaining(state, module, now)
    process.stdout.write(`\nT1-PROGRESS ${state} ${this.#index} ${seconds} ${file}${estimate}\n`)
  }

  // Queued precedes imports, so slow collection also gets a heartbeat.
  onTestModuleQueued(module) {
    // A worker can exit without reporting the end of the previous file.
    if (this.#timer) this.#estimate = undefined
    clearInterval(this.#timer)
    this.#index++
    this.#started = performance.now()
    this.#emit('start', module)
    this.#timer = setInterval(() => this.#emit('running', module), 30_000).unref()
  }

  onTestModuleEnd(module) {
    clearInterval(this.#timer)
    this.#timer = undefined
    this.#emit(module.state(), module)
  }

  onTestRunEnd() {
    clearInterval(this.#timer)
    this.#timer = undefined
    this.#estimate = undefined
    this.#index = 0
  }
}
