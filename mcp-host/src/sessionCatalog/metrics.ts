import { Counter, Gauge, register } from 'prom-client'

function getOrCreateCounter<Label extends string>(options: {
  name: string
  help: string
  labelNames: Label[]
}): Counter<Label> {
  const existing = register.getSingleMetric(options.name)
  if (existing) return existing as Counter<Label>
  return new Counter<Label>({ ...options, registers: [register] })
}

function getOrCreateGauge(options: { name: string; help: string }): Gauge {
  const existing = register.getSingleMetric(options.name)
  if (existing) return existing as Gauge
  return new Gauge({ ...options, registers: [register] })
}

export const sessionCatalogOutboxPending = getOrCreateGauge({
  name: 'evenfire_session_catalog_outbox_pending',
  help: 'Session catalog outbox rows waiting to be published (quarantined rows excluded).',
})

export const sessionCatalogOutboxQuarantined = getOrCreateGauge({
  name: 'evenfire_session_catalog_outbox_quarantined',
  help: 'Session catalog outbox rows held back as invalid until the session changes again.',
})

export const sessionCatalogDrainHoldSeconds = getOrCreateGauge({
  name: 'evenfire_session_catalog_drain_hold_seconds',
  help: 'How long the catalog backlog has been holding the drain (0 when it is not).',
})

export type PublishResult =
  | 'accepted'
  | 'quarantined'
  | 'title_dropped'
  | 'retryable'
  | 'envelope_rejected'
  | 'unexpected_status'
  | 'endpoint_absent'
  | 'stale_epoch'
  | 'regression'

export const sessionCatalogPublishTotal = getOrCreateCounter({
  name: 'evenfire_session_catalog_publish_total',
  help: 'Session catalog publisher outcomes, per POST or per event where the result is per event.',
  labelNames: ['result'] as const as Array<'result'>,
})

export const sessionCatalogStaleEpochTotal = getOrCreateCounter({
  name: 'evenfire_session_catalog_stale_epoch_total',
  help: 'Stale epoch answers: resend under a rotated epoch, or raise a regressed one.',
  labelNames: ['action'] as const as Array<'action'>,
})

export const sessionCatalogRegressionTotal = getOrCreateCounter({
  name: 'evenfire_session_catalog_regression_total',
  help: 'control-api revealed that this state.db fell behind what it had already sent.',
  labelNames: ['signal'] as const as Array<'signal'>,
})

export const sessionCatalogRebuildRowsSkippedTotal = getOrCreateCounter({
  name: 'evenfire_session_catalog_rebuild_rows_skipped_total',
  help: 'Snapshot rows left out of a rebuild page because they cannot leave the host; the swap removes them.',
  labelNames: ['reason'] as const as Array<'reason'>,
})
