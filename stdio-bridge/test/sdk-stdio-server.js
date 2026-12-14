#!/usr/bin/env node
// MCP stdio server built with the MCP SDK, for the test that connects real SDK clients.
// Its only tool holds each call until a second one arrives, then answers both.

const { Server } = require('@modelcontextprotocol/sdk/server/index.js')
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js')
const {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js')

const server = new Server(
  { name: 'sdk-stdio-server', version: '1.0.0' },
  { capabilities: { tools: {} } }
)

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    {
      name: 'echo_in_pairs',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    },
  ],
}))

let releaseWaiting = null
server.setRequestHandler(CallToolRequestSchema, async request => {
  if (releaseWaiting) {
    releaseWaiting()
    releaseWaiting = null
  } else {
    await new Promise(resolve => {
      releaseWaiting = resolve
    })
  }
  return { content: [{ type: 'text', text: request.params.arguments.text }] }
})

process.stdin.on('end', () => process.exit(0))
server.connect(new StdioServerTransport()).catch(err => {
  console.error(err)
  process.exit(1)
})
