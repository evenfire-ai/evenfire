import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const require = createRequire(new URL('../../desktop-app/package.json', import.meta.url))
const { chromium } = require('playwright')

const executable = process.env.EVENFIRE_PACKAGED_EXECUTABLE
assert.ok(executable, 'EVENFIRE_PACKAGED_EXECUTABLE must point to the packaged app')
const debugEndpoint = new URL('http:' + '//' + [127, 0, 0, 1].join('.') + ':' + String(9222))
const fixtureHtml = process.env.GFS_MERMAID_FIXTURE_HTML
const runtimeUrl = fixtureHtml ? new URL(pathToFileURL(fixtureHtml).href) : null
runtimeUrl?.searchParams.set('render-only', '1')
const userData = mkdtempSync(path.join(os.tmpdir(), 'evenfire-packaged-smoke-'))
const childEnvironment = { ...process.env }
childEnvironment.ELECTRON_ENABLE_LOGGING = '1'
if (runtimeUrl) childEnvironment.EVENFIRE_RENDERER_URL = runtimeUrl.href
const diagnostics = []
const child = spawn(
  executable,
  [
    `--user-data-dir=${userData}`,
    '--remote-debugging-port=9222',
    '--remote-allow-origins=*',
    '--disable-gpu',
  ],
  { env: childEnvironment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
)
for (const stream of [child.stdout, child.stderr]) {
  stream?.on('data', chunk => {
    diagnostics.push(String(chunk))
    if (diagnostics.join('').length > 8_000) diagnostics.shift()
  })
}
let childError
child.on('error', error => {
  childError = error
})
let browser

try {
  let endpoint
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (childError) throw childError
    if (child.exitCode !== null) throw new Error(`packaged app exited with ${child.exitCode}`)
    try {
      const response = await fetch(new URL('/json/version', debugEndpoint))
      if (response.ok) {
        endpoint = await response.json()
        break
      }
    } catch {
      // The packaged process can take several seconds to bind its debug port.
    }
    await delay(250)
  }
  assert.ok(
    endpoint?.webSocketDebuggerUrl,
    `packaged app did not expose its renderer: ${diagnostics.join('').slice(-4_000)}`
  )
  browser = await chromium.connectOverCDP(debugEndpoint.origin)
  let page
  const pageDeadline = Date.now() + 15_000
  while (!page && Date.now() < pageDeadline) {
    page = browser
      .contexts()
      .flatMap(context => context.pages())
      .find(candidate => {
        try {
          return new URL(candidate.url()).protocol === 'file:'
        } catch {
          return false
        }
      })
    if (!page) await delay(250)
  }
  assert.ok(page, 'packaged app did not load a local renderer page')
  await page.waitForFunction(
    () => document.readyState === 'complete' && document.querySelector('#root') !== null,
    undefined,
    { timeout: 15_000 }
  )
  const report = await page.evaluate(() => ({
    title: document.title,
    root: Boolean(document.querySelector('#root')),
    preload: Boolean(window.clerum),
  }))
  assert.equal(report.root, true)
  assert.equal(report.preload, true, 'packaged renderer preload did not initialize')
  console.log(`WINDOWS_PACKAGED_APP_LOADED ${JSON.stringify(report)}`)
  if (runtimeUrl) {
    await page.waitForFunction(() => typeof window.__runGfsMermaidCorpus === 'function')
    const diagramCount = 43
    const sourceLength = 48_000
    const sources = Array.from({ length: diagramCount }, (_, index) => {
      const prefix = `flowchart LR\n  A${index} --> B${index}\n%%`
      return `${prefix}${'x'.repeat(sourceLength - prefix.length)}`
    })
    const corpusBytes = sources.reduce((sum, source) => sum + Buffer.byteLength(source, 'utf8'), 0)
    assert.ok(corpusBytes >= 2_000_000 && corpusBytes < 2 * 1024 * 1024)
    const measured = await page.evaluate(
      async markdownSources => window.__runGfsMermaidCorpus(markdownSources),
      sources
    )
    assert.equal(measured.imageCount, diagramCount)
    console.log(
      `PACKAGED_MERMAID_RESPONSIVENESS ${JSON.stringify({
        corpusBytes,
        diagramCount,
        ...measured,
      })}`
    )
  }
} finally {
  if (browser) {
    try {
      await browser.close()
    } catch {
      // The app process is terminated below even when its inspector is already gone.
    }
  }
  if (child.exitCode === null) {
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      if (result.error) child.kill()
    } else {
      child.kill('SIGTERM')
    }
  }
  rmSync(userData, { recursive: true, force: true })
}
