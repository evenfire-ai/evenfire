'use strict'
// Renders slack-api-redirect.mjs for the Slack bot identity lane (MINIKUBE ONLY).
//
//   node reader-preload.cjs patch <fake provider origin>
//
// prints the merge patch that adds NODE_OPTIONS to channel-reader's ConfigMap.
// The value loads the module from a data: URL, so nothing has to be mounted in
// the pod. It holds the fake provider's origin and no secret.

const fs = require('node:fs')
const path = require('node:path')

const PLACEHOLDER = '__FAKE_SLACK_ORIGIN__'

function buildNodeOptions(source, origin) {
  const parts = source.split(PLACEHOLDER)
  if (parts.length !== 2) {
    throw new Error(`the module must contain ${PLACEHOLDER} exactly once, found ${parts.length - 1}`)
  }
  const url = new URL(origin)
  if (url.protocol !== 'http:' || !url.port || url.origin !== origin) {
    throw new Error('the fake provider origin must be http://<host>:<port>')
  }
  const encoded = Buffer.from(parts.join(origin), 'utf8').toString('base64')
  return `--import=data:text/javascript;base64,${encoded}`
}

function main(argv) {
  const [command, origin] = argv
  if (command !== 'patch' || !origin || argv.length !== 2) {
    throw new Error('usage: reader-preload.cjs patch <fake provider origin>')
  }
  const source = fs.readFileSync(path.join(__dirname, 'slack-api-redirect.mjs'), 'utf8')
  const patch = { data: { NODE_OPTIONS: buildNodeOptions(source, origin) } }
  process.stdout.write(`${JSON.stringify(patch)}\n`)
}

if (require.main === module) {
  try {
    main(process.argv.slice(2))
  } catch (err) {
    console.error(`reader-preload: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}

module.exports = { buildNodeOptions }
