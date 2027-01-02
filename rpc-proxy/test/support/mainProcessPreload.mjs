// Preload for a child that runs the untouched `src/main.ts` with its outside
// world on loopback: cluster names resolve to 127.0.0.1 and any other name
// fails, so nothing the server does can leave the machine.
import dns from 'node:dns'
import http from 'node:http'
import net from 'node:net'
import '../../../scripts/testing/bind-loopback-in-tests.mjs'

const realLookup = dns.lookup
dns.lookup = function lookup(hostname, ...rest) {
  if (net.isIP(hostname)) return realLookup.call(this, hostname, ...rest)
  if (hostname.endsWith('.svc.cluster.local')) return realLookup.call(this, '127.0.0.1', ...rest)
  const error = Object.assign(new Error(`blocked lookup ${hostname}`), { code: 'ENOTFOUND' })
  process.nextTick(rest[rest.length - 1], error)
  return undefined
}

const realListen = http.Server.prototype.listen
http.Server.prototype.listen = function listen(...args) {
  this.once('listening', () => console.log(`MAIN_PROCESS_PORT=${this.address().port}`))
  return realListen.apply(this, args)
}
