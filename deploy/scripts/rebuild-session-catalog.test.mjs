import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// Runs rebuild-session-catalog.sh against a fake kubectl that answers from a
// canned fixture and records every call. The result annotation each Host
// reports is scripted per read; `{N}` stands for the nonce this run wrote,
// which the fake learns from the annotate call. All names are synthetic.

const SCRIPT = fileURLToPath(new URL('./rebuild-session-catalog.sh', import.meta.url))
const CONTEXT = 'test-context'
// The annotation names and the result values come from the contract control-api
// writes them with, so a format change there reaches these cases.
const {
  REBUILD_REQUEST_ANNOTATION: REQUEST,
  REBUILD_RESULT_ANNOTATION: RESULT,
  formatRebuildResultAnnotation,
} = createRequire(import.meta.url)('../../packages/session-catalog-contract/index.cjs')
// The contract rejects '{N}', so this run's results are formatted with a valid
// stand-in and the placeholder put back.
const RUN_NONCE_STAND_IN = 'this-run-nonce'
const result = (nonce, status, rowCount, error) => {
  const value = formatRebuildResultAnnotation({
    nonce: nonce === '{N}' ? RUN_NONCE_STAND_IN : nonce,
    status,
    rowCount,
    error,
  })
  return nonce === '{N}' ? `{N}${value.slice(RUN_NONCE_STAND_IN.length)}` : value
}

const FAKE_KUBECTL = `#!/usr/bin/env node
const fs = require('fs')
const fx = JSON.parse(fs.readFileSync(process.env.FAKE_KUBECTL_FIXTURE, 'utf8'))
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_KUBECTL_LOG, JSON.stringify(args) + '\\n')
const out = (s, code = 0) => { process.stdout.write(typeof s === 'string' ? s : JSON.stringify(s)); process.exit(code) }
if (args[0] !== '--context=' + fx.context) { process.stderr.write('missing --context'); process.exit(97) }
const rest = args.slice(1).join(' ')
const statePath = process.env.FAKE_KUBECTL_LOG + '.state.json'
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : { nonces: {}, reads: {} }
const save = () => fs.writeFileSync(statePath, JSON.stringify(state))
let m = rest.match(/^get deployment (\\S+) -n (\\S+) -o json$/)
if (m) {
  if (!fx.hcc) out('', 1)
  out(fx.hcc)
}
// The result annotation a Host shows on its next read (one step per read).
const read = name => {
  const seq = (fx.results || {})[name] || []
  const n = state.reads[name] || 0
  state.reads[name] = n + 1
  const nonce = state.nonces[name] || ''
  const step = seq.length === 0 ? {} : seq[Math.min(n, seq.length - 1)]
  const annotations = {}
  for (const [k, v] of Object.entries(step)) annotations[k] = v.split('{N}').join(nonce)
  return { metadata: { name, annotations } }
}
const readFails = () => fx.readFails && Object.keys(state.nonces).length > 0
// Per-read scripted errors after the requests: readErrors[host][n] or listErrors[n]
// is 'notfound', 'forbidden' or null (a normal read).
const fail = kind => {
  if (kind === 'notfound') { process.stderr.write('Error from server (NotFound): hosts.clerum.io "x" not found'); process.exit(1) }
  if (kind === 'forbidden') { process.stderr.write('Error from server (Forbidden): fixture denied'); process.exit(1) }
}
const scripted = (seq, n) => (seq && seq.length > 0 ? seq[Math.min(n, seq.length - 1)] : null)
m = rest.match(/^get hosts\\.clerum\\.io -n (\\S+) -o json$/)
if (m) {
  if (readFails()) { process.stderr.write('Error from server (Forbidden): fixture denied'); process.exit(1) }
  const names = fx.hosts[m[1]] || []
  if (Object.keys(state.nonces).length > 0) {
    const n = state.lists || 0
    state.lists = n + 1
    save()
    fail(scripted(fx.listErrors, n))
  }
  // Before the requests: the --all inventory. After: one read per round.
  const items = Object.keys(state.nonces).length === 0 ? names.map(name => ({ metadata: { name } })) : names.map(read)
  save()
  out({ items })
}
m = rest.match(/^annotate hosts\\.clerum\\.io\\/(\\S+) -n (\\S+) ${REQUEST.replace(/[./]/g, '\\$&')}=(\\S+) --overwrite$/)
if (m) {
  if ((fx.annotateFails || []).includes(m[1])) out('', 1)
  state.nonces[m[1]] = m[3]
  save()
  out('host.clerum.io/' + m[1] + ' annotated\\n')
}
m = rest.match(/^get hosts\\.clerum\\.io\\/(\\S+) -n (\\S+) -o json$/)
if (m) {
  if (readFails()) { process.stderr.write('Error from server (Forbidden): fixture denied'); process.exit(1) }
  const errs = (fx.readErrors || {})[m[1]]
  if (errs) {
    state.errReads = state.errReads || {}
    const n = state.errReads[m[1]] || 0
    state.errReads[m[1]] = n + 1
    save()
    fail(scripted(errs, n))
  }
  const host = read(m[1])
  save()
  out(host)
}
process.stderr.write('fake kubectl: unexpected call: ' + rest)
process.exit(98)
`

function hcc(env = []) {
  return {
    spec: {
      template: {
        spec: { containers: [{ name: 'host-context-controller', env }] },
      },
    },
  }
}

// Every external command the script and the fake kubectl run, except jq. A
// PATH made only of these is a host without jq, whatever the machine has.
const TOOLS_BUT_JQ = ['bash', 'node', 'mktemp', 'rm', 'date', 'openssl', 'awk', 'grep', 'head', 'sleep', 'cat']

function linkTools(dir, tools) {
  for (const tool of tools) {
    const found = spawnSync('bash', ['-c', 'command -v "$1"', '_', tool], { encoding: 'utf8' })
    assert.equal(found.status, 0, `${tool} is needed to run this test`)
    symlinkSync(found.stdout.trim(), path.join(dir, tool))
  }
}

// options.bin: extra executables for the fake bin dir, by name.
// options.onlyTools: PATH is the fake bin dir plus links to these tools only.
function run(args, fixture, extraEnv = {}, options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rebuild-session-catalog-'))
  try {
    const bin = path.join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(path.join(bin, 'kubectl'), FAKE_KUBECTL)
    chmodSync(path.join(bin, 'kubectl'), 0o755)
    for (const [name, body] of Object.entries(options.bin || {})) {
      writeFileSync(path.join(bin, name), body)
      chmodSync(path.join(bin, name), 0o755)
    }
    let searchPath = `${bin}:${process.env.PATH}`
    if (options.onlyTools) {
      const tools = path.join(dir, 'tools')
      mkdirSync(tools)
      linkTools(tools, options.onlyTools)
      searchPath = `${bin}:${tools}`
    }
    const fixturePath = path.join(dir, 'fixture.json')
    writeFileSync(fixturePath, JSON.stringify({ context: CONTEXT, hosts: {}, ...fixture }))
    const logPath = path.join(dir, 'kubectl.log')
    writeFileSync(logPath, '')
    const result = spawnSync(process.env.TEST_BASH || 'bash', [SCRIPT, ...args], {
      encoding: 'utf8',
      env: {
        PATH: searchPath,
        HOME: dir,
        CONTEXT,
        ALLOWED_CONTEXTS: `other-context,${CONTEXT}`,
        FAKE_KUBECTL_FIXTURE: fixturePath,
        FAKE_KUBECTL_LOG: logPath,
        REBUILD_SESSION_CATALOG_POLL_SECONDS: '0',
        ...extraEnv,
      },
    })
    const calls = readFileSync(logPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line))
    return { ...result, calls }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function annotations(calls) {
  return calls.filter(args => args[1] === 'annotate')
}

function nonceOf(calls) {
  const values = annotations(calls).map(args => args[5].split('=')[1])
  assert.ok(values.length > 0, 'no annotate call')
  assert.equal(new Set(values).size, 1, 'one nonce per run')
  assert.match(values[0], /^\d{12}-[0-9a-f]{8}$/)
  return values[0]
}

function row(stdout, host) {
  const line = stdout.split('\n').find(l => l.startsWith(host + ' '))
  assert.ok(line, `no row for ${host} in:\n${stdout}`)
  return line.trim().split(/\s+/)
}

test('every Host completed: exit 0 with the table, one shared nonce', () => {
  const r = run(['--host', 'agent-a', '--host', 'agent-b'], {
    hcc: hcc([]),
    results: {
      'agent-a': [{}, { [RESULT]: result('{N}', 'completed', 12, null) }],
      'agent-b': [{ [RESULT]: result('{N}', 'completed', 0, null) }],
    },
  })
  assert.equal(r.status, 0, r.stderr)
  nonceOf(r.calls)
  assert.deepEqual(row(r.stdout, 'agent-a').slice(0, 4), ['agent-a', 'completed', '12', '-'])
  assert.deepEqual(row(r.stdout, 'agent-b').slice(0, 4), ['agent-b', 'completed', '0', '-'])
  // Namespace defaulted to mcp-host (variable unset in HCC).
  assert.ok(annotations(r.calls).every(args => args[4] === 'mcp-host'))
})

test('a failed Host: exit 1', () => {
  const r = run(['--host', 'agent-a', '--host', 'agent-b'], {
    hcc: hcc([]),
    results: {
      'agent-a': [{ [RESULT]: result('{N}', 'completed', 3, null) }],
      'agent-b': [{ [RESULT]: result('{N}', 'failed', null, 'timeout') }],
    },
  })
  assert.equal(r.status, 1, r.stderr)
  assert.deepEqual(row(r.stdout, 'agent-b').slice(0, 4), ['agent-b', 'failed', '0', 'timeout'])
})

test('this run superseded (its own nonce): exit 1', () => {
  const r = run(['--host', 'agent-a'], {
    hcc: hcc([]),
    results: { 'agent-a': [{ [RESULT]: result('{N}', 'superseded', null, 'superseded') }] },
  })
  assert.equal(r.status, 1, r.stderr)
  assert.equal(row(r.stdout, 'agent-a')[1], 'superseded')
})

test('H30: an older nonce superseded, a manual nonce and a reverted request are ignored; timeout is exit 3', () => {
  const r = run(['--host', 'agent-a', '--timeout', '2s'], {
    hcc: hcc([]),
    results: {
      'agent-a': [
        { [RESULT]: result('261201000000-0000aaaa', 'superseded', null, 'superseded') },
        { [RESULT]: result('manual-rebuild-1', 'completed', 5, null) },
        { [RESULT]: result('manual-rebuild-1', 'completed', 5, null), [REQUEST]: '261201000000-0000aaaa' },
      ],
    },
  })
  assert.equal(r.status, 3, r.stderr)
  assert.equal(row(r.stdout, 'agent-a')[1], 'pending')
  assert.match(r.stderr, /Do NOT run the script again/)
  assert.match(r.stderr, /--no-wait/)
})

test('a later manual nonce does not end the wait; this run completing does', () => {
  const r = run(['--host', 'agent-a'], {
    hcc: hcc([]),
    results: {
      'agent-a': [
        { [RESULT]: result('zz-manual-later', 'superseded', null, 'superseded') },
        { [RESULT]: result('{N}', 'completed', 7, null) },
      ],
    },
  })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(row(r.stdout, 'agent-a').slice(0, 3), ['agent-a', 'completed', '7'])
})

test('M3: a result that lands after the timeout is not reported as success', () => {
  // The poll interval is longer than the timeout; the result shows on the
  // second read. Each sleep is logged and really waits.
  const startedAt = Date.now()
  const r = run(
    ['--host', 'agent-a', '--timeout', '1s'],
    {
      hcc: hcc([]),
      results: { 'agent-a': [{}, { [RESULT]: result('{N}', 'completed', 4, null) }] },
    },
    { REBUILD_SESSION_CATALOG_POLL_SECONDS: '3' },
    { bin: { sleep: '#!/bin/bash\necho "slept $1" >&2\nexec /bin/sleep "$1"\n' } }
  )
  const elapsedMs = Date.now() - startedAt
  const slept = [...r.stderr.matchAll(/^slept (\S+)$/gm)].map(m => Number(m[1]))
  assert.ok(slept.length > 0, r.stderr)
  assert.ok(slept.every(s => s <= 1), `slept past the 1s timeout: ${slept.join(', ')}`)
  // Read at the deadline, the result counts; past it, the run times out.
  // Either way the answer comes at the timeout, never a poll interval later.
  assert.ok(elapsedMs < 2_900, `answered after ${elapsedMs} ms with a 1s timeout`)
  if (r.status === 0) {
    assert.deepEqual(row(r.stdout, 'agent-a').slice(0, 3), ['agent-a', 'completed', '4'])
  } else {
    assert.equal(r.status, 3, r.stderr)
    assert.equal(row(r.stdout, 'agent-a')[1], 'pending')
  }
})

test('--all annotates every Host of the namespace read from HCC with one nonce', () => {
  const r = run(['--all'], {
    hcc: hcc([{ name: 'CONTEXT_MAPPER_HOST_NAMESPACE', value: 'hosts-ns' }]),
    hosts: { 'hosts-ns': ['agent-a', 'agent-b', 'agent-c'] },
    results: {
      'agent-a': [{ [RESULT]: result('{N}', 'completed', 1, null) }],
      'agent-b': [{ [RESULT]: result('{N}', 'completed', 2, null) }],
      'agent-c': [{ [RESULT]: result('{N}', 'completed', 3, null) }],
    },
  })
  assert.equal(r.status, 0, r.stderr)
  nonceOf(r.calls)
  assert.deepEqual(
    annotations(r.calls).map(args => [args[2], args[4]]),
    [
      ['hosts.clerum.io/agent-a', 'hosts-ns'],
      ['hosts.clerum.io/agent-b', 'hosts-ns'],
      ['hosts.clerum.io/agent-c', 'hosts-ns'],
    ]
  )
  // The wait reads the namespace with one list per round, never Host by Host.
  assert.ok(r.calls.every(args => !(args[1] === 'get' && String(args[2]).startsWith('hosts.clerum.io/'))))
  assert.ok(r.calls.filter(args => args[1] === 'get' && args[2] === 'hosts.clerum.io').length >= 2)
})

test('DU-6: a namespace set through valueFrom is an error; --namespace skips reading HCC', () => {
  const fromSecret = run(['--host', 'agent-a', '--timeout', '2s'], {
    hcc: hcc([{ name: 'CONTEXT_MAPPER_HOST_NAMESPACE', valueFrom: { configMapKeyRef: {} } }]),
  })
  assert.equal(fromSecret.status, 2)
  assert.match(fromSecret.stderr, /CONTEXT_MAPPER_HOST_NAMESPACE/)
  assert.deepEqual(annotations(fromSecret.calls), [])

  const explicit = run(['--host', 'agent-a', '--namespace', 'custom-ns'], {
    results: { 'agent-a': [{ [RESULT]: result('{N}', 'completed', 1, null) }] },
  })
  assert.equal(explicit.status, 0, explicit.stderr)
  assert.ok(explicit.calls.every(args => args[1] !== 'get' || args[2] !== 'deployment'))
  assert.equal(annotations(explicit.calls)[0][4], 'custom-ns')
})

test('--no-wait writes the requests and reads no result', () => {
  const r = run(['--host', 'agent-a', '--no-wait'], { hcc: hcc([]) })
  assert.equal(r.status, 0, r.stderr)
  nonceOf(r.calls)
  assert.ok(r.calls.every(args => !(args[1] === 'get' && String(args[2]).startsWith('hosts.clerum.io/'))))
  assert.match(r.stderr, /session-catalog-rebuild-result/)
})

test('usage errors exit 2 before any cluster call', () => {
  const cases = [
    [[]],
    [['--host', 'agent-a', '--all']],
    [['--host', 'Not_A_Host']],
    [['--host', 'agent-a', '--timeout', '5ms']],
    [['--host', 'agent-a', '--timeout', '0m']],
    [['--host', 'agent-a', '--bogus']],
    [['--host', 'agent-a'], { ALLOWED_CONTEXTS: 'other-context' }],
    [['--host', 'agent-a'], { CONTEXT: '' }],
    // A flag in a kubectl argument would escape the context allowlist.
    [['--host', 'agent-a', '--hcc-namespace', '--context=prod-context', '--no-wait']],
    [['--host', 'agent-a', '--hcc-deployment', '--context=prod-context', '--no-wait']],
    // grep matches line by line: a value with a newline must fail as a whole.
    [['--host', 'agent-a\n--context=prod-context', '--no-wait']],
    [['--host', 'agent-a', '--namespace', 'hosts-ns\n--context=prod-context', '--no-wait']],
    [['--host', 'agent-a', '--hcc-namespace', 'clerum\n--context=prod-context', '--no-wait']],
    [['--host', 'agent-a', '--timeout', '5m\n0']],
  ]
  for (const [args, env] of cases) {
    const r = run(args, { hcc: hcc([]) }, env)
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`)
    assert.deepEqual(r.calls, [], args.join(' '))
  }
})

test('a failed annotate stops with exit 2', () => {
  const r = run(['--host', 'agent-a', '--host', 'agent-b'], {
    hcc: hcc([]),
    annotateFails: ['agent-b'],
  })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /could not annotate Host agent-b/)
})

test('a Host read that keeps failing shows the kubectl error and exits 2', () => {
  const r = run(['--host', 'agent-a', '--timeout', '30s'], { hcc: hcc([]), readFails: true })
  assert.equal(r.status, 2, r.stderr)
  assert.match(r.stderr, /Forbidden\): fixture denied/)
  assert.match(r.stderr, /keep failing to read/)
  assert.match(r.stderr, /Do NOT run the script again/)
  assert.equal(row(r.stdout, 'agent-a')[1], 'pending')
  assert.equal(r.calls.filter(args => args[1] === 'get' && String(args[2]).startsWith('hosts.clerum.io/')).length, 3)
})

test('M1: a Host deleted after the request stays pending; the others are read and the table printed', () => {
  const r = run(['--host', 'gone', '--host', 'agent-ok', '--timeout', '2s'], {
    hcc: hcc([]),
    readErrors: { gone: ['notfound'] },
    results: { 'agent-ok': [{ [RESULT]: result('{N}', 'completed', 4, null) }] },
  })
  assert.equal(r.status, 3, r.stderr)
  assert.equal(row(r.stdout, 'gone')[1], 'pending')
  assert.deepEqual(row(r.stdout, 'agent-ok').slice(0, 3), ['agent-ok', 'completed', '4'])
  assert.doesNotMatch(r.stderr, /keep failing to read/)
})

test('a good read resets the count of read failures', () => {
  const r = run(['--host', 'agent-a', '--timeout', '30s'], {
    hcc: hcc([]),
    readErrors: { 'agent-a': ['forbidden', 'forbidden', null, 'forbidden', 'forbidden', null] },
    results: { 'agent-a': [{}, { [RESULT]: result('{N}', 'completed', 2, null) }] },
  })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(row(r.stdout, 'agent-a')[1], 'completed')
})

test('--all: a list that keeps failing prints the table and exits 2 without inviting a rerun', () => {
  const r = run(['--all', '--timeout', '30s'], {
    hcc: hcc([]),
    hosts: { 'mcp-host': ['agent-a', 'agent-b'] },
    listErrors: ['forbidden'],
  })
  assert.equal(r.status, 2, r.stderr)
  assert.equal(row(r.stdout, 'agent-a')[1], 'pending')
  assert.equal(row(r.stdout, 'agent-b')[1], 'pending')
  assert.match(r.stderr, /Do NOT run the script again/)
})

test('M4: without jq the run stops with exit 2 before writing any request', () => {
  const r = run(
    ['--namespace', 'mcp-host', '--host', 'agent-a', '--timeout', '3s'],
    { results: { 'agent-a': [{ [RESULT]: result('{N}', 'completed', 1, null) }] } },
    {},
    { onlyTools: TOOLS_BUT_JQ }
  )
  assert.equal(r.status, 2, r.stderr)
  assert.match(r.stderr, /jq is required/)
  assert.equal(annotations(r.calls).length, 0)
})

test('M4: a jq that fails while reading results stops with exit 2, not a timeout', () => {
  const r = run(
    ['--namespace', 'mcp-host', '--host', 'agent-a', '--timeout', '3s'],
    { results: { 'agent-a': [{ [RESULT]: result('{N}', 'completed', 1, null) }] } },
    {},
    { bin: { jq: '#!/bin/sh\necho "jq: fixture parse error" >&2\nexit 5\n' } }
  )
  assert.equal(r.status, 2, r.stderr)
  assert.match(r.stderr, /cannot parse the Hosts read: jq: fixture parse error/)
  assert.match(r.stderr, /Do NOT run the script again/)
  assert.doesNotMatch(r.stderr, /timed out/)
  assert.equal(row(r.stdout, 'agent-a')[1], 'pending')
  // It stops at the first read instead of polling until the timeout.
  assert.equal(r.calls.filter(args => args[1] === 'get').length, 1)
})
