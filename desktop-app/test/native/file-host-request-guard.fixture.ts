/**
 * The file-host request guard (spec 140 R15) against real Electron: a real
 * BrowserWindow on the default session loads a local page with `loadFile`
 * under the production renderer CSP. The page asks for `file:` URLs on a host
 * (CSS `url()`, `<img>`, a UNC path, `localhost`) and lazily imports a local
 * module chunk. Every host request must be cancelled before it leaves the
 * process (`net::ERR_BLOCKED_BY_CLIENT`), while the page, its stylesheet, its
 * module and the lazy chunk load. The page lives under a `100%Joe` directory:
 * `loadFile` leaves that bare `%` in the URL, as it does for an install path
 * such as `C:\Users\Ann%Lee\…`, and the guard must still let the app's own
 * files load (spec 140 r4 D3, R16). Run with
 * `npm run test:native:file-host-request-guard`.
 */
import { BrowserWindow, app, session } from 'electron'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { installFileHostRequestGuard } from '../../src/fileHostRequestGuard.js'

const HOST = 'unc-probe-host.invalid'
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function productionCsp(): string {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'ui', 'index.html'), 'utf8')
  const match = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)
  assert.ok(match, 'ui/index.html has no Content-Security-Policy meta')
  return match[1]!
}

// A 1x1 transparent PNG, so the allowed local image has something to load.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
)

function writePage(dir: string): { index: string; hostUrls: string[] } {
  const localPng = path.join(dir, 'local.png')
  fs.writeFileSync(localPng, PNG)
  const localhostUrl = `file://localhost/${localPng.split(path.sep).join('/')}`
  const hostUrls = [
    `file://${HOST}/css/x.png`,
    `file://${HOST}/img/y.png`,
    `file:////${HOST}/unc/z.png`,
    localhostUrl,
    'file://localhost/outside-share/outside.png',
  ]
  fs.writeFileSync(
    path.join(dir, 'style.css'),
    `.probe { width: 10px; height: 10px; background-image: url(${hostUrls[0]}); }\n`
  )
  fs.writeFileSync(path.join(dir, 'chunk.js'), "export const chunk = 'lazy-chunk-loaded'\n")
  fs.writeFileSync(
    path.join(dir, 'main.js'),
    "import('./chunk.js').then(m => { document.title = m.chunk })\n"
  )
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    [
      '<!doctype html>',
      '<html><head><meta charset="utf-8" />',
      `<meta http-equiv="Content-Security-Policy" content="${productionCsp()}" />`,
      '<link rel="stylesheet" href="./style.css" />',
      '<script type="module" src="./main.js"></script>',
      '</head><body>',
      '<div class="probe"></div>',
      `<img src="${hostUrls[1]}" />`,
      `<img src="${hostUrls[2]}" />`,
      `<img src="${hostUrls[3]}" />`,
      `<img src="${hostUrls[4]}" />`,
      '<img src="./local.png" />',
      '</body></html>',
    ].join('\n')
  )
  return { index: path.join(dir, 'index.html'), hostUrls }
}

async function run(): Promise<void> {
  await app.whenReady()
  const cancelled: string[] = []
  const sharedRoot = process.env.GFS_RUNTIME_SHARE_DIR
  const sharedUncRoot = process.env.GFS_RUNTIME_SHARE_UNC
  assert.equal(Boolean(sharedRoot), Boolean(sharedUncRoot), 'both controlled-share paths are set')
  const tempRoot = sharedRoot
    ? fs.mkdtempSync(path.join(sharedRoot, 'evenfire-file-host-'))
    : fs.mkdtempSync(path.join(os.tmpdir(), 'evenfire-file-host-guard-'))
  // R16: a bare `%` in the directory the app files are loaded from.
  const dir = path.join(tempRoot, '100%Joe', 'ui-dist')
  fs.mkdirSync(dir, { recursive: true })
  const uncDir = sharedUncRoot
    ? path.win32.join(sharedUncRoot, path.basename(tempRoot), '100%Joe', 'ui-dist')
    : undefined
  const appRoot = sharedUncRoot ?? process.env.FILE_HOST_GUARD_APP_ROOT ?? app.getAppPath()
  installFileHostRequestGuard(session.defaultSession, appRoot, details =>
    cancelled.push(details.url)
  )
  const completed: string[] = []
  const errors: Array<{ url: string; error: string }> = []
  session.defaultSession.webRequest.onCompleted({ urls: ['file://*/*'] }, details => {
    completed.push(details.url)
  })
  session.defaultSession.webRequest.onErrorOccurred({ urls: ['file://*/*'] }, details => {
    errors.push({ url: details.url, error: details.error })
  })

  const window = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  try {
    const { index: localIndex, hostUrls } = writePage(dir)
    const index = uncDir ? path.win32.join(uncDir, 'index.html') : localIndex
    const uncUrlPath = sharedUncRoot?.replace(/\\/g, '/').replace(/^\/\//, '')
    const allowedRootUrl = uncUrlPath ? new URL(`file://${uncUrlPath}/`) : null
    let loadError: unknown
    await window.loadFile(index).catch(error => {
      loadError = error
    })
    assert.equal(loadError, undefined, 'the page under the 100%Joe directory loads')
    // Index 2 is the `file:////host/…` form; see the invariant below.
    const definiteHostUrls = [hostUrls[0]!, hostUrls[1]!, hostUrls[3]!, hostUrls[4]!]
    const started = Date.now()
    while (
      (window.webContents.getTitle() !== 'lazy-chunk-loaded' ||
        !definiteHostUrls.every(url => errors.some(e => e.url === url)) ||
        ![...completed, ...errors.map(e => e.url)].some(url => url.includes('/unc/z.png'))) &&
      Date.now() - started < 15_000
    ) {
      await sleep(50)
    }
    const report = {
      title: window.webContents.getTitle(),
      cancelled,
      errors,
      completed: completed.map(url => path.basename(new URL(url).pathname)),
    }
    console.log(`FILE_HOST_GUARD_REPORT ${JSON.stringify(report)}`)

    // The CSS, <img> and localhost requests name a host on every platform:
    // each reached the guard and was cancelled in-process.
    const blocked = errors.filter(e => e.error === 'net::ERR_BLOCKED_BY_CLIENT').map(e => e.url)
    for (const url of definiteHostUrls) {
      assert.ok(blocked.includes(url), `${url} was not blocked by the guard`)
    }
    // Invariant over everything the page asked for: a request that names a
    // host (or localhost) never completes and is only ever blocked. Chromium
    // canonicalizes the `file:////host/…` form per platform (a host on Windows,
    // a local path elsewhere); whichever it becomes, this holds.
    const namesUntrustedHost = (url: string) => {
      const parsed = new URL(url)
      const writtenLocalhost = /^file:\/\/localhost\//i.test(url)
      if (!writtenLocalhost && parsed.host === '') return false
      if (!allowedRootUrl || parsed.host.toLowerCase() !== allowedRootUrl.host.toLowerCase())
        return true
      return !parsed.pathname.startsWith(allowedRootUrl.pathname)
    }
    assert.deepEqual(
      completed.filter(namesUntrustedHost),
      [],
      'no untrusted host request completed'
    )
    for (const { url, error } of errors.filter(e => namesUntrustedHost(e.url))) {
      assert.equal(error, 'net::ERR_BLOCKED_BY_CLIENT', `${url} failed for another reason`)
    }
    assert.deepEqual([...cancelled].sort(), [...blocked].sort())
    const unc = [...completed, ...errors.map(e => e.url)].find(url => url.includes('/unc/z.png'))
    assert.ok(unc, 'the page never requested the UNC-form image')
    console.log(`FILE_HOST_GUARD_UNC_FORM ${unc} host=${JSON.stringify(new URL(unc).host)}`)
    // The app's own files load from the host-less local origin or from the
    // explicitly allowed controlled UNC share.
    const ownFileLoaded = (name: string) =>
      completed.some(url => {
        const parsed = new URL(url)
        const ownHost = allowedRootUrl
          ? parsed.host.toLowerCase() === allowedRootUrl.host.toLowerCase() &&
            parsed.pathname.startsWith(allowedRootUrl.pathname)
          : parsed.host === '' && url.startsWith('file:///')
        return ownHost && parsed.pathname.endsWith(`/${name}`)
      })
    for (const name of ['index.html', 'style.css', 'main.js', 'chunk.js', 'local.png']) {
      assert.ok(ownFileLoaded(name), `${name} did not load from the allowed app root`)
    }
    assert.equal(window.webContents.getTitle(), 'lazy-chunk-loaded', 'the lazy chunk ran')
    // The URLs really carried the bare `%` the guard must tolerate.
    assert.ok(
      completed.some(url => {
        const pathname = new URL(url).pathname
        let decoded = pathname
        try {
          decoded = decodeURIComponent(pathname)
        } catch {
          // A malformed escape is part of the existing bare-percent contract.
        }
        return decoded.includes('/100%Joe/ui-dist/chunk.js')
      }),
      'the lazy chunk loaded from the 100%Joe directory with a bare %'
    )
    if (allowedRootUrl) {
      console.log(`FILE_HOST_GUARD_CONTROLLED_UNC ${allowedRootUrl.host}${allowedRootUrl.pathname}`)
    }
    console.log('FILE_HOST_GUARD_OK')
    if (process.env.GFS_MERMAID_FIXTURE_HTML) await runPackagedPreviewResponsiveness()
  } finally {
    window.destroy()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

function packagedPreviewCorpus(): { sources: string[]; diagramCount: number } {
  const diagramCount = 43
  const sourceLength = 48_000
  const sources = Array.from({ length: diagramCount }, (_, index) => {
    const prefix = `flowchart LR\n  A${index} --> B${index}\n%%`
    return `${prefix}${'x'.repeat(sourceLength - prefix.length)}`
  })
  return { sources, diagramCount }
}

async function runPackagedPreviewResponsiveness(): Promise<void> {
  const configuredHtml = process.env.GFS_MERMAID_FIXTURE_HTML!
  const fixtureHtml = path.isAbsolute(configuredHtml)
    ? configuredHtml
    : path.resolve(__dirname, '../..', configuredHtml)
  assert.ok(fs.existsSync(fixtureHtml), `the renderer fixture exists at ${fixtureHtml}`)
  const { sources, diagramCount } = packagedPreviewCorpus()
  const corpusBytes = sources.reduce((sum, source) => sum + Buffer.byteLength(source, 'utf8'), 0)
  assert.ok(corpusBytes >= 2_000_000 && corpusBytes < 2 * 1024 * 1024)
  const window = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  })

  try {
    const runtimeUrl = new URL(pathToFileURL(fixtureHtml).href)
    runtimeUrl.searchParams.set('render-only', '1')
    await window.loadURL(runtimeUrl.href)
    const measurement = await window.webContents.executeJavaScript(
      `window.__runGfsMermaidCorpus(${JSON.stringify(sources)})`
    )
    assert.equal(measurement.imageCount, diagramCount)
    console.log(
      `PACKAGED_MERMAID_RESPONSIVENESS ${JSON.stringify({
        corpusBytes,
        diagramCount,
        ...measurement,
      })}`
    )
  } finally {
    window.destroy()
  }
}

const watchdog = setTimeout(() => {
  console.error('FILE_HOST_GUARD_FAILED: watchdog timeout')
  app.exit(3)
}, 40_000)

run().then(
  () => {
    clearTimeout(watchdog)
    app.exit(0)
  },
  error => {
    clearTimeout(watchdog)
    console.error('FILE_HOST_GUARD_FAILED', error)
    app.exit(1)
  }
)
