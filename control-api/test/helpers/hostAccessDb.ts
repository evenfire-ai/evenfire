import type { DbClient } from '../../src/db.js'
import { HOST_ACCESS_SQL } from '../../src/services/access/hostAccess.js'
import { type HostAccessState, hostAccessQueryResult } from '../fixtures/hostAccessModel.js'

/** A database that holds `state` and answers only the Host access query. */
export function hostAccessDb(state: HostAccessState): Pick<DbClient, 'query'> {
  return {
    query: async (text, values) => {
      if (text !== HOST_ACCESS_SQL) throw new Error(`unexpected query: ${text}`)
      return hostAccessQueryResult(state, values)
    },
  }
}
