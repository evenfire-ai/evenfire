import { build } from 'esbuild'
import assert from 'node:assert/strict'
import http from 'node:http'

const bundle = await build({
  entryPoints: ['web-poc/bff/consoleProxy.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
})
const { proxyAdminRequest } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
)
const listen = server =>
  new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
const observed = []
const upstream = http.createServer((req, res) => {
  observed.push(req.headers)
  req.resume()
  req.on('end', () => {
    res.writeHead(200, {
      'content-type': 'application/json',
      'set-cookie': 'control_ui_admin_session=mock-admin; Path=/; Secure; HttpOnly; SameSite=Lax',
    })
    res.end(JSON.stringify({ ok: true }))
  })
})
const upstreamPort = await listen(upstream)
process.env.WEB_POC_DEV_CONTROL_API_URL = `http://127.0.0.1:${upstreamPort}`
process.env.WEB_POC_PROD_CONTROL_API_URL = `http://127.0.0.1:${upstreamPort}`
process.env.WEB_POC_PORT = '8888'
let environment = 'dev'
const gateway = http.createServer((req, res) =>
  proxyAdminRequest(
    req,
    res,
    new URL(req.url, 'http://127.0.0.1'),
    `https://app.${environment}.evenfire.ai/`
  )
)
const gatewayPort = await listen(gateway)
try {
  const login = await fetch(
    `http://127.0.0.1:${gatewayPort}/admin-upstream/api/v1/admin/auth/login`,
    {
      method: 'POST',
      headers: {
        origin: 'http://localhost:8888',
        'sec-fetch-site': 'same-origin',
        cookie: 'ef_web_bff_sid=member-secret; ef_admin_dev=dev-secret; ef_admin_prod=prod-secret',
      },
      body: '{}',
    }
  )
  assert.equal(login.status, 200, 'browser localhost origin survives internal Host rewrite')
  assert.equal(observed[0].cookie, 'control_ui_admin_session=dev-secret')
  assert.equal(observed[0].origin, undefined)
  assert.equal(observed[0]['sec-fetch-site'], undefined)
  assert.match(login.headers.get('set-cookie'), /^ef_admin_dev=mock-admin;/)
  assert.match(login.headers.get('set-cookie'), /HttpOnly/)
  for (const headers of [
    { origin: 'https://attacker.example', 'x-forwarded-host': 'localhost:8888' },
    { origin: 'http://localhost:8888', 'sec-fetch-site': 'cross-site' },
    { origin: 'http://localhost:9999' },
    { origin: 'null' },
  ]) {
    const blocked = await fetch(
      `http://127.0.0.1:${gatewayPort}/admin-upstream/api/v1/admin/auth/login`,
      { method: 'POST', headers }
    )
    assert.equal(blocked.status, 403)
  }
  assert.equal(observed.length, 1, 'rejected requests never reach admin backend')
  environment = 'prod'
  await fetch(`http://127.0.0.1:${gatewayPort}/admin-upstream/api/v1/admin/auth/me`, {
    headers: { origin: 'http://127.0.0.1:8888', cookie: 'ef_admin_dev=dev-secret' },
  })
  assert.equal(observed[1].cookie, '', 'Dev session is not sent to Prod')
  process.stdout.write('Console proxy: origin rewrite, CSRF rejection, cookie isolation passed.\n')
} finally {
  gateway.closeAllConnections()
  upstream.closeAllConnections()
  await Promise.all([new Promise(r => gateway.close(r)), new Promise(r => upstream.close(r))])
}
