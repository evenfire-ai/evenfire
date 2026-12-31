/**
 * Prints the agents of the channels that are open to everyone in Evenfire, and the time
 * of the read, as one line of JSON. The switch to member accounts calls nothing outside
 * the database, so whoever runs it reads them before, in a pod of Control API that
 * serves, and puts the line into the evidence as `openChannelAgents`.
 *
 * Nothing but that line goes to stdout. When the cluster cannot be read the exit code is
 * 1 and there is no line: an empty list would leave people without their agents.
 */
async function run(): Promise<number> {
  // The logger keeps what it finds when it is loaded.
  process.env.CONTROL_API_LOG_TO_STDERR = 'true'
  const { rootLogger } = await import('./observability/logger.js')
  try {
    const { config } = await import('./config.js')
    const { K8sGateway } = await import('./k8s.js')
    const { readOpenChannelAgents } = await import('./services/directory/newUserChannelGrants.js')
    const { pool } = await import('./db.js')
    const { databaseTime } = await import('./services/identityMigration/shared.js')
    let line: string
    try {
      // The clock that decides later whether this is too old. Asked before the read.
      const readAt = (await databaseTime(pool)).toISOString()
      const agents = await readOpenChannelAgents(new K8sGateway(config.namespace))
      line = JSON.stringify({ agents, readAt })
    } finally {
      await pool.end()
    }
    process.stdout.write(`${line}\n`)
    return 0
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    rootLogger.error(
      { event: 'open_channel_agents_unreadable', reason: failure.message, stack: failure.stack },
      'The agents of the open channels cannot be read'
    )
    return 1
  }
}

run().then(code => {
  process.exitCode = code
})
