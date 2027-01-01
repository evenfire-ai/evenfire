/** Nothing of these tests leaves this machine: a connection to another one fails, whoever asks for it. */
import net from 'node:net'

const local = /^(localhost|127(\.\d+){3}|::1|0:0:0:0:0:0:0:1)$/
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  // Node hands over its own normalized arguments, or the ones of the caller: a port, a path or an object.
  const [first] = Array.isArray(args[0]) ? args[0] : args
  const { host, path } =
    typeof first === 'object' && first !== null
      ? first
      : { host: args[1], path: typeof first === 'string' ? first : undefined }
  if (!path && typeof host === 'string' && !local.test(host))
    throw new Error(`NO INTERNET: this test asked for ${host}`)
  return (connect as any).apply(this, args)
} as typeof connect
