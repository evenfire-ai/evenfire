/**
 * Producer fixtures for Control UI's Approvals tab (spec §6.11 and §7 A6).
 *
 * Control UI shows which tools ask for approval, and checks that its
 * loosening function misses no loosening. It learns both from two files that
 * this test computes from mcp-host's own code (approvalProducerFixtures.build.ts)
 * and pins in test/fixtures/wire/:
 *
 * - mcp-host-tool-approval.json: every tool chat registers, with the tool's
 *   own requiresApproval() in each context of the ToolContext matrix, and
 *   null where chat does not register it;
 * - mcp-host-approval-asks.json: for those tools, one custom name and one
 *   server__tool name, whether a call shows a card in each approval context.
 *
 * With UPDATE_WIRE_GOLDENS=1 the test writes both files. Otherwise it fails
 * when what mcp-host computes differs from them. Only `_source.commit` (HEAD
 * when the files were written) is left out of the comparison.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type ApprovalProducerFixtures,
  CUSTOM_TOOL_PROBE,
  MCP_TOOL_PROBE,
  type ProducerFile,
  type ReachRow,
  type ToolDelta,
  buildApprovalProducerFixtures,
  buildApprovalReachFixture,
} from './approvalProducerFixtures.build'

const UPDATE = process.env.UPDATE_WIRE_GOLDENS === '1'
const WIRE_DIR = join(__dirname, '..', '..', '..', '..', 'test', 'fixtures', 'wire')
const TOOL_FILE = 'mcp-host-tool-approval.json'
const ASKS_FILE = 'mcp-host-approval-asks.json'
const REACH_FILE = 'mcp-host-approval-reach.json'
const SIZE_BUDGET_BYTES = 512 * 1024
const REACH_SIZE_BUDGET_BYTES = 768 * 1024

/** The asks key's fields, in key order, with every value each one takes. */
const KEY_VALUES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['effectiveMode', ['manual', 'auto', 'allow_all']],
  ['override', ['true', 'false', 'absent']],
  ['channelType', ['rpc', 'telegram', 'slack', 'teams', 'email']],
  ['cronFired', ['false', 'true']],
  ['stateless', ['false', 'true']],
  ['allowStatelessCron', ['false', 'true']],
  ['judge', ['false', 'true']],
]

type AsksContext = Record<string, string>

function serialize(file: ProducerFile): string {
  return `${JSON.stringify(file, null, 2)}\n`
}

/** The reach file: `_source`, then each row as compact JSON on its own line. */
function serializeReach(file: ProducerFile): string {
  const { rows, ...rest } = file as ProducerFile & { rows: unknown[] }
  const lines = rows.map(row => `    ${JSON.stringify(row)}`).join(',\n')
  return `{\n  "_source": ${JSON.stringify(rest._source)},\n  "rows": [\n${lines}\n  ]\n}\n`
}

function headCommit(): string {
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`git rev-parse HEAD printed ${JSON.stringify(commit)}, not a commit`)
  }
  return commit
}

function withoutCommit(file: ProducerFile): ProducerFile {
  const { commit: _commit, ...source } = file._source
  return { ...file, _source: source }
}

/** Writes the file in record mode; in both modes, the file must equal what mcp-host computes. */
function pin(
  file: string,
  produced: ProducerFile,
  write: (file: ProducerFile) => string = serialize
): void {
  const path = join(WIRE_DIR, file)
  if (UPDATE) {
    mkdirSync(WIRE_DIR, { recursive: true })
    writeFileSync(
      path,
      write({ ...produced, _source: { commit: headCommit(), ...produced._source } })
    )
  }
  expect(existsSync(path), `${file} is missing: run with UPDATE_WIRE_GOLDENS=1`).toBe(true)
  const committed = JSON.parse(readFileSync(path, 'utf8')) as ProducerFile
  expect(
    withoutCommit(committed),
    `${file} differs from what mcp-host computes: run with UPDATE_WIRE_GOLDENS=1`
  ).toEqual(produced)
}

/** Every combination of the key's values, one context per combination. */
function everyAsksContext(): AsksContext[] {
  return KEY_VALUES.reduce<AsksContext[]>(
    (partial, [field, values]) =>
      partial.flatMap(context => values.map(value => ({ ...context, [field]: value }))),
    [{}]
  )
}

function matchingEntries(
  fixtures: ApprovalProducerFixtures,
  tool: string,
  context: AsksContext
): Array<[string, boolean]> {
  // A tool missing from the table matches nothing; every caller fails on that.
  return Object.entries(fixtures.approvalAsks.asks[tool] ?? {}).filter(([key]) =>
    key.split('|').every((part, index) => part === '*' || part === context[KEY_VALUES[index][0]])
  )
}

describe('approval producer fixtures for Control UI', () => {
  let fixtures: ApprovalProducerFixtures
  let envBefore: NodeJS.ProcessEnv

  beforeAll(async () => {
    envBefore = { ...process.env }
    fixtures = await buildApprovalProducerFixtures()
  }, 120_000)

  /** The one asks entry that covers a full context. */
  function entryAt(tool: string, context: AsksContext): boolean {
    const entries = matchingEntries(fixtures, tool, context)
    expect(entries, `${tool} entries for ${JSON.stringify(context)}`).toHaveLength(1)
    return entries[0][1]
  }

  /**
   * The entry for a context that, unless overridden, is Manual, with no override,
   * an interactive rpc task, a Host that is not stateless, and a judge.
   */
  function asksAt(tool: string, overrides: AsksContext = {}): boolean {
    return entryAt(tool, {
      effectiveMode: 'manual',
      override: 'absent',
      channelType: 'rpc',
      cronFired: 'false',
      stateless: 'false',
      allowStatelessCron: 'false',
      judge: 'true',
      ...overrides,
    })
  }

  function baseContext(overrides: AsksContext = {}): AsksContext {
    return {
      effectiveMode: 'manual',
      override: 'absent',
      channelType: 'rpc',
      cronFired: 'false',
      stateless: 'false',
      allowStatelessCron: 'false',
      judge: 'true',
      ...overrides,
    }
  }

  function keyOfContext(context: AsksContext): string {
    return KEY_VALUES.map(([field]) => context[field]).join('|')
  }

  it('pins the tools chat registers and their requiresApproval()', () => {
    pin(TOOL_FILE, fixtures.toolApproval)
  })

  it('pins whether a call asks, per tool and context', () => {
    pin(ASKS_FILE, fixtures.approvalAsks)
  })

  it('keeps each file under 512 KiB', () => {
    const commit = '0'.repeat(40)
    for (const file of [fixtures.toolApproval, fixtures.approvalAsks]) {
      const bytes = Buffer.byteLength(serialize({ ...file, _source: { commit, ...file._source } }))
      expect(bytes).toBeLessThan(SIZE_BUDGET_BYTES)
    }
  })

  it('registers the named tools in the matching contexts', () => {
    const { contexts, tools } = fixtures.toolApproval
    // Without a store: 2 stateless x 2 allow x 5 channels x 4 GFS scope sets x
    // 2 desktop x 2 workflow. With one: 5 channels x 4 GFS scope sets.
    expect(contexts).toHaveLength(340)
    for (const [name, values] of Object.entries(tools)) {
      expect(values, name).toHaveLength(contexts.length)
    }
    expect(contexts.filter(context => context.gfsDownloadStore)).toEqual(
      ['rpc', 'telegram', 'slack', 'teams', 'email'].flatMap(channelType =>
        ['none', 'read', 'write', 'read-write'].map(gfsScopes => ({
          statelessLifecycle: false,
          allowStatelessCronManage: false,
          channelType,
          gfsScopes,
          desktopTools: false,
          workflowTools: false,
          gfsDownloadStore: true,
        }))
      )
    )
    expect(tools.clerum__gfs_download).toEqual(
      contexts.map(context =>
        context.gfsDownloadStore &&
        (context.gfsScopes === 'read' || context.gfsScopes === 'read-write')
          ? false
          : null
      )
    )

    // The workspace uploads: gfs.write and the store's caller root, as TaskExecutor
    // wires them with its secret entries provider.
    for (const upload of [
      'clerum__gfs_create_file_from_workspace',
      'clerum__gfs_write_from_workspace',
    ]) {
      expect(tools[upload], upload).toEqual(
        contexts.map(context =>
          context.gfsDownloadStore &&
          (context.gfsScopes === 'write' || context.gfsScopes === 'read-write')
            ? false
            : null
        )
      )
    }

    expect(tools.cron_manage).toEqual(
      contexts.map(context => !(context.statelessLifecycle && !context.allowStatelessCronManage))
    )
    expect(tools.workflow_trigger).toEqual(
      contexts.map(context =>
        context.workflowTools && context.channelType !== 'email'
          ? context.channelType === 'rpc'
          : null
      )
    )
    expect(tools.memory_search).toEqual(contexts.map(() => false))
    expect(tools.clerum__gfs_write).toEqual(
      contexts.map(context =>
        context.gfsScopes === 'write' || context.gfsScopes === 'read-write' ? false : null
      )
    )
    // The brief's `get_capabilities`: chat registers it under its internal-tool name.
    expect(tools.get_capabilities).toBeUndefined()
    expect(tools.clerum__get_capabilities).toEqual(contexts.map(() => false))
    expect(tools.browser_open).toEqual(
      contexts.map(context => (context.desktopTools ? true : null))
    )
    expect(tools.shell_exec).toEqual(contexts.map(() => true))
    // The probe passed in every context, and the shell and file tools share one root.
    expect(tools.git_read).toEqual(contexts.map(() => true))
  })

  it('records that the git probe adds git_read alone, and whom git_read and the uploads follow', () => {
    expect(fixtures.gitProbeEffect).toEqual({ added: ['git_read'], removed: [], changed: [] })
    // approvalAlso: a Required shell_exec or file_read makes git_read ask, and a
    // Required file_read or inline write makes its upload ask (checked in the build).
    expect(fixtures.approvalAsks.follows).toEqual({
      clerum__gfs_create_file_from_workspace: ['clerum__gfs_create_file', 'file_read'],
      clerum__gfs_write_from_workspace: ['clerum__gfs_write', 'file_read'],
      git_read: ['file_read', 'shell_exec'],
    })
  })

  it('records what the GFS download store changes, and what turns its delivery off', () => {
    const delta = (change: Partial<ToolDelta> = {}): ToolDelta => ({
      added: [],
      removed: [],
      changed: [],
      ...change,
    })
    const download = ['clerum__gfs_download']
    const uploads = ['clerum__gfs_create_file_from_workspace', 'clerum__gfs_write_from_workspace']
    const fileTools = ['file_read', 'file_write']
    // The store adds the download tool with gfs.read and the two uploads with
    // gfs.write, and changes nothing else.
    expect(fixtures.storeEffect.store).toEqual({
      none: delta(),
      read: delta({ added: download }),
      write: delta({ added: uploads }),
      'read-write': delta({ added: [...download, ...uploads].sort() }),
    })
    // Delivery off takes the download tool only: the uploads read the caller
    // root, not the store, and do not depend on shell_exec.
    const loseDownload = {
      none: delta(),
      read: delta({ removed: download }),
      write: delta(),
      'read-write': delta({ removed: download }),
    }
    expect(fixtures.storeEffect.flips).toEqual({
      storeUnavailable: loseDownload,
      shellExecSkipped: loseDownload,
      // Without a caller root the file tools and the uploads are not registered
      // either. git_read reads the file tools' root, so it goes with them.
      noCallerRoot: {
        none: delta({ removed: [...fileTools, 'git_read'] }),
        read: delta({ removed: [...download, ...fileTools, 'git_read'] }),
        write: delta({ removed: [...uploads, ...fileTools, 'git_read'].sort() }),
        'read-write': delta({
          removed: [...download, ...uploads, ...fileTools, 'git_read'].sort(),
        }),
      },
    })
  })

  it('answers the same without the store, under designated approvers and for an unlisted sender', () => {
    // The policy tells the two senders apart: only the listed one may raise on telegram.
    expect(fixtures.senderCaps).toEqual({ listed: 'allow_all', unlisted: 'manual' })
    expect(fixtures.asksVariants.map(check => check.variant)).toEqual([
      'no GFS download store',
      'designated approvers, sender listed',
      'designated approvers, sender not listed',
    ])
    for (const check of fixtures.asksVariants) {
      expect(check.compared, check.variant).toBeGreaterThan(0)
      expect(check.differences, check.variant).toEqual([])
    }
  })

  it('answers the asks spot checks', () => {
    // Adapter-served tools never ask by default; an explicit Required asks below allow_all.
    expect(asksAt('clerum__gfs_write')).toBe(false)
    expect(asksAt('clerum__gfs_write', { override: 'true' })).toBe(true)
    expect(asksAt('clerum__gfs_write', { override: 'true', effectiveMode: 'allow_all' })).toBe(
      false
    )
    // The registered download tool, not an unregistered `__` name, which would always ask.
    expect(asksAt('clerum__gfs_download')).toBe(false)
    expect(asksAt('clerum__gfs_download', { override: 'true' })).toBe(true)
    // The uploads ask only when Required, as the inline write does.
    for (const upload of [
      'clerum__gfs_create_file_from_workspace',
      'clerum__gfs_write_from_workspace',
    ]) {
      expect(asksAt(upload), upload).toBe(false)
      expect(asksAt(upload, { override: 'true' }), upload).toBe(true)
      expect(asksAt(upload, { override: 'true', effectiveMode: 'allow_all' }), upload).toBe(false)
    }

    // Shell: manual asks, allow_all runs, auto asks only when no judge can classify it.
    expect(asksAt('shell_exec')).toBe(true)
    expect(asksAt('shell_exec', { effectiveMode: 'allow_all' })).toBe(false)
    expect(asksAt('shell_exec', { effectiveMode: 'auto', judge: 'true' })).toBe(false)
    expect(asksAt('shell_exec', { effectiveMode: 'auto', judge: 'false' })).toBe(true)
    expect(asksAt('shell_exec', { effectiveMode: 'auto', override: 'true' })).toBe(true)

    // http_request runs in auto unless it is explicitly Required.
    expect(asksAt('http_request', { effectiveMode: 'auto' })).toBe(false)
    expect(asksAt('http_request', { effectiveMode: 'auto', override: 'true' })).toBe(true)

    // Outside Telegram, Slack and Teams, cron_manage takes the manual column in every mode.
    expect(asksAt('cron_manage', { effectiveMode: 'allow_all' })).toBe(true)
    expect(asksAt('cron_manage', { effectiveMode: 'allow_all', override: 'false' })).toBe(false)
    // Telegram, Slack and Teams at allow_all have no approval step: nothing asks there,
    // an explicit Required included, while below allow_all they ask as rpc does.
    for (const channelType of ['telegram', 'slack', 'teams']) {
      for (const tool of ['cron_manage', 'shell_exec', MCP_TOOL_PROBE]) {
        expect(asksAt(tool, { channelType, effectiveMode: 'allow_all', override: 'true' })).toBe(
          false
        )
      }
      expect(asksAt('cron_manage', { channelType, effectiveMode: 'allow_all' })).toBe(false)
      expect(asksAt('cron_manage', { channelType })).toBe(true)
      expect(asksAt('shell_exec', { channelType, override: 'true' })).toBe(true)
    }
    // Email is not one of them: there cron_manage still asks at allow_all.
    expect(asksAt('cron_manage', { channelType: 'email', effectiveMode: 'allow_all' })).toBe(true)
    // Stateless, cron allowed: create and enable always ask, but Skip lets list,
    // delete and trigger run, so not every call asks.
    const statelessAllowed = { stateless: 'true', allowStatelessCron: 'true' }
    expect(asksAt('cron_manage', statelessAllowed)).toBe(true)
    expect(asksAt('cron_manage', { ...statelessAllowed, override: 'false' })).toBe(false)
    // Stateless, cron forbidden: the tool never asks unless it is explicitly Required.
    expect(asksAt('cron_manage', { stateless: 'true' })).toBe(false)
    expect(asksAt('cron_manage', { stateless: 'true', override: 'true' })).toBe(true)

    // Cron-fired tasks: no gate on a Host that is not stateless; on a stateless
    // Host only cron_manage create and enable are gated.
    expect(asksAt('shell_exec', { cronFired: 'true' })).toBe(false)
    expect(asksAt('shell_exec', { cronFired: 'true', ...statelessAllowed })).toBe(false)
    expect(asksAt('cron_manage', { cronFired: 'true', ...statelessAllowed })).toBe(false)

    // git_read: manual asks; in auto only a content call asks, so the row
    // (every call) asks only when Required; Skip never asks.
    expect(asksAt('git_read')).toBe(true)
    expect(asksAt('git_read', { effectiveMode: 'auto' })).toBe(false)
    expect(asksAt('git_read', { effectiveMode: 'auto', override: 'true' })).toBe(true)
    expect(asksAt('git_read', { override: 'false' })).toBe(false)
    expect(asksAt('git_read', { effectiveMode: 'allow_all', override: 'true' })).toBe(false)
    expect(
      fixtures.gitReadCalls.content[keyOfContext(baseContext({ effectiveMode: 'auto' }))]
    ).toBe(true)
    expect(fixtures.gitReadCalls.names[keyOfContext(baseContext({ effectiveMode: 'auto' }))]).toBe(
      false
    )

    // workflow_trigger asks from Desktop, not from Telegram, Slack or Teams.
    expect(asksAt('workflow_trigger')).toBe(true)
    expect(asksAt('workflow_trigger', { channelType: 'telegram' })).toBe(false)

    // A server__tool name asks below allow_all whatever its override; a custom
    // name asks only when Required.
    expect(asksAt(MCP_TOOL_PROBE, { override: 'false' })).toBe(true)
    expect(asksAt(MCP_TOOL_PROBE, { effectiveMode: 'allow_all' })).toBe(false)
    expect(asksAt(CUSTOM_TOOL_PROBE)).toBe(false)
    expect(asksAt(CUSTOM_TOOL_PROBE, { override: 'true' })).toBe(true)
  })

  it('drops the cron_manage row whenever an override change lets one of its actions run', () => {
    const actions = fixtures.cronManageActions
    expect(Object.keys(actions).sort()).toEqual([
      'create',
      'delete',
      'disable',
      'enable',
      'get',
      'list',
      'trigger',
    ])
    for (const [action, byKey] of Object.entries(actions)) {
      expect(Object.keys(byKey), action).toHaveLength(720)
    }
    const keyOf = (context: AsksContext) => KEY_VALUES.map(([field]) => context[field]).join('|')
    const overrides = KEY_VALUES[1][1]
    let freed = 0
    for (const context of everyAsksContext().filter(each => each.override === 'absent')) {
      for (const from of overrides) {
        for (const to of overrides) {
          const before = { ...context, override: from }
          const after = { ...context, override: to }
          const letsOneRun = Object.values(actions).some(
            byKey => byKey[keyOf(before)] && !byKey[keyOf(after)]
          )
          if (from === to || !letsOneRun) continue
          freed += 1
          expect(entryAt('cron_manage', before), keyOf(before)).toBe(true)
          expect(entryAt('cron_manage', after), keyOf(after)).toBe(false)
        }
      }
    }
    // Some override changes do let an action run, so the check above is not empty.
    expect(freed).toBeGreaterThan(0)
  })

  it('loses no git_read call loosening that a ceiling counts, though the row is every call', () => {
    // In auto, Default to Skip lets the content call run while the row (every
    // call asks) is false both before and after. The oracle still sees it:
    // the row loosens in manual in the same context, which every ceiling counts.
    const calls = fixtures.gitReadCalls
    expect(Object.keys(calls).sort()).toEqual(['content', 'names'])
    for (const [call, byKey] of Object.entries(calls)) {
      expect(Object.keys(byKey), call).toHaveLength(720)
    }
    const overrides = KEY_VALUES[1][1]
    let freed = 0
    let freedOnlyInManual = 0
    for (const context of everyAsksContext().filter(each => each.override === 'absent')) {
      for (const from of overrides) {
        for (const to of overrides) {
          if (from === to) continue
          const before = { ...context, override: from }
          const after = { ...context, override: to }
          const letsOneRun = Object.values(calls).some(
            byKey => byKey[keyOfContext(before)] && !byKey[keyOfContext(after)]
          )
          if (!letsOneRun) continue
          freed += 1
          const rowLoosens = (mode: string) =>
            entryAt('git_read', { ...before, effectiveMode: mode }) &&
            !entryAt('git_read', { ...after, effectiveMode: mode })
          const here = rowLoosens(context.effectiveMode)
          if (!here) freedOnlyInManual += 1
          expect(here || rowLoosens('manual'), keyOfContext(before)).toBe(true)
        }
      }
    }
    expect(freed).toBeGreaterThan(0)
    // Partner: the manual fallback is needed, so the check is not the row's own.
    expect(freedOnlyInManual).toBeGreaterThan(0)
  })

  it('finds exactly one asks entry for every tool in every context', () => {
    const { keys, asks } = fixtures.approvalAsks
    expect(keys).toEqual(KEY_VALUES.map(([field]) => field))
    expect(Object.keys(asks).sort()).toEqual(
      [...Object.keys(fixtures.toolApproval.tools), CUSTOM_TOOL_PROBE, MCP_TOOL_PROBE].sort()
    )
    const contexts = everyAsksContext()
    expect(contexts).toHaveLength(720)
    for (const tool of Object.keys(asks)) {
      const unmatched = contexts.filter(
        context => matchingEntries(fixtures, tool, context).length !== 1
      )
      expect(unmatched, `${tool}: contexts without exactly one entry`).toEqual([])
    }
  })

  it('leaves the environment as it found it', () => {
    expect({ ...process.env }).toEqual(envBefore)
  })
})

describe('mcp-host-approval-reach.json', () => {
  const produced = buildApprovalReachFixture()

  /** The mode of the one row with these inputs. */
  function modeAt(inputs: Partial<ReachRow>): string {
    const rows = produced.rows.filter(row =>
      Object.entries(inputs).every(([field, value]) => row[field as keyof ReachRow] === value)
    )
    expect(rows, JSON.stringify(inputs)).toHaveLength(1)
    return rows[0].mode
  }

  it('has 1800 rows, one per input combination', () => {
    expect(produced.rows).toHaveLength(4 * 3 * 5 * 3 * 2 * 5)
    const keys = produced.rows.map(row =>
      [row.ceiling, row.channelSwitch, row.policy, row.enabled, row.owner, row.channelType].join(
        '|'
      )
    )
    expect(new Set(keys).size).toBe(1800)
  })

  it('equals what mcp-host computes, as committed', () => {
    pin(REACH_FILE, produced, serializeReach)
  })

  it('keeps the file under 768 KiB', () => {
    const commit = '0'.repeat(40)
    const bytes = Buffer.byteLength(
      serializeReach({ ...produced, _source: { commit, ...produced._source } })
    )
    expect(bytes).toBeLessThan(REACH_SIZE_BUDGET_BYTES)
  })

  it('records the modes the spec names', () => {
    const telegram: Partial<ReachRow> = {
      channelType: 'telegram',
      policy: 'designated_approvers',
      enabled: 'absent',
      channelSwitch: 'absent',
      ceiling: 'auto',
    }
    expect(modeAt({ ...telegram, owner: 'listed' })).toBe('auto')
    expect(modeAt({ ...telegram, owner: 'not_listed' })).toBe('manual')
    expect(modeAt({ ...telegram, owner: 'listed', enabled: 'off' })).toBe('manual')
    expect(
      modeAt({
        channelType: 'email',
        channelSwitch: 'absent',
        policy: 'channel_users',
        ceiling: 'allow_all',
        enabled: 'absent',
        owner: 'listed',
      })
    ).toBe('manual')
    expect(
      modeAt({
        channelType: 'email',
        channelSwitch: 'on',
        policy: 'channel_users',
        ceiling: 'allow_all',
        enabled: 'absent',
        owner: 'listed',
      })
    ).toBe('allow_all')
    expect(
      modeAt({
        channelType: 'rpc',
        policy: 'cli_only',
        ceiling: 'auto',
        channelSwitch: 'absent',
        enabled: 'absent',
        owner: 'listed',
      })
    ).toBe('auto')
    expect(
      modeAt({
        channelType: 'slack',
        policy: 'unknown',
        ceiling: 'allow_all',
        channelSwitch: 'absent',
        enabled: 'absent',
        owner: 'listed',
      })
    ).toBe('manual')
    expect(
      modeAt({
        channelType: 'teams',
        policy: 'unset',
        ceiling: 'absent',
        channelSwitch: 'absent',
        enabled: 'absent',
        owner: 'listed',
      })
    ).toBe('allow_all')
    expect(
      modeAt({
        channelType: 'slack',
        policy: 'cli_only',
        ceiling: 'allow_all',
        channelSwitch: 'on',
        enabled: 'absent',
        owner: 'listed',
      })
    ).toBe('manual')
    expect(
      modeAt({
        channelType: 'telegram',
        policy: 'channel_users',
        ceiling: 'manual',
        channelSwitch: 'on',
        enabled: 'on',
        owner: 'listed',
      })
    ).toBe('manual')
  })
})
