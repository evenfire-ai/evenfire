// T1 runs one file at a time. Leave verdicts and test details to Vitest's
// JSON reporter. Only these events can cross the launcher's live log filter.
export default class T1ProgressReporter {
  #index = 0
  #started
  #timer

  #emit(state, module) {
    const seconds = Math.floor((performance.now() - this.#started) / 1000)
    process.stdout.write(
      `\nT1-PROGRESS ${state} ${this.#index} ${seconds} ${module.relativeModuleId}\n`
    )
  }

  // Queued precedes imports, so slow collection also gets a heartbeat.
  onTestModuleQueued(module) {
    // A worker can exit without reporting the end of the previous file.
    clearInterval(this.#timer)
    this.#index++
    this.#started = performance.now()
    this.#emit('start', module)
    this.#timer = setInterval(() => this.#emit('running', module), 30_000).unref()
  }

  onTestModuleEnd(module) {
    clearInterval(this.#timer)
    this.#emit(module.state(), module)
  }

  onTestRunEnd() {
    clearInterval(this.#timer)
  }
}
