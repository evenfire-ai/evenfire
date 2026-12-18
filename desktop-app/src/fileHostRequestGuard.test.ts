import { describe, expect, it, vi } from 'vitest'
import {
  FILE_HOST_REQUEST_FILTER,
  type FileHostAppRoot,
  installFileHostRequestGuard,
  resolveFileHostAppRoot,
  shouldCancelFileHostRequest,
} from './fileHostRequestGuard'

// A local install (the common case): no host, so D6 grants nothing.
const LOCAL_ROOT: FileHostAppRoot = resolveFileHostAppRoot(
  '/Applications/Evenfire.app/Contents/Resources/app.asar',
  'darwin'
)
const cancels = (url: string, root: FileHostAppRoot = LOCAL_ROOT) =>
  shouldCancelFileHostRequest(url, root)

describe('shouldCancelFileHostRequest (spec 140 R15, r4 D1-D7)', () => {
  it.each([
    ['a host', 'file://unc-probe-host.invalid/share/x.png'],
    ['an uppercase scheme and host', 'FILE://UNC-PROBE-HOST.INVALID/X.PNG'],
    ['a percent-encoded host', 'file://%75nc-probe-host.invalid/x.png'],
    ['localhost (UNC/SMB on Windows too)', 'file://localhost/etc/hosts'],
    ['an IP literal host', 'file://[::1]/x.png'],
    ['a UNC path after an empty host', 'file:////unc-probe-host.invalid/share/x.png'],
    ['a UNC path written with backslashes', 'file:\\\\\\\\unc-probe-host.invalid\\share\\x.png'],
    ['a percent-encoded UNC path', 'file:///%2F%2Func-probe-host.invalid/share/x.png'],
    ['a host with credentials and a port', 'file://user:pw@unc-probe-host.invalid:445/x'],
  ])('cancels a file: URL with %s', (_case, url) => {
    expect(cancels(url)).toBe(true)
  })

  it.each([
    [
      'the macOS/Linux app bundle',
      'file:///Applications/Evenfire.app/Contents/Resources/app.asar/ui-dist/index.html',
    ],
    [
      'a lazily imported chunk',
      'file:///opt/evenfire/resources/app.asar/ui-dist/assets/mermaid.core-B0R2J2Pl.js',
    ],
    [
      'a Windows drive path',
      'file:///C:/Program%20Files/Evenfire/resources/app.asar/ui-dist/index.html',
    ],
    ['a Windows drive written in the host position', 'file://C:/Evenfire/ui-dist/index.html'],
    ['a query and fragment', 'file:///tmp/ui-dist/index.html?x=1#y'],
    ['a single-slash absolute path', 'file:/tmp/ui-dist/index.html'],
  ])('allows %s', (_case, url) => {
    expect(cancels(url)).toBe(false)
  })

  it.each([
    ['an unparseable URL', 'file://exa mple/x'],
    ['an invalid IPv6 host', 'file://[::1/x'],
  ])('D2: cancels %s, because it cannot be proven to stay local', (_case, url) => {
    expect(cancels(url)).toBe(true)
  })

  it.each([
    // R16: loadFile leaves a bare `%` from the install path in the URL.
    ['an install path with a bare %', 'file:///Users/100%Joe/ui-dist/index.html'],
    [
      'a Windows user folder with a bare %',
      'file:///C:/Users/Ann%Lee/AppData/Local/Evenfire/app.asar/ui-dist/index.html',
    ],
    ['a truncated multi-byte escape', 'file:///%E0%A4%A/x'],
    ['a double-encoded separator', 'file:///%252F%252Fhost/x'],
  ])('D3: allows %s, since a malformed escape cannot encode a separator', (_case, url) => {
    expect(cancels(url)).toBe(false)
  })

  it.each([
    ['%5C%5C', 'file:///%5C%5Cunc-probe-host.invalid/share/x.png'],
    ['lowercase %5c/', 'file:///%5c/unc-probe-host.invalid/share/x.png'],
    ['mixed %2F and backslash', 'file:///%2F\\unc-probe-host.invalid/share/x.png'],
    ['a \\\\?\\UNC\\ path', 'file:///\\\\?\\UNC\\unc-probe-host.invalid\\share\\x.png'],
    ['UNC with a bare % later on', 'file:////unc-probe-host.invalid/100%Joe/x.png'],
  ])('D4: cancels a UNC-shaped path (%s)', (_case, url) => {
    expect(cancels(url)).toBe(true)
  })

  it('leaves non-file URLs alone', () => {
    expect(cancels('https://example.com/x.png')).toBe(false)
    expect(cancels('data:image/png;base64,AAAA')).toBe(false)
  })
})

describe('the app root exemption (r4 D6, R17)', () => {
  const SHARE_ROOT = resolveFileHostAppRoot('\\\\server\\share\\app', 'win32')

  it('resolves a share install, a long UNC path, a drive install and a POSIX install', () => {
    expect(SHARE_ROOT).toEqual({ host: 'server', pathPrefix: '/share/app', caseInsensitive: true })
    expect(
      resolveFileHostAppRoot('\\\\?\\UNC\\Server\\Share\\App\\resources\\app.asar', 'win32')
    ).toEqual({
      host: 'Server',
      pathPrefix: '/Share/App/resources/app.asar',
      caseInsensitive: true,
    })
    expect(
      resolveFileHostAppRoot('C:\\Program Files\\Evenfire\\resources\\app.asar\\', 'win32')
    ).toEqual({
      host: '',
      pathPrefix: '/C:/Program Files/Evenfire/resources/app.asar',
      caseInsensitive: true,
    })
    expect(resolveFileHostAppRoot('/opt/evenfire/resources/app.asar/', 'linux')).toEqual({
      host: '',
      pathPrefix: '/opt/evenfire/resources/app.asar',
      caseInsensitive: false,
    })
  })

  it.each([
    ['the app index', 'file://server/share/app/ui-dist/index.html'],
    ['a lazy chunk', 'file://server/share/app/ui-dist/assets/mermaid.core-x.js'],
    ['the root itself', 'file://server/share/app'],
    ['another case (Windows paths ignore case)', 'file://SERVER/Share/APP/ui-dist/index.html'],
    ['an encoded space in the path', 'file://server/share/app/ui%20dist/index.html'],
  ])('allows %s on the share the app runs from', (_case, url) => {
    expect(cancels(url, SHARE_ROOT)).toBe(false)
  })

  it.each([
    ['another folder on the same share', 'file://server/share/other/x'],
    ['a sibling that only shares the prefix', 'file://server/share/app-evil/x'],
    ['the same path on another server', 'file://evil/share/app/x'],
    ['the share root above the app', 'file://server/share/x'],
    ['an encoded traversal out of the app', 'file://server/share/app%2F..%2Fother/x'],
    ['localhost', 'file://localhost/share/app/x'],
  ])('cancels %s', (_case, url) => {
    expect(cancels(url, SHARE_ROOT)).toBe(true)
  })

  it('grants nothing to a host URL when the app is installed locally', () => {
    const localWin = resolveFileHostAppRoot('C:\\share\\app', 'win32')
    const localPosix = resolveFileHostAppRoot('/share/app', 'darwin')
    for (const root of [localWin, localPosix]) {
      expect(cancels('file://server/share/app/ui-dist/index.html', root)).toBe(true)
      expect(cancels('file://localhost/share/app/ui-dist/index.html', root)).toBe(true)
      expect(cancels('file:///share/app/ui-dist/index.html', root)).toBe(false)
    }
  })
})

describe('installFileHostRequestGuard', () => {
  it('registers on file: URLs and cancels only host requests', () => {
    const onBeforeRequest = vi.fn()
    const onCancel = vi.fn()
    installFileHostRequestGuard(
      { webRequest: { onBeforeRequest } } as never,
      '/Applications/Evenfire.app/Contents/Resources/app.asar',
      onCancel
    )

    expect(onBeforeRequest).toHaveBeenCalledTimes(1)
    const [filter, listener] = onBeforeRequest.mock.calls[0]!
    expect(filter).toBe(FILE_HOST_REQUEST_FILTER)
    expect(filter).toEqual({ urls: ['file://*/*'] })

    const decide = (url: string) => {
      const callback = vi.fn()
      listener({ url }, callback)
      return callback.mock.calls[0]![0]
    }
    expect(decide('file:///tmp/ui-dist/index.html')).toEqual({ cancel: false })
    expect(decide('file://unc-probe-host.invalid/x.png')).toEqual({ cancel: true })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onCancel.mock.calls[0]![0]).toEqual({ url: 'file://unc-probe-host.invalid/x.png' })
  })
})
