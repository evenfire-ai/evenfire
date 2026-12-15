#!/usr/bin/env node
// Mock MCP stdio server for the request-correlation tests.
// It answers after a caller-chosen delay, honours cancellation, can send a request of its
// own, can exit without answering, and reports every message it received.

const readline = require('readline')

const rl = readline.createInterface({ input: process.stdin })
const send = message => process.stdout.write(JSON.stringify(message) + '\n')
const seen = []
const timers = new Map()

rl.on('line', line => {
  const msg = JSON.parse(line)
  seen.push({ id: msg.id ?? null, method: msg.method ?? null, isArray: Array.isArray(msg) })
  if (msg.method === 'notifications/cancelled') {
    const timer = timers.get(msg.params.requestId)
    if (timer) {
      clearTimeout(timer)
      timers.delete(msg.params.requestId)
    }
    return
  }
  if (msg.method !== 'tools/call') return
  const { name, arguments: args = {} } = msg.params
  const answer = () => {
    timers.delete(msg.id)
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: args.text }] } })
  }
  if (name === 'delayed_echo') {
    timers.set(msg.id, setTimeout(answer, args.delayMs))
  } else if (name === 'request_then_echo') {
    // A request of the child's own, carrying the same id as the call it is about to answer.
    send({ jsonrpc: '2.0', id: msg.id, method: 'ping' })
    timers.set(msg.id, setTimeout(answer, args.delayMs))
  } else if (name === 'exit_without_answer') {
    process.exit(0)
  } else if (name === 'fail') {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: args.text } })
  } else if (name === 'seen') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify(seen) }] },
    })
  }
})

process.stdin.on('end', () => process.exit(0))
