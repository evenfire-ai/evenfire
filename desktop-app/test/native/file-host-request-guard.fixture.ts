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
  const localhostUrl = `file://localhost${localPng.split(path.sep).join('/')}`
  const hostUrls = [
    `file://${HOST}/css/x.png`,
    `file://${HOST}/img/y.png`,
    `file:////${HOST}/unc/z.png`,
    localhostUrl,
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
      '<img src="./local.png" />',
      '</body></html>',
    ].join('\n')
  )
  return { index: path.join(dir, 'index.html'), hostUrls }
}

async function run(): Promise<void> {
  await app.whenReady()
  const cancelled: string[] = []
  installFileHostRequestGuard(session.defaultSession, app.getAppPath(), details =>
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

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'evenfire-file-host-guard-'))
  // R16: a bare `%` in the directory the app files are loaded from.
  const dir = path.join(tempRoot, '100%Joe', 'ui-dist')
  fs.mkdirSync(dir, { recursive: true })
  const window = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  try {
    const { index, hostUrls } = writePage(dir)
    let loadError: unknown
    await window.loadFile(index).catch(error => {
      loadError = error
    })
    assert.equal(loadError, undefined, 'the page under the 100%Joe directory loads')
    // Index 2 is the `file:////host/…` form; see the invariant below.
    const definiteHostUrls = [hostUrls[0]!, hostUrls[1]!, hostUrls[3]!]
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
    const namesHost = (url: string) =>
      /^file:\/\/localhost\//i.test(url) || new URL(url).host !== ''
    assert.deepEqual(completed.filter(namesHost), [], 'no host request completed')
    for (const { url, error } of errors.filter(e => namesHost(e.url))) {
      assert.equal(error, 'net::ERR_BLOCKED_BY_CLIENT', `${url} failed for another reason`)
    }
    assert.deepEqual([...cancelled].sort(), [...blocked].sort())
    const unc = [...completed, ...errors.map(e => e.url)].find(url => url.includes('/unc/z.png'))
    assert.ok(unc, 'the page never requested the UNC-form image')
    console.log(`FILE_HOST_GUARD_UNC_FORM ${unc} host=${JSON.stringify(new URL(unc).host)}`)
    // The app's own files still load from the host-less file:// origin.
    for (const name of ['index.html', 'style.css', 'main.js', 'chunk.js', 'local.png']) {
      assert.ok(
        completed.some(url => url.startsWith('file:///') && url.endsWith(`/${name}`)),
        `${name} did not load`
      )
    }
    assert.equal(window.webContents.getTitle(), 'lazy-chunk-loaded', 'the lazy chunk ran')
    // The URLs really carried the bare `%` the guard must tolerate.
    assert.ok(
      completed.some(url => url.includes('/100%Joe/ui-dist/chunk.js')),
      'the lazy chunk loaded from the 100%Joe directory with a bare %'
    )
    console.log('FILE_HOST_GUARD_OK')
  } finally {
    window.destroy()
    fs.rmSync(tempRoot, { recursive: true, force: true })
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
