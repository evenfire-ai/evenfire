import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, Pool } from 'pg'
import { config } from '../src/config.js'
import {
  type ActivationDeployments,
  DEPLOYMENT,
  MEMBER_PASSWORD,
  PASSWORD,
  type Row,
  createActivationDeployments,
} from './helpers/activationDeployment.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

// The PostgreSQL lane runs source tests without building control-api, so the real
// entry points run through the declared ts-node. As CommonJS, because ts-node does not
// find the sources of an import() that Node.js itself does.
const entryPoint = (file: string) =>
  `require('ts-node').register({project:'./tsconfig.json',experimentalResolver:true,transpileOnly:true,compilerOptions:{module:'CommonJS',moduleResolution:'Node'}});require('./src/${file}')`

type Run = { code: number | null; stdout: string; stderr: string }
type StartOptions = {
  input?: string
  env?: NodeJS.ProcessEnv
  /** Whoever reads these has gone before anything is written to them. */
  closed?: ('stdout' | 'stderr')[]
}

describeRealPostgres('the command that switches to member accounts', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let perTest: MigrationDatabases
  let here: ActivationDeployments
  let folder: string
  let kubernetes: TemporaryKubernetesApi

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    here = await createActivationDeployments(adminPool, databases, 'command')
    folder = await mkdtemp(join(tmpdir(), 'activation-command-'))
    kubernetes = new TemporaryKubernetesApi()
    await kubernetes.start()
  }, 180_000)

  afterAll(async () => {
    try {
      await kubernetes?.close()
      if (folder) await rm(folder, { recursive: true, force: true })
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
      await here?.close(name => adminPool.query(`DROP ROLE IF EXISTS ${name}`))
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    perTest = new MigrationDatabases(adminPool)
    await here.start(perTest)
  }, 30_000)

  afterEach(async () => {
    await here.quiet()
    await perTest.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
  }, 30_000)

  /** Starts an entry point as a Job in the cluster does, with the login of the migration. */
  async function start(
    file: string,
    args: string[],
    { input = '', env = {}, closed = [] }: StartOptions = {}
  ): Promise<Run> {
    const url = new URL(here.ownerUrl())
    // The first argument is where the name of the script would be.
    const child = spawn(process.execPath, ['-e', entryPoint(file), 'script', ...args], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        // Never the cluster of whoever runs the tests.
        KUBECONFIG: kubernetes.kubeconfig(),
        LOG_LEVEL: 'trace',
        TRACING_ENVIRONMENT: 'test',
        CONTROL_API_RELEASE_FLOOR_DIR: config.identityFloorDir,
        CONTROL_API_MIGRATION_PG_HOST: url.hostname,
        CONTROL_API_MIGRATION_PG_PORT: url.port,
        POSTGRES_USER: decodeURIComponent(url.username),
        POSTGRES_PASSWORD: decodeURIComponent(url.password),
        POSTGRES_DB: url.pathname.slice(1),
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 60_000,
    })
    const run: Run = { code: null, stdout: '', stderr: '' }
    child.stdout.on('data', chunk => (run.stdout += String(chunk)))
    child.stderr.on('data', chunk => (run.stderr += String(chunk)))
    for (const output of closed) child[output].destroy()
    // A call that is wrong ends before it reads.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => {
        run.code = code
        resolve()
      })
    })
    // Neither a password nor a name or an address, whatever comes of it.
    const all = (run.stdout + run.stderr).toLowerCase()
    const secrets = [PASSWORD, MEMBER_PASSWORD, 'zanzibar', 'quagga', '$2b$', url.password]
    for (const secret of secrets) expect(all).not.toContain(secret.toLowerCase())
    return run
  }

  const COMMAND = 'activateUnifiedIdentity.ts'
  const command = async (args: string[], options?: StartOptions) => {
    await here.quiet()
    return start(COMMAND, ['--deployment', DEPLOYMENT, ...args], options)
  }

  /** Of the one line. */
  const lineOf = ({ stdout }: Run) => {
    expect(stdout).toMatch(/^\{[^\n]*\}\n$/)
    return JSON.parse(stdout) as Row
  }

  async function evidenceFile(evidence?: unknown): Promise<string> {
    const file = join(folder, `${randomUUID()}.json`)
    await writeFile(file, JSON.stringify(evidence ?? (await here.evidence())))
    return file
  }

  const status = async (deployment = DEPLOYMENT): Promise<Row> => {
    const run = await start(COMMAND, ['--deployment', deployment, '--status'])
    return { ...lineOf(run), code: run.code }
  }

  /** Takes every connection and never answers. */
  async function silentServer() {
    let calls = 0
    const sockets: net.Socket[] = []
    const server = net.createServer(socket => {
      calls += 1
      sockets.push(socket)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return {
      port: (server.address() as net.AddressInfo).port,
      calls: () => calls,
      close: async () => {
        for (const socket of sockets) socket.destroy()
        await new Promise(resolve => server.close(resolve))
      },
    }
  }

  // ── The switch ──────────────────────────────────────────────────────────────

  it('is tried, made and asked about, and calls nothing outside', async () => {
    const { matched, single } = await here.prepare()
    const file = await evidenceFile()
    const silent = await silentServer()
    const elsewhere = `https://127.0.0.1:${silent.port}`
    const env = {
      HTTPS_PROXY: elsewhere,
      CONTROL_API_REGISTRY_URL: elsewhere,
      KUBECONFIG: join(folder, 'none'),
      KUBERNETES_SERVICE_HOST: '127.0.0.1',
      KUBERNETES_SERVICE_PORT: String(silent.port),
    }
    try {
      const tried = await command(['--evidence', file, '--dry-run'], { env })
      expect({ code: tried.code, stderr: tried.stderr }).toMatchObject({ code: 0 })
      const trial = lineOf(tried)
      expect(trial).toMatchObject({
        outcome: 'ready',
        trial: 'passed',
        deploymentId: DEPLOYMENT,
        addresses: { accounts: [] },
        wouldBe: { disabledOldAccounts: 2 },
      })
      expect(tried.stdout).not.toContain('receiptId')
      expect(await status()).toMatchObject({ code: 0, status: 'not_activated' })

      const made = await command(['--evidence', '-'], {
        env,
        input: JSON.stringify(await here.evidence()),
      })
      expect(made.code).toBe(0)
      const line = lineOf(made)
      expect(line).toMatchObject({
        outcome: 'activated',
        mode: 'canonical',
        deploymentId: DEPLOYMENT,
        receiptId: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
      })
      expect((line.receipt as Row).receiptId).toBe(line.receiptId)
      expect(made.stderr).toContain('"action":"activation"')
      expect(silent.calls()).toBe(0)
      expect(await status()).toEqual({
        code: 0,
        status: 'activated',
        mode: 'canonical',
        setupState: 'initialized',
        deploymentId: DEPLOYMENT,
        receiptId: line.receiptId,
        missing: [],
        unexpected: [],
        administrators: (line.receipt as { administrators: Row[] }).administrators
          .map(({ userId, generation }) => ({ id: userId, generation }))
          .sort((one, other) => (String(one.id) < String(other.id) ? -1 : 1)),
      })
      const people = (line.receipt as { administrators: Row[] }).administrators
      expect(people.map(({ userId }) => userId).sort()).toEqual(
        [matched.userId, single.userId].sort()
      )
    } finally {
      await silent.close()
    }
  }, 120_000)

  it('ends with 3 and every reason when it refuses, and says that nothing was tried', async () => {
    await here.prepare()
    const evidence = await here.evidence()
    evidence.handover.observedAt = '2026-01-01T00:00:00.000Z'
    const file = await evidenceFile(evidence)
    await here.quiet()
    const other = new Client({ connectionString: here.url(), application_name: 'fixture-other' })
    await other.connect()
    try {
      for (const more of [['--dry-run'], []]) {
        const run = await start(COMMAND, ['--deployment', DEPLOYMENT, '--evidence', file, ...more])
        expect(run.code).toBe(3)
        expect(lineOf(run)).toMatchObject({
          outcome: 'refused',
          deploymentId: DEPLOYMENT,
          trial: 'not_run',
          reasons: [
            { code: 'evidence_stale', fields: ['handover.observedAt'] },
            { code: 'connections_open', connections: [{ applicationName: 'fixture-other' }] },
          ],
        })
      }
    } finally {
      await other.end()
    }
    expect(await status()).toMatchObject({ status: 'not_activated' })
  }, 120_000)

  it('ends with 3 when the evidence is not in its form, and names the field', async () => {
    await here.prepare()
    const file = await evidenceFile({ ...(await here.evidence()), handover: { note: PASSWORD } })
    const run = await command(['--evidence', file])
    expect(run.code).toBe(3)
    expect(lineOf(run)).toMatchObject({
      outcome: 'refused',
      trial: 'not_run',
      reasons: [{ code: 'evidence_invalid', field: 'handover.status' }],
    })
  }, 60_000)

  it('leaves the texts that a person wrote in the database, whatever it prints', async () => {
    await here.prepare()
    const evidence = await here.evidence()
    const texts = [evidence.registry.approvedBy, evidence.handover.reference]
    const file = await evidenceFile(evidence)
    const calls: [string, string[]][] = [
      ['ready', ['--evidence', file, '--dry-run']],
      ['activated', ['--evidence', file]],
      ['already', ['--evidence', file]],
      ['already', ['--evidence', file, '--dry-run']],
    ]
    for (const [outcome, args] of calls) {
      const run = await command(args)
      expect({ code: run.code, ...lineOf(run) }).toMatchObject({ code: 0, outcome })
      expect(run.stdout).toContain('"manifestDigest"')
      for (const text of texts) expect(run.stdout + run.stderr).not.toContain(text)
    }
    const [record] = await here.rowsOf('identity_authority')
    expect(record!.activation_receipt).toMatchObject({
      evidence: { registry: { approvedBy: texts[0] }, handover: { reference: texts[1] } },
    })
  }, 120_000)

  it('ends with 2 when the call is wrong, before it connects', async () => {
    const nowhere = { CONTROL_API_PG_CONNECTION_STRING: 'postgresql://127.0.0.1:1/none' }
    const calls: [string[], string?][] = [
      [[]],
      [['--evidence', join(folder, 'missing-zanzibar.json')]],
      [['--evidence', '-'], '{"zanzibar"'],
      [['--status', '--dry-run']],
    ]
    for (const [args, input] of calls) {
      const run = await start(COMMAND, ['--deployment', DEPLOYMENT, ...args], {
        input,
        env: nowhere,
      })
      expect(run.code).toBe(2)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('usage: activateUnifiedIdentity.js')
      expect(run.stderr).toContain('Only exit code 0 is certain')
    }
  }, 60_000)

  it('ends with 1 and the cause in the log when the database does not answer', async () => {
    const env = { CONTROL_API_PG_CONNECTION_STRING: 'postgresql://127.0.0.1:1/none' }
    const file = await evidenceFile(await here.prepare().then(() => here.evidence()))
    for (const args of [['--evidence', file], ['--status']]) {
      const run = await command(args, { env })
      expect(run.code).toBe(1)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('"event":"identity_activation_failed"')
      expect(run.stderr).toContain('ECONNREFUSED')
    }
  }, 60_000)

  it('ends with 1 and keeps the row out of the log when the database refuses it', async () => {
    const { single } = await here.prepare()
    const file = await evidenceFile()
    await here.db.query(
      `ALTER TABLE users ADD CONSTRAINT fixture_refuses
         CHECK (NOT is_administrator OR email <> '${single.email}') NOT VALID`
    )
    const { changed, result: run } = await here.changesOf(() => command(['--evidence', file]))
    expect(run.code).toBe(1)
    expect(run.stdout).toBe('')
    expect(run.stderr).toContain('"event":"identity_activation_failed"')
    expect(run.stderr).toContain('"code":"23514"')
    expect(changed).toEqual([])
  }, 60_000)

  // ── A connection that is lost at COMMIT ─────────────────────────────────────

  describe('a connection lost at COMMIT is reported correctly by --status', () => {
    const lostWith = async (connectionString: string, file: string) => {
      const run = await command(['--evidence', file], {
        env: { CONTROL_API_PG_CONNECTION_STRING: connectionString },
      })
      expect(run.code).toBe(4)
      expect(lineOf(run)).toEqual({ outcome: 'unknown', deploymentId: DEPLOYMENT })
      expect(run.stderr).toContain('"event":"identity_activation_unknown"')
      expect(run.stderr).toContain('"outcome":"unknown"')
    }

    it('when it was written', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      const file = await evidenceFile(evidence)
      const proxy = await cutAtLastCommit(here.ownerUrl(), { arrives: true })
      try {
        await lostWith(proxy.connectionString, file)
      } finally {
        await proxy.close()
      }
      const answer = await status()
      expect(answer).toMatchObject({ code: 0, status: 'activated' })
      // The same call says the same, and what to go on with.
      const again = await command(['--evidence', file])
      expect(again.code).toBe(0)
      expect(lineOf(again)).toMatchObject({ outcome: 'already', receiptId: answer.receiptId })
    }, 120_000)

    it('when it was not', async () => {
      await here.prepare()
      const file = await evidenceFile()
      const before = await here.snapshot()
      const proxy = await cutAtLastCommit(here.ownerUrl(), { arrives: false })
      try {
        await lostWith(proxy.connectionString, file)
      } finally {
        await proxy.close()
      }
      expect(await status()).toMatchObject({ code: 0, status: 'not_activated' })
      expect(await here.snapshot()).toEqual(before)
      expect((await command(['--evidence', await evidenceFile()])).code).toBe(0)
    }, 120_000)
  })

  // ── After the COMMIT ────────────────────────────────────────────────────────

  describe('ends with 4 when the switch is written and something fails afterwards', () => {
    /** Loaded before the command, whose pool does this once it is closed. */
    const afterClosing = async (text: string) => {
      const preload = join(folder, `${randomUUID()}.cjs`)
      await writeFile(
        preload,
        `const { Pool } = require('node:module').createRequire(process.cwd() + '/package.json')('pg')
         const { end } = Pool.prototype
         Pool.prototype.end = async function () {
           await end.call(this)
           ${text}
         }`
      )
      return { env: { NODE_OPTIONS: `--require ${preload}` } }
    }

    it.each<[string, StartOptions['closed']]>([
      ['nobody reads the output', ['stdout']],
      ['nobody reads the output or the log', ['stdout', 'stderr']],
    ])(
      'because %s',
      async (_name, closed) => {
        await here.prepare()
        const file = await evidenceFile()
        expect((await command(['--evidence', file], { closed })).code).toBe(4)
        expect(await status()).toMatchObject({ code: 0, status: 'activated' })
        // The same goes for the answer that it was made already.
        expect((await command(['--evidence', file], { closed })).code).toBe(4)
      },
      120_000
    )

    it('because the connection cannot be closed', async () => {
      await here.prepare()
      const options = await afterClosing(`throw new Error('fixture: it cannot be closed')`)
      const run = await command(['--evidence', await evidenceFile()], options)
      expect(run.code).toBe(4)
      expect(run.stdout).toContain('"outcome":"activated"')
      expect(run.stderr).toContain('"event":"identity_activation_unknown"')
      expect(run.stderr).toContain('fixture: it cannot be closed')
      expect(await status()).toMatchObject({ code: 0, status: 'activated' })
    }, 120_000)

    it('because of an error that nobody catches', async () => {
      await here.prepare()
      const options = await afterClosing(
        `setImmediate(() => { throw new Error('fixture: nobody catches it') })
         await new Promise(resolve => setTimeout(resolve, 5_000))`
      )
      const run = await command(['--evidence', await evidenceFile()], options)
      expect(run.code).toBe(4)
      expect(run.stderr).toContain('fixture: nobody catches it')
      expect(await status()).toMatchObject({ code: 0, status: 'activated' })
    }, 120_000)

    it('but with 1 when nothing was written', async () => {
      await here.prepare()
      const file = await evidenceFile()
      const run = await command(['--evidence', file, '--dry-run'], { closed: ['stdout'] })
      expect(run.code).toBe(1)
      expect(run.stderr).toContain('"event":"identity_activation_failed"')
      expect(await status()).toMatchObject({ code: 0, status: 'not_activated' })
    }, 120_000)
  })

  // ── Where it stands ─────────────────────────────────────────────────────────

  describe('--status', () => {
    it('says that nothing was switched, and who administers', async () => {
      const { matched, single } = await here.prepare()
      expect(await status()).toEqual({
        code: 0,
        status: 'not_activated',
        mode: 'legacy',
        setupState: 'initialized',
        deploymentId: null,
        receiptId: null,
        missing: [],
        unexpected: [],
        administrators: [matched.id, single.id].sort().map(id => ({ id, generation: null })),
      })
    }, 60_000)

    it('works for an installation that began with member accounts', async () => {
      await here.prepare()
      await here.switched()
      await here.db.query('ALTER TABLE identity_authority DISABLE TRIGGER USER')
      await here.db.query(
        `UPDATE identity_authority SET activation_receipt = NULL, setup_state = 'setup_pending'`
      )
      expect(await status()).toMatchObject({
        code: 0,
        status: 'installed',
        setupState: 'setup_pending',
        receiptId: null,
      })
      await here.db.query(
        `UPDATE identity_authority
            SET setup_state = 'initialized', setup_receipt = '{"receiptId": "fixture-receipt"}'`
      )
      expect(await status()).toMatchObject({
        code: 0,
        status: 'installed',
        setupState: 'initialized',
        receiptId: 'fixture-receipt',
      })
    }, 60_000)

    const broken: [string, string, Row][] = [
      ['the record is gone', 'DELETE FROM identity_authority', { missing: ['record'] }],
      [
        'the rule on addresses is gone',
        'DROP INDEX users_email_binding_key',
        { missing: ['users_email_binding_key'] },
      ],
      [
        'the rule on generations is gone',
        'DROP TRIGGER users_admin_generation_guard ON users',
        { missing: ['users_admin_generation_guard'] },
      ],
      [
        'the rule on old accounts is gone',
        'ALTER TABLE control_admin_users DROP CONSTRAINT control_admin_users_sealed',
        { missing: ['control_admin_users_sealed'] },
      ],
      [
        'the receipt is gone',
        'UPDATE identity_authority SET activation_receipt = NULL, sessions_valid_after = NULL',
        { missing: ['receipt'] },
      ],
      [
        'nobody administers',
        'UPDATE users SET is_administrator = false',
        { missing: ['administrators'] },
      ],
      [
        'the time from which sessions count is gone',
        'UPDATE identity_authority SET sessions_valid_after = NULL',
        { missing: ['sessions_valid_after'] },
      ],
    ]
    it.each(broken)(
      'ends with 5 when %s',
      async (_name, text, expected) => {
        await here.prepare()
        await here.switched()
        await here.db.query('ALTER TABLE identity_authority DISABLE TRIGGER USER')
        await here.db.query(text)
        expect(await status()).toMatchObject({ code: 5, status: 'inconsistent', ...expected })
      },
      60_000
    )

    it('ends with 5 when it is another installation, or a rule is there without a switch', async () => {
      await here.prepare()
      await here.db.query(
        'CREATE UNIQUE INDEX users_email_binding_key ON users (lower(btrim(email)))'
      )
      expect(await status()).toMatchObject({
        code: 5,
        status: 'inconsistent',
        unexpected: ['users_email_binding_key'],
      })
      await here.db.query('DROP INDEX users_email_binding_key')
      await here.switched()
      expect(await status('other-deployment')).toMatchObject({
        code: 5,
        missing: ['deployment_id'],
      })
    }, 60_000)

    it('waits for a switch that is being committed', async () => {
      await here.prepare()
      let asked: ReturnType<typeof status> | undefined
      const result = await here.activate({
        afterStep: async (step, db) => {
          if (step !== 'record') return
          asked = status()
          for (;;) {
            const { rows } = await db.query(
              `SELECT 1 FROM pg_locks WHERE NOT granted AND pid <> pg_backend_pid()`
            )
            if (rows.length > 0) return
            await new Promise(resolve => setTimeout(resolve, 100))
          }
        },
      })
      expect(result).toMatchObject({ outcome: 'activated' })
      expect(await asked!).toMatchObject({ code: 0, status: 'activated' })
    }, 60_000)
  })

  // ── The agents of the open channels ─────────────────────────────────────────

  describe('the reader of the open channels', () => {
    const channel = (name: string, hostRef: string, mode: 'workspace' | 'members') => ({
      metadata: { name },
      spec: { hostRef, access: { mode } },
    })

    it('prints what the evidence needs, and nothing else', async () => {
      kubernetes.put(
        'communicationchannels',
        config.communicationChannelsNamespace,
        channel('open-channel', 'open-agent', 'workspace')
      )
      kubernetes.put(
        'communicationchannels',
        config.communicationChannelsNamespace,
        channel('closed-channel', 'closed-agent', 'members')
      )
      kubernetes.put('hosts', config.hostsNamespace, {
        metadata: { name: 'open-agent' },
        spec: { contextRef: 'open-context' },
      })
      await here.prepare()
      // It runs in a pod that serves, with the connection of the service.
      const run = await start('readOpenChannelAgentsCli.ts', [], {
        env: { CONTROL_API_PG_CONNECTION_STRING: here.url() },
      })
      expect({ code: run.code, stderr: run.stderr }).toMatchObject({ code: 0 })
      const openChannelAgents = lineOf(run)
      expect(openChannelAgents).toEqual({
        agents: [
          { agentName: 'open-agent', channelName: 'open-channel', contextRef: 'open-context' },
        ],
        readAt: expect.stringMatching(/^\d{4}-.+Z$/) as unknown,
      })
      const evidence = { ...(await here.evidence()), openChannelAgents }
      expect(await here.activate({ evidence, dryRun: true })).toMatchObject({ outcome: 'ready' })
    }, 60_000)

    it('ends with 1 and prints no list when the cluster does not answer', async () => {
      const file = join(folder, 'kubeconfig.json')
      const text = JSON.stringify({
        apiVersion: 'v1',
        kind: 'Config',
        clusters: [
          {
            name: 'fixture',
            cluster: { server: 'http://127.0.0.1:1', 'insecure-skip-tls-verify': true },
          },
        ],
        users: [{ name: 'fixture', user: {} }],
        contexts: [{ name: 'fixture', context: { cluster: 'fixture', user: 'fixture' } }],
        'current-context': 'fixture',
      })
      await writeFile(file, text)
      const run = await start('readOpenChannelAgentsCli.ts', [], {
        env: { CONTROL_API_PG_CONNECTION_STRING: here.url(), KUBECONFIG: file },
      })
      expect(run.code).toBe(1)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('"event":"open_channel_agents_unreadable"')
    }, 60_000)
  })
})

/**
 * PostgreSQL behind a connection that is cut at the COMMIT of the switch: before it
 * arrives, or after it is done and before anybody hears of it. It is the second COMMIT,
 * because the first is the one of the look before.
 */
async function cutAtLastCommit(connectionString: string, { arrives }: { arrives: boolean }) {
  const target = new URL(connectionString)
  const sockets = new Set<net.Socket>()
  let commits = 0
  const server = net.createServer(front => {
    const back = net.connect(Number(target.port || 5432), target.hostname)
    const cut = () => {
      front.destroy()
      back.destroy()
    }
    for (const socket of [front, back]) {
      sockets.add(socket)
      socket.on('error', () => {})
      socket.on('close', cut)
    }
    back.on('data', chunk => {
      if (commits === 2) cut()
      else front.write(chunk)
    })
    front.on('data', chunk => {
      if (chunk.includes('COMMIT\0')) commits += 1
      if (commits === 2 && !arrives) cut()
      else back.write(chunk)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const proxied = new URL(connectionString)
  proxied.hostname = '127.0.0.1'
  proxied.port = String((server.address() as net.AddressInfo).port)
  return {
    connectionString: proxied.toString(),
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(resolve))
    },
  }
}
