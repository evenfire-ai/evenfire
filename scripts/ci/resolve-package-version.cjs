#!/usr/bin/env node

const fs = require('node:fs')
const path = require('node:path')

const packagePathArgument = process.argv[2]
if (!packagePathArgument) {
  throw new Error('package path is required')
}

const revisionArgument = process.argv[3]
if (!revisionArgument) {
  throw new Error('revision is required')
}
const revisionMatch = /^([0-9a-f]{7})[0-9a-f]{0,33}(\.dirty)?$/.exec(revisionArgument)
if (!revisionMatch) {
  throw new Error(`revision must be 7-40 lowercase hex characters, optionally followed by .dirty: ${revisionArgument}`)
}

const packagePath = path.resolve(process.cwd(), packagePathArgument)
const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/

if (typeof packageJson.version !== 'string' || !versionPattern.test(packageJson.version)) {
  throw new Error(`package version is missing, not canonical or already has build metadata: ${packagePath}`)
}

process.stdout.write(`${packageJson.version}+${revisionMatch[1]}${revisionMatch[2] ?? ''}`)
