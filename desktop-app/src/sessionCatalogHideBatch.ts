import { isValidHiddenItem, parseHideBatchResponse } from '@clerum/session-catalog-contract'
import { CATALOG_HIDE_BATCH_MAX } from './sessionCatalogLimits.js'
import type { CatalogHideItem, CatalogHideRejectionCode, CatalogHideResult } from './types.js'

/** One renderer batch split into what is sent and what main rejects without sending. */
export interface PreparedHideBatch {
  sent: CatalogHideItem[]
  /** Position in the renderer's batch of each item in `sent`. */
  sentIndexes: number[]
  rejected: Array<{ index: number; code: CatalogHideRejectionCode }>
}

/**
 * Items the contract rejects come back as `invalid_item` without being sent.
 * A batch larger than the renderer's is refused instead of split: the renderer
 * acknowledges each batch it sent as one unit.
 */
export function prepareHideBatch(items: readonly unknown[]): PreparedHideBatch {
  if (items.length > CATALOG_HIDE_BATCH_MAX) {
    throw new Error(`A hide batch holds at most ${CATALOG_HIDE_BATCH_MAX} items`)
  }
  const prepared: PreparedHideBatch = { sent: [], sentIndexes: [], rejected: [] }
  items.forEach((item, index) => {
    if (isValidHiddenItem(item)) {
      prepared.sent.push({ agent: item.agent, chatId: item.chatId })
      prepared.sentIndexes.push(index)
    } else {
      prepared.rejected.push({ index, code: 'invalid_item' })
    }
  })
  return prepared
}

/**
 * The catalog's answer to `prepared.sent`, with each rejection mapped back to
 * the position the renderer sent. The renderer acknowledges the batch from
 * this result, so an answer that does not account for the items sent is
 * refused rather than acknowledged in part.
 */
export function mapHideBatchResponse(raw: unknown, prepared: PreparedHideBatch): CatalogHideResult {
  const parsed = parseHideBatchResponse(raw)
  if (!parsed.ok) throw new Error(`Invalid session catalog hide response (${parsed.reason})`)
  // Too few is refused as well as too many: an item the answer does not
  // account for would be acknowledged as hidden for good.
  if (parsed.hidden + parsed.rejected.length !== prepared.sent.length) {
    throw new Error('Invalid session catalog hide response (count_mismatch)')
  }
  const rejected = [...prepared.rejected]
  const rejectedPositions = new Set<number>()
  for (const entry of parsed.rejected) {
    const index = prepared.sentIndexes[entry.index]
    if (index === undefined) {
      throw new Error('Invalid session catalog hide response (rejected_out_of_range)')
    }
    if (rejectedPositions.has(entry.index)) {
      throw new Error('Invalid session catalog hide response (rejected_duplicate)')
    }
    rejectedPositions.add(entry.index)
    rejected.push({ index, code: entry.code })
  }
  rejected.sort((left, right) => left.index - right.index)
  return { status: 'ok', hidden: parsed.hidden, rejected }
}
