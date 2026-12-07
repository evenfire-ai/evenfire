#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const path = require('node:path')

// The CI contract is a literal service list. Refuse expressions or a changed
// matrix shape instead of silently checking a partial list. The parser reads
// only the consecutive literal entries under `matrix.service`; sibling matrix
// metadata such as `include` ends that collection.
function checkServices(workflow, localServices) {
  const matrices = [...(workflow + '\n').matchAll(/^      matrix:\n((?: {8}.*\n|\n)*)/gm)]
  const lists = []
  for (const match of matrices) {
    const lines = match[1].split('\n').filter((line) => line.trim() && !line.trim().startsWith('#'))
    const serviceKeys = lines.reduce((keys, line, index) => {
      if (/^ {8}service:(?:\s|$)/.test(line)) keys.push(index)
      return keys
    }, [])
    if (serviceKeys.length > 1) throw new Error('Expected one literal CI service matrix')
    const serviceKey = serviceKeys[0] ?? -1
    if (serviceKey === -1) continue
    if (serviceKey !== 0 || lines[0] !== '        service:') {
      throw new Error('Expected one literal CI service matrix')
    }

    const services = []
    let cursor = 1
    while (cursor < lines.length) {
      const line = lines[cursor]
      if (/^          - /.test(line)) {
        const entry = line.match(/^          - ([a-z0-9][a-z0-9/-]*)\s*$/)
        if (!entry || entry[1].split('/').some((part) => !part)) {
          throw new Error('Unsupported CI service entry')
        }
        services.push(entry[1])
        cursor++
        continue
      }
      // A key at the matrix level or dedent ends the service list. Deeper or
      // differently indented content inside the list is a malformed entry.
      if (/^ {8}\S/.test(line) || /^ {0,7}\S/.test(line)) break
      throw new Error('Unsupported CI service entry')
    }
    if (services.length < 1) throw new Error('Expected one literal CI service matrix')
    const metadata = lines.slice(cursor)
    const siblingHeaders = metadata.filter((line) => /^ {8}\S/.test(line))
    const unsupportedSibling = siblingHeaders.find((line) => line !== '        include:')
    if (unsupportedSibling) {
      throw new Error(`Unsupported CI matrix metadata: ${unsupportedSibling.trim()}`)
    }
    const includeKeys = siblingHeaders.filter((line) => line === '        include:')
    if (includeKeys.length > 1) throw new Error('Unsupported CI matrix metadata: duplicate include')
    if (includeKeys.length === 1) {
      const includeIndex = metadata.indexOf(includeKeys[0])
      const includeEntries = []
      let serviceValues = null
      const finishEntry = () => {
        if (serviceValues === null) return
        if (serviceValues.length !== 1) throw new Error('Unsupported CI include entry: expected one service property')
        includeEntries.push(serviceValues[0])
        serviceValues = null
      }
      const readProperty = (text) => {
        const property = text.match(/^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?$/)
        if (!property) throw new Error(`Unsupported CI include entry: ${text}`)
        if (property[1] !== 'service') return
        const service = property[2].match(/^[a-z0-9][a-z0-9/-]*$/)
        if (!service || service[0].split('/').some((part) => !part)) {
          throw new Error(`Unsupported CI include service: ${property[2]}`)
        }
        serviceValues.push(service[0])
      }
      for (const line of metadata.slice(includeIndex + 1)) {
        if (/^ {8}\S/.test(line)) break
        if (/^          - /.test(line)) {
          finishEntry()
          serviceValues = []
          readProperty(line.slice(12))
          continue
        }
        if (serviceValues === null) throw new Error('Unsupported CI include entry')
        if (/^ {14}/.test(line)) continue
        if (!/^ {12}\S/.test(line)) throw new Error('Unsupported CI include entry')
        readProperty(line.slice(12))
      }
      finishEntry()
      if (includeEntries.length === 0) throw new Error('Unsupported CI include entry: no entries')
      for (const service of includeEntries) {
        if (!services.includes(service)) {
          throw new Error(`Include-only CI service: ${service}`)
        }
      }
    }
    lists.push(services)
  }
  if (lists.length !== 1) throw new Error('Expected one literal CI service matrix')
  const services = lists[0]
  const sharded = shardedServices(workflow, services)
  const covered = [...services, ...sharded]
  for (const [label, entries] of [['CI', services], ['Makefile', localServices]]) {
    if (new Set(entries).size !== entries.length) throw new Error(`${label} contains duplicate services`)
  }
  const missing = covered.filter((service) => !localServices.includes(service))
  const extra = localServices.filter((service) => !covered.includes(service))
  if (missing.length || extra.length) {
    throw new Error(`Test service drift: missing from Makefile: ${missing.join(', ') || 'none'}; absent from CI: ${extra.join(', ') || 'none'}`)
  }
  return covered.length
}

// A sharded service leaves the matrix and is covered by two jobs whose name
// lines are matched as exact literals: a gate and a shard job. Both must exist
// exactly once, and the service must not also stay in the matrix.
function shardedServices(workflow, matrixServices) {
  const name = '([a-z0-9][a-z0-9/-]*)'
  const gateLine = new RegExp(`^    name: Build / test / typecheck \\(${name}\\)$`, 'gm')
  const shardLine = new RegExp(
    `^    name: Test shard \\(${name} \\$\\{\\{ matrix\\.shard \\}\\}/\\$\\{\\{ strategy\\.job-total \\}\\}\\)$`,
    'gm'
  )
  const collect = (pattern) => [...workflow.matchAll(pattern)].map((match) => match[1])
  const gates = collect(gateLine)
  const shards = collect(shardLine)
  for (const entries of [gates, shards]) {
    const duplicate = entries.find((service, index) => entries.indexOf(service) !== index)
    if (duplicate) throw new Error(`Duplicate sharded test service job: ${duplicate}`)
  }
  const unpaired = [...new Set([...gates, ...shards])].filter(
    (service) => !gates.includes(service) || !shards.includes(service)
  )
  if (unpaired.length) {
    throw new Error(`Sharded test service without its shard and gate jobs: ${unpaired.join(', ')}`)
  }
  const overlap = gates.filter((service) => matrixServices.includes(service))
  if (overlap.length) throw new Error(`Sharded test service also in the CI matrix: ${overlap.join(', ')}`)
  return gates
}

if (require.main === module) {
  try {
    const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/ci-public.yml'), 'utf8')
    const count = checkServices(workflow, process.argv.slice(2))
    console.log(`PASS: Makefile and CI cover the same ${count} test services`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

module.exports = { checkServices }
