'use strict'
// Verdict of one Slack bot identity lane run, from the replay results printed
// by `server.cjs replay` and channel-reader's pod log, counting only the lines
// whose provider event id belongs to this run.
//
//   node evaluate.cjs count <results.json> <channel-reader.log>
//     prints the number of `Provider Event:` lines for this run's ids.
//   node evaluate.cjs verdict <results.json> <channel-reader.log>
//     prints one line per check and exits 0 (every scenario green),
//     1 (a scenario is red) or 2 (the harness itself failed).

const fs = require('node:fs')

const PROVIDER_EVENT_RE = /Provider Event: (\S+)\s*$/
const DUPLICATE_RE = /Duplicate provider message ignored: (\S+)\s*$/

function runEventIds(results) {
  return new Set(results.deliveries.map(delivery => delivery.providerEventId))
}

function parseLog(logText, ids) {
  const providerEvents = new Map()
  const duplicates = new Map()
  for (const line of logText.split('\n')) {
    const event = PROVIDER_EVENT_RE.exec(line)
    if (event && ids.has(event[1])) {
      providerEvents.set(event[1], (providerEvents.get(event[1]) || 0) + 1)
      continue
    }
    const duplicate = DUPLICATE_RE.exec(line)
    if (duplicate) {
      // The key is provider:<id> or provider:<namespace>/<name>:<id>.
      const id = [...ids].find(candidate => duplicate[1].endsWith(`:${candidate}`))
      if (id) duplicates.set(id, (duplicates.get(id) || 0) + 1)
    }
  }
  return { providerEvents, duplicates }
}

function countProviderEvents(results, logText) {
  const { providerEvents } = parseLog(logText, runEventIds(results))
  let total = 0
  for (const count of providerEvents.values()) total += count
  return total
}

function evaluate(results, logText) {
  const lines = []
  if (!results.deliveries.length || !results.scenarios.length) {
    return { exitCode: 2, lines: ['HARNESS FAIL: the replay produced no deliveries'] }
  }
  const harness = results.deliveries.filter(delivery => delivery.verdict === 'unexpected')
  for (const delivery of harness) {
    lines.push(
      `HARNESS FAIL: ${delivery.scenario} #${delivery.index} app ${delivery.app}: status ${delivery.status} ${JSON.stringify(delivery.body ?? delivery.error)}`
    )
  }
  const totalProviderEvents = countProviderEvents(results, logText)
  lines.push(`Provider Event lines for this run: ${totalProviderEvents}`)
  if (totalProviderEvents === 0) {
    lines.push('HARNESS FAIL: no Provider Event line for this run reached channel-reader')
  }
  if (harness.length || totalProviderEvents === 0) return { exitCode: 2, lines }

  const { providerEvents, duplicates } = parseLog(logText, runEventIds(results))
  let red = 0
  for (const scenario of results.scenarios) {
    const deliveries = results.deliveries.filter(delivery => delivery.scenario === scenario.name)
    const failures = []
    if (!deliveries.length) failures.push('no delivery was replayed')
    for (const delivery of deliveries) {
      if (delivery.verdict !== delivery.expect) {
        failures.push(
          `#${delivery.index} app ${delivery.app}: expected ${delivery.expect}, reader answered ${delivery.verdict} (${delivery.status})`
        )
      }
    }
    const ids = new Set(deliveries.map(delivery => delivery.providerEventId))
    let seen = 0
    let duplicated = 0
    for (const id of ids) {
      seen += providerEvents.get(id) || 0
      duplicated += duplicates.get(id) || 0
    }
    if (seen !== scenario.expectProviderEvents) {
      failures.push(`expected ${scenario.expectProviderEvents} Provider Event line(s), saw ${seen}`)
    }
    // Paired with totalProviderEvents > 0 above: channel-reader was logging.
    if (duplicated !== 0) {
      failures.push(`expected no Duplicate provider message line, saw ${duplicated}`)
    }
    if (failures.length) {
      red += 1
      lines.push(`SCENARIO FAIL: ${scenario.name}: ${failures.join('; ')}`)
    } else {
      lines.push(`SCENARIO PASS: ${scenario.name} (${seen} Provider Event line(s))`)
    }
  }
  lines.push(`scenarios: ${results.scenarios.length - red} passed, ${red} failed`)
  return { exitCode: red ? 1 : 0, lines }
}

function main(argv) {
  const [command, resultsPath, logPath] = argv
  if (!['count', 'verdict'].includes(command) || !resultsPath || !logPath) {
    throw new Error('usage: evaluate.cjs count|verdict <results.json> <channel-reader.log>')
  }
  const results = JSON.parse(fs.readFileSync(resultsPath, 'utf8'))
  const logText = fs.readFileSync(logPath, 'utf8')
  if (command === 'count') {
    process.stdout.write(`${countProviderEvents(results, logText)}\n`)
    return 0
  }
  const verdict = evaluate(results, logText)
  process.stdout.write(`${verdict.lines.join('\n')}\n`)
  return verdict.exitCode
}

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)))
  } catch (err) {
    console.error(`evaluate: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }
}

module.exports = { countProviderEvents, evaluate, parseLog }
