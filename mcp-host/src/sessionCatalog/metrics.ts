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

/** A rebuild phase POST answer, or (`phase="run"`) how a run ended. */
export type RebuildPhaseLabel = 'start' | 'rows' | 'end' | 'run'

/** How one start/rows/end POST was answered. */
export type RebuildPhaseResult =
  | 'accepted'
  | 'retryable'
  | 'not_active'
  | 'stale_epoch'
  | 'unknown_nonce'
  | 'rejected'
  | 'unexpected_status'

export const sessionCatalogRebuildTotal = getOrCreateCounter({
  name: 'evenfire_session_catalog_rebuild_total',
  help: 'Session catalog rebuild outcomes: each start/rows/end answer by result, and each run by how it ended (phase="run").',
  labelNames: ['phase', 'result'] as const as Array<'phase' | 'result'>,
})

export const sessionCatalogPendingConnectDroppedTotal = getOrCreateCounter({
  name: 'evenfire_session_catalog_pending_connect_dropped_total',
  help: 'Catalog event and rebuild row preparations that removed a pendingConnect the contract rejected; the session and its title still travel.',
  labelNames: ['reason'] as const as Array<'reason'>,
})
