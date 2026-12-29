import { Counter, Histogram, register } from 'prom-client'

function getOrCreateCounter<Label extends string>(options: {
  name: string
  help: string
  labelNames: Label[]
}): Counter<Label> {
  const existing = register.getSingleMetric(options.name)
  if (existing) return existing as Counter<Label>
  return new Counter<Label>({ ...options, registers: [register] })
}

function getOrCreateHistogram(options: {
  name: string
  help: string
  buckets: number[]
}): Histogram<string> {
  const existing = register.getSingleMetric(options.name)
  if (existing) return existing as Histogram<string>
  return new Histogram<string>({ ...options, registers: [register] })
}

export const helpersTotal = getOrCreateCounter({
  name: 'clerum_mcp_host_helpers_total',
  help: 'Helper sub-agents by final status.',
  labelNames: ['status'],
})

export const helperRunningSeconds = getOrCreateHistogram({
  name: 'clerum_mcp_host_helper_running_seconds',
  help: 'Running time of one helper sub-agent.',
  buckets: [1, 5, 15, 30, 60, 120, 300, 600, 900],
})

export const helperNeedsApprovalTotal = getOrCreateCounter({
  name: 'clerum_mcp_host_helper_needs_approval_total',
  help: 'Calls a helper withheld for the person, by approval mode, surface and reason.',
  labelNames: ['mode', 'surface', 'reason'],
})

export const helperCardsTotal = getOrCreateCounter({
  name: 'clerum_mcp_host_helper_cards_total',
  help: 'Helper approval cards decided or expired, by outcome and the approval mode in force then.',
  labelNames: ['outcome', 'mode'],
})
