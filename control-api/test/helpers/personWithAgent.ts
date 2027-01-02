import { pool } from '../../src/db.js'

/**
 * Runs `work` while the database says that a person holds `agentName`, belongs
 * to no team and is excluded from nothing: what the write of a confirmed
 * conversation reads about the person. Any other statement throws.
 */
export async function withPersonHoldingAgent<T>(
  agentName: string,
  work: () => Promise<T>
): Promise<T> {
  const query = pool.query
  pool.query = (async (sql: string) => {
    if (sql.includes('FROM user_agents')) {
      return { rows: [{ agent_name: agentName }], rowCount: 1 }
    }
    if (/FROM (team_members|external_channel_exclusions)\b/.test(sql)) {
      return { rows: [], rowCount: 0 }
    }
    throw new Error(`withPersonHoldingAgent: no answer for SQL: ${sql}`)
  }) as never
  try {
    return await work()
  } finally {
    pool.query = query
  }
}
