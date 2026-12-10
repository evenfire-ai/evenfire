import { describe, expect, it, vi } from 'vitest'
import {
  FILE_HOST_REQUEST_FILTER,
  installFileHostRequestGuard,
  shouldCancelFileHostRequest,
} from './fileHostRequestGuard'

describe('shouldCancelFileHostRequest (spec 140 R15)', () => {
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
    expect(shouldCancelFileHostRequest(url)).toBe(true)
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
    expect(shouldCancelFileHostRequest(url)).toBe(false)
  })

  it.each([
    ['an unparseable URL', 'file://exa mple/x'],
    ['an invalid IPv6 host', 'file://[::1/x'],
    ['a malformed percent-escape in the path', 'file:///%E0%A4%A/x'],
  ])('cancels %s, because it cannot be proven to stay local', (_case, url) => {
    expect(shouldCancelFileHostRequest(url)).toBe(true)
  })

  it('leaves non-file URLs alone', () => {
    expect(shouldCancelFileHostRequest('https://example.com/x.png')).toBe(false)
    expect(shouldCancelFileHostRequest('data:image/png;base64,AAAA')).toBe(false)
  })
})

describe('installFileHostRequestGuard', () => {
  it('registers on file: URLs and cancels only host requests', () => {
    const onBeforeRequest = vi.fn()
    const onCancel = vi.fn()
    installFileHostRequestGuard({ webRequest: { onBeforeRequest } } as never, onCancel)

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
