/** Local-only gateway for the locally rendered console and its environment API. */
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'

const hopHeaders = new Set(['host', 'connection', 'transfer-encoding', 'upgrade', 'keep-alive'])

function proxy(
  req: IncomingMessage,
  res: ServerResponse,
  target: URL,
  adminEnvironment?: string
): void {
  // Next's server-side proxy rewrites Host to the internal BFF address while
  // preserving the browser Origin. Compare against the fixed public loopback
  // origins, never the rewritten Host or an untrusted forwarded-host header.
  const port = process.env.WEB_POC_PORT || process.env.PORT || '8888'
  const allowedOrigins = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`])
  const origin = req.headers.origin
  if (req.headers['sec-fetch-site'] === 'cross-site' || (origin && !allowedOrigins.has(origin))) {
    res.writeHead(403, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Cross-origin admin requests are not allowed.' }))
    return
  }
  const headers = { ...req.headers }
  for (const name of hopHeaders) delete headers[name]
  if (adminEnvironment) {
    // The member BFF cookie must never be sent to the admin backend. Namespace
    // the admin cookie by environment so switching Dev/Prod cannot reuse it.
    const name = `ef_admin_${adminEnvironment}`
    const cookie = (req.headers.cookie || '')
      .split(';')
      .map(v => v.trim())
      .find(v => v.startsWith(`${name}=`))
    headers.cookie = cookie ? `control_ui_admin_session=${cookie.slice(name.length + 1)}` : ''
    for (const key of Object.keys(headers)) {
      if (
        key === 'origin' ||
        key === 'referer' ||
        key.startsWith('sec-fetch-') ||
        key.startsWith('x-forwarded-')
      )
        delete headers[key]
    }
  }
  const upstream = (target.protocol === 'https:' ? https : http).request(
    target,
    {
      method: req.method,
      headers,
    },
    response => {
      const responseHeaders = { ...response.headers }
      for (const name of hopHeaders) delete responseHeaders[name]
      if (adminEnvironment) {
        const location = responseHeaders.location || ''
        if (location.includes('cloudflareaccess.com')) {
          response.resume()
          res.writeHead(502, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error:
                'Admin API requires Cloudflare Access. Configure the environment API tunnel and authenticate GCP.',
            })
          )
          return
        }
        responseHeaders['set-cookie'] = (responseHeaders['set-cookie'] || [])
          .filter(cookie => cookie.startsWith('control_ui_admin_session='))
          .map(cookie =>
            cookie
              .replace(/^control_ui_admin_session=/, `ef_admin_${adminEnvironment}=`)
              .replace(/;\s*Domain=[^;]*/gi, '')
              .replace(/;\s*Secure\b/gi, '')
              .replace(/;\s*Path=[^;]*/gi, '; Path=/')
          )
      }
      res.writeHead(response.statusCode || 502, responseHeaders)
      response.pipe(res)
    }
  )
  upstream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          error: adminEnvironment
            ? 'Admin API unavailable. Start the selected environment API tunnel.'
            : 'Local control-ui is not running. Start the unified POC launcher.',
        })
      )
    } else res.destroy()
  })
  req.on('aborted', () => upstream.destroy())
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
}

export function proxyConsoleRequest(req: IncomingMessage, res: ServerResponse): void {
  proxy(
    req,
    res,
    new URL(req.url || '/', process.env.WEB_POC_CONSOLE_LOCAL_URL || 'http://127.0.0.1:18889')
  )
}

export function proxyAdminRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  consoleUrl: string
): void {
  // The configured URL represents the selected environment, never a browser
  // supplied arbitrary proxy destination. Dev and Prod tunnel overrides differ.
  const remote = new URL(consoleUrl)
  const environment =
    remote.hostname === 'app.dev.evenfire.ai'
      ? 'dev'
      : remote.hostname === 'app.prod.evenfire.ai'
        ? 'prod'
        : ''
  if (!environment) {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Configure an explicit Dev or Prod admin environment.' }))
    return
  }
  const override =
    environment === 'dev'
      ? process.env.WEB_POC_DEV_CONTROL_API_URL
      : process.env.WEB_POC_PROD_CONTROL_API_URL
  const base = override || `${remote.origin}/control-api`
  const pathname = url.pathname.slice('/admin-upstream'.length)
  proxy(req, res, new URL(`${base.replace(/\/$/, '')}${pathname}${url.search}`), environment)
}
