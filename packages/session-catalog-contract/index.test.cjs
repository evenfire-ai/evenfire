'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const c = require('./index.cjs')

const USER = '0b6c3f1e-8d2a-4f5b-9c7e-1a2b3c4d5e6f'
const TEAM = '11111111-2222-4333-8444-555555555555'
const HOST = 'agent-alpha'
const EPOCH = 'AbCdEfGhIjKlMnOp.7'
const NONCE = 'nonce-0001'

function session(overrides = {}) {
  return {
    userId: USER,
    hostRef: HOST,
    chatId: 'chat-1',
    title: 'Plan the launch',
    startedAtMs: 1_700_000_000_000,
    lastActivityAtMs: 1_700_000_500_123,
    turnCount: 3,
    messageCount: 7,
    state: 'idle',
    activeTaskId: null,
    pendingApproval: false,
    ...overrides,
  }
}

function upsert(overrides = {}, version = 1) {
  return c.serializeCatalogEvent({ kind: 'upsert', version, session: session(overrides) })
}

function withFields(event, fields) {
  return { ...event, fields: { ...event.fields, ...fields } }
}

function batch(events, hostEpoch = EPOCH) {
  return { hostEpoch, events }
}

// ─── module shape ──────────────────────────────────────────────────────────

test('runtime exports and index.d.ts declarations name the same set', () => {
  const dts = fs.readFileSync(path.join(__dirname, 'index.d.ts'), 'utf8')
  const declared = new Set(
    [...dts.matchAll(/^export declare (?:const|function) ([A-Za-z0-9_]+)/gm)].map((m) => m[1]),
  )
  assert.deepEqual([...declared].sort(), Object.keys(c).sort())
})

test('declared literal constants match the runtime values', () => {
  const dts = fs.readFileSync(path.join(__dirname, 'index.d.ts'), 'utf8')
  for (const m of dts.matchAll(/^export declare const ([A-Z0-9_]+): (-?\d+|'[^']*')$/gm)) {
    const literal = m[2].startsWith("'") ? m[2].slice(1, -1) : Number(m[2])
    assert.equal(c[m[1]], literal, m[1])
  }
  for (const name of ['REBUILD_STATUSES', 'REBUILD_TERMINAL_STATUSES', 'REBUILD_ERRORS']) {
    const block = new RegExp(`export declare const ${name}: readonly \\[([^\\]]*)\\]`).exec(dts)
    assert.ok(block, name)
    const literals = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
    assert.deepEqual(literals, [...c[name]], name)
  }
})

test('loading the module does not touch Buffer or node:crypto at top level', () => {
  const source = fs
    .readFileSync(path.join(__dirname, 'index.cjs'), 'utf8')
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n')
  assert.doesNotMatch(source, /\bBuffer\b/)
  const cryptoRequires = [...source.matchAll(/require\('node:crypto'\)/g)]
  assert.equal(cryptoRequires.length, 1)
  const topLevel = source.split('\n').filter((line) => /^\S.*require\(/.test(line))
  assert.deepEqual(topLevel, [])
})

// ─── session key ───────────────────────────────────────────────────────────

test('parseSessionKey parses from the left and keeps colons inside chatId', () => {
  assert.deepEqual(c.parseSessionKey(`${USER.toUpperCase()}:rpc:${HOST}:a:b::c`), {
    ok: true,
    userId: USER,
    hostRef: HOST,
    chatId: 'a:b::c',
  })
  assert.equal(c.parseSessionKey(`${USER}:rpc:${HOST}:`).ok, false)
  assert.equal(c.parseSessionKey(`${USER}:web:${HOST}:x`).ok, false)
  assert.equal(c.parseSessionKey(`not-a-uuid:rpc:${HOST}:x`).ok, false)
  assert.equal(c.parseSessionKey(`${USER}:rpc:Agent:x`).ok, false)
  assert.equal(c.parseSessionKey(`${USER}:rpc:-agent:x`).ok, false)
  assert.equal(c.parseSessionKey(`${USER}:rpc::x`).ok, false)
  assert.equal(c.parseSessionKey(42).ok, false)
})

test('hostRef length limit 253 / 254', () => {
  const at = 'a'.repeat(253)
  assert.equal(c.isValidHostRef(at), true)
  assert.equal(c.isValidHostRef(`${at}a`), false)
  assert.equal(c.parseSessionKey(`${USER}:rpc:${at}:x`).ok, true)
  assert.equal(c.parseSessionKey(`${USER}:rpc:${at}a:x`).ok, false)
})

test('sessionKey limit is 1024 code points', () => {
  // USER (36) + ':rpc:' (5) + hostRef + ':' (1) + chatId(256 emoji code points)
  const chatId = '😀'.repeat(256)
  const fixed = 36 + 5 + 1 + 256
  const hostAt = 'h'.repeat(Math.min(253, 1024 - fixed))
  assert.equal(fixed + hostAt.length <= 1024, true)
  assert.equal(c.parseSessionKey(`${USER}:rpc:${hostAt}:${chatId}`).ok, true)
  // Exceed 1024 with a hostRef that is itself valid: only the key-length rule can reject it.
  const tooLong = `${USER}:rpc:${'h'.repeat(253)}:${'x'.repeat(1024 - 36 - 5 - 253 - 1 + 1)}`
  assert.equal([...tooLong].length, 1025)
  assert.deepEqual(c.parseSessionKey(tooLong), { ok: false, reason: 'session_key_too_long' })
})

// ─── ingest events ─────────────────────────────────────────────────────────

test('serializeCatalogEvent -> validateCatalogEvent round trip (upsert)', () => {
  const event = upsert({ chatId: 'x:y' }, 5)
  assert.deepEqual(event, {
    version: 5,
    kind: 'upsert',
    sessionKey: `${USER}:rpc:${HOST}:x:y`,
    fields: {
      hostRef: HOST,
      userId: USER,
      chatId: 'x:y',
      title: 'Plan the launch',
      startedAt: 1_700_000_000_000,
      lastActivityAt: 1_700_000_500_123,
      turnCount: 3,
      messageCount: 7,
      state: 'idle',
      activeTaskId: null,
      pendingApproval: false,
    },
  })
  const parsed = c.validateCatalogEvent(JSON.parse(JSON.stringify(event)))
  assert.deepEqual(parsed, {
    ok: true,
    event: {
      version: 5,
      kind: 'upsert',
      sessionKey: event.sessionKey,
      userId: USER,
      hostRef: HOST,
      chatId: 'x:y',
      title: 'Plan the launch',
      startedAtMs: 1_700_000_000_000,
      lastActivityAtMs: 1_700_000_500_123,
      turnCount: 3,
      messageCount: 7,
      state: 'idle',
      activeTaskId: null,
      pendingApproval: false,
      pendingConnect: null,
      pendingConnectDropped: null,
      declared: { hostRef: HOST, userId: USER, chatId: 'x:y' },
    },
  })
})

test('serializeCatalogEvent omits a null title and accepts Date timestamps', () => {
  const event = upsert({ title: null, startedAtMs: new Date(5), lastActivityAtMs: new Date(6) })
  assert.equal('title' in event.fields, false)
  assert.equal(event.fields.startedAt, 5)
  const parsed = c.validateCatalogEvent(event)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.event.title, null)
})

test('delete round trip ignores everything but the tombstone fields', () => {
  const event = c.serializeCatalogEvent({
    kind: 'delete',
    version: 9,
    session: { userId: USER, hostRef: HOST, chatId: 'c', startedAtMs: 10, lastActivityAtMs: 20 },
  })
  assert.deepEqual(event.fields, { hostRef: HOST, userId: USER, chatId: 'c', startedAt: 10, lastActivityAt: 20 })
  const parsed = c.validateCatalogEvent({ ...event, fields: { ...event.fields, title: '', turnCount: -1 } })
  assert.equal(parsed.ok, true)
  assert.deepEqual(
    [parsed.event.kind, parsed.event.title, parsed.event.turnCount, parsed.event.messageCount, parsed.event.pendingApproval],
    ['delete', null, 0, 0, false],
  )
  assert.equal(c.validateCatalogEvent(withFields(event, { startedAt: undefined })).ok, false)
  assert.equal(c.validateCatalogEvent(withFields(event, { lastActivityAt: undefined })).ok, false)
})

test('upsert requires every non-optional field', () => {
  for (const key of ['startedAt', 'lastActivityAt', 'turnCount', 'messageCount', 'pendingApproval']) {
    const event = upsert()
    delete event.fields[key]
    assert.equal(c.validateCatalogEvent(event).ok, false, key)
  }
  const event = upsert()
  delete event.fields.state
  delete event.fields.activeTaskId
  const parsed = c.validateCatalogEvent(event)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.event.state, null)
  assert.equal(parsed.event.activeTaskId, null)
})

test('unknown keys in fields are ignored and never reach the parsed event', () => {
  const parsed = c.validateCatalogEvent(withFields(upsert(), { modeCeiling: 'auto', extra: { a: 1 } }))
  assert.equal(parsed.ok, true)
  assert.equal('modeCeiling' in parsed.event, false)
  assert.equal('extra' in parsed.event, false)
})

test('chatId limit: 256 / 257 code points (astral characters count once)', () => {
  assert.equal(c.validateCatalogEvent(upsert({ chatId: '😀'.repeat(256) })).ok, true)
  assert.deepEqual(c.validateCatalogEvent(upsert({ chatId: '😀'.repeat(257) })), {
    ok: false,
    reason: 'invalid_chat_id',
  })
  assert.equal(c.isValidChatId('a'.repeat(256)), true)
  assert.equal(c.isValidChatId('a'.repeat(257)), false)
  assert.equal(c.isValidChatId(''), false)
})

test('state 1..64 and activeTaskId 1..256 code points, null allowed, empty string invalid', () => {
  const limits = [
    ['state', c.MAX_STATE, 'invalid_state'],
    ['activeTaskId', c.MAX_ACTIVE_TASK_ID, 'invalid_active_task_id'],
  ]
  assert.deepEqual(
    limits.map(([, max]) => max),
    [64, 256],
  )
  for (const [field, max, reason] of limits) {
    for (const ok of [null, 'a', 'a'.repeat(max), '😀'.repeat(max)]) {
      assert.equal(c.validateCatalogEvent(upsert({ [field]: ok })).ok, true, `${field} ${String(ok).length}`)
    }
    for (const bad of ['', 'a'.repeat(max + 1), '😀'.repeat(max + 1)]) {
      assert.deepEqual(
        c.validateCatalogEvent(upsert({ [field]: bad })),
        { ok: false, reason },
        `${field} ${bad.length}`,
      )
    }
  }
})

test('title limit: 512 / 513 UTF-8 bytes, empty string invalid', () => {
  assert.equal(c.validateCatalogEvent(upsert({ title: 'a'.repeat(512) })).ok, true)
  assert.equal(c.validateCatalogEvent(upsert({ title: 'a'.repeat(513) })).ok, false)
  // 128 four-byte code points = 512 bytes; one more ASCII byte = 513.
  assert.equal(c.validateCatalogEvent(upsert({ title: '😀'.repeat(128) })).ok, true)
  assert.equal(c.validateCatalogEvent(upsert({ title: `${'😀'.repeat(128)}a` })).ok, false)
  assert.equal(c.validateCatalogEvent(withFields(upsert(), { title: '' })).reason, 'invalid_title')
  assert.equal(c.validateCatalogEvent(withFields(upsert(), { title: null })).reason, 'invalid_title')
})

test('strings reject NUL, control characters and lone surrogates', () => {
  for (const bad of ['a\u0000b', 'a\nb', 'a\tb', 'a\u007fb', 'a\u0085b', 'a\ud800b', 'a\udc00']) {
    assert.equal(c.validateCatalogEvent(upsert({ title: bad })).ok, false, JSON.stringify(bad))
    assert.equal(c.validateCatalogEvent(upsert({ chatId: bad })).ok, false, JSON.stringify(bad))
    assert.equal(c.validateCatalogEvent(upsert({ state: bad })).ok, false, JSON.stringify(bad))
    assert.equal(c.validateCatalogEvent(upsert({ activeTaskId: bad })).ok, false, JSON.stringify(bad))
  }
  assert.equal(c.validateCatalogEvent(upsert({ title: 'ok 😀 ñ' })).ok, true)
})

test('timestamps: integer ms within [MIN_MS, MAX_MS]', () => {
  assert.equal(c.MIN_MS, -210866803200000)
  assert.equal(new Date(c.MIN_MS).toISOString(), '-004713-11-24T00:00:00.000Z')
  for (const key of ['startedAt', 'lastActivityAt']) {
    assert.equal(c.validateCatalogEvent(withFields(upsert(), { [key]: c.MIN_MS })).ok, true)
    assert.equal(c.validateCatalogEvent(withFields(upsert(), { [key]: c.MAX_MS })).ok, true)
    assert.equal(c.validateCatalogEvent(withFields(upsert(), { [key]: c.MIN_MS - 1 })).ok, false)
    assert.equal(c.validateCatalogEvent(withFields(upsert(), { [key]: c.MAX_MS + 1 })).ok, false)
    assert.equal(c.validateCatalogEvent(withFields(upsert(), { [key]: -8.64e15 })).ok, false)
    assert.equal(c.validateCatalogEvent(withFields(upsert(), { [key]: 1.5 })).ok, false)
    assert.equal(c.validateCatalogEvent(withFields(upsert(), { [key]: '1' })).ok, false)
  }
})

test('counters: integers 0..2147483647', () => {
  for (const key of ['turnCount', 'messageCount']) {
    assert.equal(c.validateCatalogEvent(withFields(upsert(), { [key]: 0 })).ok, true)
    assert.equal(c.validateCatalogEvent(withFields(upsert(), { [key]: 2147483647 })).ok, true)
    assert.equal(c.validateCatalogEvent(withFields(upsert(), { [key]: 2147483648 })).ok, false)
    assert.equal(c.validateCatalogEvent(withFields(upsert(), { [key]: -1 })).ok, false)
    assert.equal(c.validateCatalogEvent(withFields(upsert(), { [key]: 1.5 })).ok, false)
  }
})

test('pendingApproval must be a JSON boolean, version a safe integer >= 1', () => {
  assert.equal(c.validateCatalogEvent(withFields(upsert(), { pendingApproval: 1 })).ok, false)
  assert.equal(c.validateCatalogEvent(withFields(upsert(), { pendingApproval: 'true' })).ok, false)
  assert.equal(c.validateCatalogEvent(withFields(upsert(), { pendingApproval: true })).ok, true)
  assert.equal(c.validateCatalogEvent(upsert({}, 0)).ok, false)
  assert.equal(c.validateCatalogEvent(upsert({}, 1)).ok, true)
  assert.equal(c.validateCatalogEvent(upsert({}, Number.MAX_SAFE_INTEGER)).ok, true)
  assert.equal(c.validateCatalogEvent(upsert({}, Number.MAX_SAFE_INTEGER + 1)).ok, false)
  assert.equal(c.validateCatalogEvent({ ...upsert(), kind: 'patch' }).reason, 'invalid_kind')
})

test('validateCatalogEvent captures exceptions as an invalid event', () => {
  const hostile = upsert({}, 2)
  Object.defineProperty(hostile.fields, 'turnCount', {
    enumerable: true,
    get() {
      throw new Error('boom')
    },
  })
  assert.deepEqual(c.validateCatalogEvent(hostile), { ok: false, reason: 'validation_exception' })
  const result = c.parseIngestBatch(batch([upsert({}, 1), hostile]))
  assert.equal(result.ok, false)
  assert.equal(result.eventIndex, 1)
})

test('checkEventBinding: host mismatch, declared-field mismatch, match', () => {
  const parsed = c.validateCatalogEvent(upsert()).event
  assert.deepEqual(c.checkEventBinding(parsed, HOST), { ok: true })
  assert.deepEqual(c.checkEventBinding(parsed, 'other-host'), { ok: false, code: 'host_binding_mismatch' })
  for (const [key, value] of [
    ['hostRef', 'other-host'],
    ['userId', TEAM],
    ['chatId', 'chat-2'],
  ]) {
    const p = c.validateCatalogEvent(withFields(upsert(), { [key]: value })).event
    assert.deepEqual(c.checkEventBinding(p, HOST), { ok: false, code: 'fields_mismatch' }, key)
  }
  const upper = c.validateCatalogEvent(withFields(upsert(), { userId: USER.toUpperCase() })).event
  assert.deepEqual(c.checkEventBinding(upper, HOST), { ok: true })
  const bare = upsert()
  delete bare.fields.hostRef
  delete bare.fields.userId
  delete bare.fields.chatId
  assert.deepEqual(c.checkEventBinding(c.validateCatalogEvent(bare).event, HOST), { ok: true })
  assert.equal(c.validateCatalogEvent(withFields(upsert(), { hostRef: 7 })).ok, false)
})

// ─── ingest batch ──────────────────────────────────────────────────────────

test('parseIngestBatch round trip and epoch decomposition', () => {
  const events = [upsert({ chatId: 'a' }, 1), upsert({ chatId: 'b' }, 2)]
  const result = c.parseIngestBatch(JSON.parse(JSON.stringify(batch(events))))
  assert.equal(result.ok, true)
  assert.deepEqual(
    { ...result.batch, events: result.batch.events.map((e) => [e.version, e.chatId]) },
    { hostEpoch: EPOCH, dbId: 'AbCdEfGhIjKlMnOp', epochSeq: '7', epochSeqNumber: 7, events: [[1, 'a'], [2, 'b']] },
  )
})

test('parseIngestBatch envelope failures carry no eventIndex', () => {
  const ok = [upsert({}, 1)]
  const cases = [
    [null, 'batch_not_object'],
    [[], 'batch_not_object'],
    [{ events: ok }, 'invalid_host_epoch'],
    [batch(ok, 'short.1'), 'invalid_host_epoch'],
    [batch(ok, 'AbCdEfGhIjKlMnOp.07'), 'invalid_host_epoch'],
    [batch(ok, 'AbCdEfGhIjKlMnOp.0'), 'invalid_host_epoch'],
    [batch(ok, 'AbCdEfGhIjKlMnOp.1234567890123456'), 'invalid_host_epoch'],
    [batch(ok, `${'a'.repeat(65)}.1`), 'invalid_host_epoch'],
    [{ hostEpoch: EPOCH, events: {} }, 'events_not_array'],
    [batch([]), 'events_empty'],
    [batch(Array.from({ length: 101 }, (_, i) => upsert({}, i + 1))), 'too_many_events'],
    [batch([upsert({ chatId: 'a' }, 2), upsert({ chatId: 'b' }, 2)]), 'versions_not_increasing'],
    [batch([upsert({ chatId: 'a' }, 3), upsert({ chatId: 'b' }, 2)]), 'versions_not_increasing'],
  ]
  for (const [raw, reason] of cases) {
    const result = c.parseIngestBatch(raw)
    assert.deepEqual(result, { ok: false, error: 'invalid_catalog_batch', reason }, reason)
    assert.equal('eventIndex' in result, false)
  }
})

test('a version below 1 is a per-event error with its index, never an ordering error', () => {
  for (const version of [0, -1]) {
    assert.deepEqual(
      c.parseIngestBatch(batch([upsert({}, version)])),
      { ok: false, error: 'invalid_catalog_batch', reason: 'invalid_version', eventIndex: 0 },
      `single event, version ${version}`,
    )
    assert.deepEqual(
      c.parseIngestBatch(batch([upsert({ chatId: 'a' }, 4), upsert({ chatId: 'b' }, version)])),
      { ok: false, error: 'invalid_catalog_batch', reason: 'invalid_version', eventIndex: 1 },
      `second event, version ${version}`,
    )
  }
  assert.equal(
    c.parseIngestBatch(batch([upsert({ chatId: 'a' }, 0), upsert({ chatId: 'b' }, 3), upsert({ chatId: 'c' }, 3)])).reason,
    'versions_not_increasing',
  )
})

test('parseIngestBatch epoch limits: dbId 16/64 chars and seq 15 digits', () => {
  const ok = [upsert({}, 1)]
  assert.equal(c.parseIngestBatch(batch(ok, `${'a'.repeat(16)}.1`)).ok, true)
  assert.equal(c.parseIngestBatch(batch(ok, `${'a'.repeat(15)}.1`)).ok, false)
  assert.equal(c.parseIngestBatch(batch(ok, `${'a'.repeat(64)}.1`)).ok, true)
  const max = c.parseIngestBatch(batch(ok, 'AbCdEfGhIjKlMnOp.999999999999999'))
  assert.equal(max.ok, true)
  assert.equal(max.batch.epochSeqNumber, 999999999999999)
})

test('parseIngestBatch accepts exactly 100 events', () => {
  const events = Array.from({ length: 100 }, (_, i) => upsert({ chatId: `c${i}` }, i + 1))
  assert.equal(c.parseIngestBatch(batch(events)).ok, true)
})

test('parseIngestBatch reports the index of the first invalid event', () => {
  const events = [upsert({}, 1), upsert({}, 2), withFields(upsert({}, 3), { title: '' }), withFields(upsert({}, 4), { turnCount: -1 })]
  assert.deepEqual(c.parseIngestBatch(batch(events)), {
    ok: false,
    error: 'invalid_catalog_batch',
    reason: 'invalid_title',
    eventIndex: 2,
  })
})

// ─── ingest responses ──────────────────────────────────────────────────────

test('ingest responses build -> parse round trip', () => {
  const ingest = c.buildIngestResponse({ appliedThroughVersion: 12, lastAppliedVersion: 0 })
  assert.deepEqual(c.parseIngestResponse(ingest), { ok: true, ...ingest })
  assert.throws(() => c.buildIngestResponse({ appliedThroughVersion: 0, lastAppliedVersion: 0 }), TypeError)

  const envelope = c.buildInvalidBatchError()
  assert.deepEqual(envelope, { error: 'invalid_catalog_batch' })
  assert.deepEqual(c.parseInvalidBatchError(envelope), { ok: true, error: 'invalid_catalog_batch' })
  const perEvent = c.buildInvalidBatchError({ eventIndex: 99, reason: 'fields_mismatch' })
  assert.deepEqual(c.parseInvalidBatchError(perEvent), { ok: true, ...perEvent })
  assert.throws(() => c.buildInvalidBatchError({ eventIndex: 100 }), TypeError)
  assert.throws(() => c.buildInvalidBatchError({ reason: 'title: secret' }), TypeError)

  const binding = c.buildBindingMismatchError(3)
  assert.deepEqual(binding, { error: 'host_binding_mismatch', eventIndex: 3 })
  assert.deepEqual(c.parseBindingMismatchError(binding), { ok: true, ...binding })

  const stale = c.buildStaleEpochError(999999999999999)
  assert.deepEqual(stale, { error: 'stale_epoch', currentEpochSeq: 999999999999999 })
  assert.deepEqual(c.parseStaleEpochError(stale), { ok: true, ...stale })
  assert.throws(() => c.buildStaleEpochError(0), TypeError)
  assert.equal(c.parseStaleEpochError({ error: 'stale_epoch', currentEpochSeq: '7' }).ok, false)
  assert.equal(c.parseBindingMismatchError(stale).ok, false)
})

test('eventIndex is bounded by its context: ingest batch by default, rebuild page on request', () => {
  const page = { maxItems: c.MAX_REBUILD_ROWS }
  const last = c.MAX_REBUILD_ROWS - 1

  // Default (ingest): unchanged, 0..MAX_INGEST_EVENTS-1 both ways.
  assert.throws(() => c.buildInvalidBatchError({ eventIndex: c.MAX_INGEST_EVENTS }), TypeError)
  assert.throws(() => c.buildBindingMismatchError(c.MAX_INGEST_EVENTS), TypeError)
  const rowError = { error: 'invalid_catalog_batch', eventIndex: 120 }
  const rowBinding = { error: 'host_binding_mismatch', eventIndex: 120 }
  assert.equal(c.parseInvalidBatchError(rowError).ok, false)
  assert.equal(c.parseBindingMismatchError(rowBinding).ok, false)

  // Rebuild page: 0..MAX_REBUILD_ROWS-1 both ways.
  const invalid = c.buildInvalidBatchError({ eventIndex: last, reason: 'invalid_title' }, page)
  assert.deepEqual(c.parseInvalidBatchError(JSON.parse(JSON.stringify(invalid)), page), {
    ok: true,
    error: 'invalid_catalog_batch',
    eventIndex: last,
    reason: 'invalid_title',
  })
  const binding = c.buildBindingMismatchError(last, page)
  assert.deepEqual(c.parseBindingMismatchError(binding, page), { ok: true, ...binding })
  assert.throws(() => c.buildInvalidBatchError({ eventIndex: c.MAX_REBUILD_ROWS }, page), TypeError)
  assert.throws(() => c.buildBindingMismatchError(c.MAX_REBUILD_ROWS, page), TypeError)
  assert.equal(c.parseInvalidBatchError({ ...rowError, eventIndex: c.MAX_REBUILD_ROWS }, page).ok, false)
  assert.equal(c.parseBindingMismatchError({ ...rowBinding, eventIndex: c.MAX_REBUILD_ROWS }, page).ok, false)

  // Any other bound is a programming error, not a third context.
  assert.throws(() => c.buildBindingMismatchError(0, { maxItems: 1000 }), TypeError)
  assert.throws(() => c.parseInvalidBatchError(rowError, { maxItems: 1000 }), TypeError)
})

test('a parsed batch error from the route builder matches the parser reason', () => {
  const result = c.parseIngestBatch(batch([withFields(upsert({}, 1), { title: '' })]))
  const body = c.buildInvalidBatchError({ eventIndex: result.eventIndex, reason: result.reason })
  assert.deepEqual(c.parseInvalidBatchError(JSON.parse(JSON.stringify(body))), {
    ok: true,
    error: 'invalid_catalog_batch',
    eventIndex: 0,
    reason: 'invalid_title',
  })
})

// ─── rebuild ───────────────────────────────────────────────────────────────

test('rebuild phases serialize -> parse round trip', () => {
  const start = c.serializeRebuildPhase({ phase: 'start', nonce: NONCE, hostEpoch: EPOCH, snapshotVersion: 0 })
  assert.deepEqual(c.parseRebuildPhase(JSON.parse(JSON.stringify(start))), {
    ok: true,
    phase: { ...start, dbId: 'AbCdEfGhIjKlMnOp', epochSeq: '7', epochSeqNumber: 7 },
  })

  const row = c.serializeCatalogRow(session({ chatId: 'r:1' }), 40)
  assert.deepEqual(Object.keys(row), ['version', 'sessionKey', 'fields'])
  const rows = c.serializeRebuildPhase({ phase: 'rows', nonce: NONCE, attempt: 1, pageSeq: 0, rows: [row] })
  const parsedRows = c.parseRebuildPhase(JSON.parse(JSON.stringify(rows)))
  assert.equal(parsedRows.ok, true)
  assert.equal(parsedRows.phase.rowError, null)
  assert.deepEqual(
    parsedRows.phase.rows.map((r) => [r.kind, r.version, r.chatId, r.title]),
    [['upsert', 40, 'r:1', 'Plan the launch']],
  )

  const end = c.serializeRebuildPhase({ phase: 'end', nonce: NONCE, attempt: 3, pageCount: 0 })
  assert.deepEqual(c.parseRebuildPhase(end), { ok: true, phase: end })
})

test('rebuild phase envelope limits', () => {
  const rowsOf = (n) => Array.from({ length: n }, (_, i) => c.serializeCatalogRow(session({ chatId: `c${i}` }), 1))
  assert.equal(c.parseRebuildPhase({ phase: 'rows', nonce: NONCE, attempt: 1, pageSeq: 0, rows: rowsOf(500) }).ok, true)
  assert.equal(c.parseRebuildPhase({ phase: 'rows', nonce: NONCE, attempt: 1, pageSeq: 0, rows: rowsOf(501) }).reason, 'too_many_rows')
  assert.equal(c.parseRebuildPhase({ phase: 'rows', nonce: NONCE, attempt: 1, pageSeq: 0, rows: [] }).ok, true)
  assert.equal(c.parseRebuildPhase({ phase: 'end', nonce: NONCE, attempt: 0, pageCount: 1 }).ok, false)
  assert.equal(c.parseRebuildPhase({ phase: 'end', nonce: NONCE, attempt: 4, pageCount: 1 }).ok, false)
  assert.equal(c.parseRebuildPhase({ phase: 'end', nonce: NONCE, attempt: 1, pageCount: 2147483647 }).ok, true)
  assert.equal(c.parseRebuildPhase({ phase: 'end', nonce: NONCE, attempt: 1, pageCount: 2147483648 }).ok, false)
  assert.equal(c.parseRebuildPhase({ phase: 'rows', nonce: NONCE, attempt: 1, pageSeq: -1, rows: [] }).ok, false)
  assert.equal(c.parseRebuildPhase({ phase: 'start', nonce: NONCE, hostEpoch: EPOCH, snapshotVersion: -1 }).ok, false)
  assert.equal(c.parseRebuildPhase({ phase: 'start', nonce: 'short', hostEpoch: EPOCH, snapshotVersion: 0 }).ok, false)
  assert.equal(c.parseRebuildPhase({ phase: 'start', nonce: 'a'.repeat(8), hostEpoch: EPOCH, snapshotVersion: 0 }).ok, true)
  assert.equal(c.parseRebuildPhase({ phase: 'start', nonce: 'a'.repeat(64), hostEpoch: EPOCH, snapshotVersion: 0 }).ok, true)
  assert.equal(c.parseRebuildPhase({ phase: 'start', nonce: 'a'.repeat(65), hostEpoch: EPOCH, snapshotVersion: 0 }).ok, false)
  assert.equal(c.parseRebuildPhase({ phase: 'start', nonce: 'Nonce-0001', hostEpoch: EPOCH, snapshotVersion: 0 }).ok, false)
  assert.equal(c.parseRebuildPhase({ phase: 'resume', nonce: NONCE }).reason, 'invalid_phase')
})

test('an invalid row keeps the envelope valid, reports rowIndex and empties rows', () => {
  const good = c.serializeCatalogRow(session(), 1)
  const bad = withFields(c.serializeCatalogRow(session({ chatId: 'z' }), 1), { title: '' })
  const result = c.parseRebuildPhase({ phase: 'rows', nonce: NONCE, attempt: 2, pageSeq: 4, rows: [good, bad] })
  assert.deepEqual(result, {
    ok: true,
    phase: {
      phase: 'rows',
      nonce: NONCE,
      attempt: 2,
      pageSeq: 4,
      rows: [],
      rowError: { rowIndex: 1, reason: 'invalid_title' },
    },
  })
  assert.throws(
    () => c.serializeRebuildPhase({ phase: 'rows', nonce: NONCE, attempt: 2, pageSeq: 4, rows: [good, bad] }),
    TypeError,
  )
  assert.throws(() => c.serializeRebuildPhase({ phase: 'end', nonce: NONCE, attempt: 9, pageCount: 0 }), TypeError)
})

test('rebuild responses build -> parse round trip', () => {
  const pairs = [
    [c.buildRebuildPoll({ nonce: NONCE, attempt: 0, currentEpoch: null }), c.parseRebuildPoll],
    [c.buildRebuildPoll({ nonce: NONCE, attempt: 3, currentEpoch: EPOCH }), c.parseRebuildPoll],
    [c.buildRebuildStartResponse({ attempt: 1 }), c.parseRebuildStartResponse],
    [c.buildRebuildEndResponse({ status: 'completed', rowCount: 12, error: null }), c.parseRebuildEndResponse],
    [c.buildRebuildEndResponse({ status: 'failed', rowCount: null, error: 'incomplete_pages' }), c.parseRebuildEndResponse],
    [c.buildRebuildNotActiveError({ status: 'superseded', rebuildError: 'superseded' }), c.parseRebuildNotActiveError],
    [c.buildRebuildNotActiveError({ status: 'running', rebuildError: null }), c.parseRebuildNotActiveError],
    [c.buildUnknownNonceError(), c.parseUnknownNonceError],
    [c.buildRebuildRegisterResponse({ status: 'pending', latest: { nonce: NONCE, status: 'pending' } }), c.parseRebuildRegisterResponse],
    [
      c.buildRebuildStatusResponse({
        nonce: NONCE,
        status: 'completed',
        attempt: 1,
        rowCount: 0,
        error: null,
        completedAt: '2026-12-01T10:11:12.345Z',
        needsRebuild: false,
      }),
      c.parseRebuildStatusResponse,
    ],
    [
      c.buildRebuildStatusResponse({
        nonce: NONCE,
        status: 'pending',
        attempt: 0,
        rowCount: null,
        error: null,
        completedAt: null,
        needsRebuild: true,
      }),
      c.parseRebuildStatusResponse,
    ],
  ]
  for (const [body, parse] of pairs) {
    assert.deepEqual(parse(JSON.parse(JSON.stringify(body))), { ok: true, ...body })
  }
  assert.deepEqual(c.buildRebuildNotActiveError({ status: 'failed', rebuildError: 'timeout' }), {
    error: 'rebuild_not_active',
    status: 'failed',
    rebuildError: 'timeout',
  })
})

test('rebuild response builders reject out-of-contract values', () => {
  assert.throws(() => c.buildRebuildPoll({ nonce: NONCE, attempt: 4, currentEpoch: null }), TypeError)
  assert.throws(() => c.buildRebuildPoll({ nonce: NONCE, attempt: 1, currentEpoch: 'x.1' }), TypeError)
  assert.throws(() => c.buildRebuildStartResponse({ attempt: 0 }), TypeError)
  assert.throws(() => c.buildRebuildEndResponse({ status: 'running', rowCount: null, error: null }), TypeError)
  assert.throws(() => c.buildRebuildEndResponse({ status: 'failed', rowCount: null, error: 'nope' }), TypeError)
  assert.throws(() => c.buildRebuildNotActiveError({ status: 'gone', rebuildError: null }), TypeError)
  const status = {
    nonce: NONCE,
    status: 'completed',
    attempt: 1,
    rowCount: 0,
    error: null,
    completedAt: '2026-12-01T10:11:12Z',
    needsRebuild: false,
  }
  assert.throws(() => c.buildRebuildStatusResponse(status), TypeError)
  assert.equal(c.parseRebuildStatusResponse({ ...status, completedAt: '2026-12-01T10:11:12.000Z', needsRebuild: 0 }).ok, false)
})

test('result annotation format <-> parse', () => {
  const value = c.formatRebuildResultAnnotation({ nonce: NONCE, status: 'completed', rowCount: 42, error: null })
  assert.equal(value, `${NONCE}:completed:42:-`)
  assert.deepEqual(c.parseRebuildResultAnnotation(value), {
    ok: true,
    nonce: NONCE,
    status: 'completed',
    rowCount: 42,
    error: null,
  })
  const superseded = c.formatRebuildResultAnnotation({ nonce: NONCE, status: 'superseded', rowCount: null, error: 'superseded' })
  assert.equal(superseded, `${NONCE}:superseded:0:superseded`)
  assert.deepEqual(c.parseRebuildResultAnnotation(superseded), {
    ok: true,
    nonce: NONCE,
    status: 'superseded',
    rowCount: 0,
    error: 'superseded',
  })
  for (const status of ['pending', 'running']) {
    assert.throws(() => c.formatRebuildResultAnnotation({ nonce: NONCE, status, rowCount: 0, error: null }), TypeError)
    assert.equal(c.parseRebuildResultAnnotation(`${NONCE}:${status}:0:-`).ok, false)
  }
  for (const bad of [`${NONCE}:completed:042:-`, `${NONCE}:completed:1:-:x`, `${NONCE}:failed:0:oops`, `${NONCE}:completed:2147483648:-`]) {
    assert.equal(c.parseRebuildResultAnnotation(bad).ok, false, bad)
  }
  assert.equal(c.parseRebuildResultAnnotation(`${NONCE}:completed:2147483647:-`).ok, true)
  assert.equal(c.REBUILD_RESULT_ANNOTATION, 'clerum.io/session-catalog-rebuild-result')
  assert.equal(c.REBUILD_REQUEST_ANNOTATION, 'clerum.io/session-catalog-rebuild')
})

// ─── read ──────────────────────────────────────────────────────────────────

function dbRow(overrides = {}) {
  return {
    hostRef: HOST,
    chatId: 'chat-1',
    title: 'Plan',
    lastActivityAt: new Date(1_700_000_000_123),
    turnCount: 1,
    messageCount: 2,
    state: null,
    activeTaskId: null,
    pendingApproval: true,
    ...overrides,
  }
}

const QUERY = { userId: USER, teamId: TEAM, agent: null }

test('buildSessionCatalogPage -> parseSessionCatalogPage round trip', () => {
  const rows = [
    dbRow({ chatId: 'a', activeTaskId: 'task-1', state: 'running' }),
    dbRow({ chatId: 'b', title: null, lastActivityAt: 1_699_999_999_000 }),
    dbRow({ chatId: 'c' }),
  ]
  const page = c.buildSessionCatalogPage(rows, { ...QUERY, limit: 2 })
  assert.deepEqual(page.items, [
    {
      agent: HOST,
      chatId: 'a',
      title: 'Plan',
      lastActivityAt: '2023-11-14T22:13:20.123Z',
      turnCount: 1,
      messageCount: 2,
      state: 'running',
      activeTaskId: 'task-1',
      pendingApproval: true,
    },
    {
      agent: HOST,
      chatId: 'b',
      lastActivityAt: '2023-11-14T22:13:19.000Z',
      turnCount: 1,
      messageCount: 2,
      state: null,
      pendingApproval: true,
    },
  ])
  assert.equal(typeof page.nextCursor, 'string')
  const wire = JSON.parse(JSON.stringify(page))
  assert.deepEqual(c.parseSessionCatalogPage(wire), { ok: true, items: page.items, nextCursor: page.nextCursor, dropped: 0 })
  // The cursor encodes the last included row, not the extra one.
  assert.deepEqual(c.decodeSessionCatalogCursor(page.nextCursor, QUERY), {
    ok: true,
    t: 1_699_999_999_000,
    h: HOST,
    c: 'b',
  })
})

test('buildSessionCatalogPage without an extra row has no nextCursor', () => {
  const page = c.buildSessionCatalogPage([dbRow()], { ...QUERY, limit: 1 })
  assert.equal('nextCursor' in page, false)
  assert.deepEqual(c.parseSessionCatalogPage(page), { ok: true, items: page.items, dropped: 0 })
  assert.deepEqual(c.buildSessionCatalogPage([], { ...QUERY, limit: 50 }), { items: [] })
  assert.throws(() => c.buildSessionCatalogPage([], { ...QUERY, limit: 0 }), TypeError)
  assert.throws(() => c.buildSessionCatalogPage([], { ...QUERY, limit: 101 }), TypeError)
  assert.doesNotThrow(() => c.buildSessionCatalogPage([], { ...QUERY, limit: 100 }))
})

test('extreme timestamps survive the item round trip', () => {
  for (const ms of [c.MIN_MS, c.MAX_MS, 0]) {
    const page = c.buildSessionCatalogPage([dbRow({ lastActivityAt: ms })], { ...QUERY, limit: 1 })
    const parsed = c.parseSessionCatalogPage(JSON.parse(JSON.stringify(page)))
    assert.equal(parsed.dropped, 0, String(ms))
    assert.equal(Date.parse(parsed.items[0].lastActivityAt), ms)
  }
})

test('read items carry the same state and activeTaskId limits as the ingest', () => {
  const row = (overrides) => c.buildSessionCatalogPage([dbRow(overrides)], { ...QUERY, limit: 1 })
  assert.doesNotThrow(() => row({ state: '😀'.repeat(64), activeTaskId: '😀'.repeat(256) }))
  assert.throws(() => row({ state: 'a'.repeat(65) }), TypeError)
  assert.throws(() => row({ state: '' }), TypeError)
  assert.throws(() => row({ activeTaskId: 'a'.repeat(257) }), TypeError)
  assert.throws(() => row({ activeTaskId: '' }), TypeError)

  const good = row({}).items[0]
  const raw = {
    items: [
      { ...good, state: 'a'.repeat(64), activeTaskId: 'a'.repeat(256) },
      { ...good, state: 'a'.repeat(65) },
      { ...good, state: '' },
      { ...good, activeTaskId: 'a'.repeat(257) },
      { ...good, activeTaskId: '' },
    ],
  }
  const parsed = c.parseSessionCatalogPage(raw)
  assert.equal(parsed.items.length, 1)
  assert.equal(parsed.dropped, 4)
})

test('parseSessionCatalogPage drops invalid items and rejects a bad envelope', () => {
  const good = c.buildSessionCatalogPage([dbRow()], { ...QUERY, limit: 1 }).items[0]
  const raw = {
    items: [
      good,
      { ...good, pendingApproval: { id: 'x' } },
      { ...good, lastActivityAt: '2023-11-14T22:13:20Z' },
      { ...good, title: '' },
      { ...good, agent: 'Bad_Agent' },
      { ...good, chatId: 'x'.repeat(257) },
      { ...good, state: undefined },
      null,
    ],
  }
  assert.deepEqual(c.parseSessionCatalogPage(raw), { ok: true, items: [good], dropped: 7 })
  assert.equal(c.parseSessionCatalogPage(null).ok, false)
  assert.equal(c.parseSessionCatalogPage({ items: {} }).ok, false)
  assert.equal(c.parseSessionCatalogPage({ items: [], nextCursor: '' }).ok, false)
  assert.equal(c.parseSessionCatalogPage({ items: [], nextCursor: 'a'.repeat(2048) }).ok, true)
  assert.equal(c.parseSessionCatalogPage({ items: [], nextCursor: 'a'.repeat(2049) }).ok, false)
  assert.equal(c.parseSessionCatalogPage({ items: [], nextCursor: 5 }).ok, false)
})

test('cursor: round trip, foreign query and malformed input are invalid_cursor', () => {
  const position = { t: 1_700_000_000_123, h: HOST, c: 'chat:with:colons 😀' }
  const cursor = c.encodeSessionCatalogCursor(position, QUERY)
  assert.match(cursor, /^[A-Za-z0-9_-]+$/)
  assert.deepEqual(c.decodeSessionCatalogCursor(cursor, QUERY), { ok: true, ...position })
  // A null and an absent teamId/agent are the same query.
  assert.deepEqual(c.decodeSessionCatalogCursor(cursor, { userId: USER, teamId: TEAM }), { ok: true, ...position })

  const invalid = { ok: false, error: 'invalid_cursor' }
  assert.deepEqual(c.decodeSessionCatalogCursor(cursor, { ...QUERY, agent: HOST }), invalid)
  assert.deepEqual(c.decodeSessionCatalogCursor(cursor, { ...QUERY, teamId: null }), invalid)
  assert.deepEqual(c.decodeSessionCatalogCursor(cursor, { ...QUERY, userId: TEAM }), invalid)

  const forge = (payload) => {
    const bytes = new TextEncoder().encode(JSON.stringify(payload))
    let binary = ''
    for (const b of bytes) binary += String.fromCharCode(b)
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  }
  const binary = atob(cursor.replace(/-/g, '+').replace(/_/g, '/'))
  const decoded = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0))))
  assert.equal(forge(decoded), cursor)
  for (const payload of [
    { ...decoded, v: 2 },
    { ...decoded, t: c.MAX_MS + 1 },
    { ...decoded, t: c.MIN_MS - 1 },
    { ...decoded, t: 1.5 },
    { ...decoded, h: 'Bad' },
    { ...decoded, c: '' },
    { ...decoded, c: 'x'.repeat(257) },
    { ...decoded, extra: 1 },
    [decoded],
  ]) {
    assert.deepEqual(c.decodeSessionCatalogCursor(forge(payload), QUERY), invalid, JSON.stringify(payload))
  }
  for (const raw of ['', 'a', '***', `${cursor}=`, 'a'.repeat(2049), 42, null]) {
    assert.deepEqual(c.decodeSessionCatalogCursor(raw, QUERY), invalid, String(raw))
  }
  // Non-canonical padding bits: same bytes, different spelling.
  const last = cursor[cursor.length - 1]
  if (cursor.length % 4 !== 0) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const tweaked = cursor.slice(0, -1) + alphabet[alphabet.indexOf(last) + 1]
    assert.deepEqual(c.decodeSessionCatalogCursor(tweaked, QUERY), invalid)
  }
})

test('worst-case cursor stays under MAX_CURSOR_LENGTH', () => {
  const cursor = c.encodeSessionCatalogCursor(
    { t: c.MIN_MS, h: 'a'.repeat(253), c: '😀'.repeat(256) },
    { userId: USER, teamId: TEAM, agent: 'a'.repeat(253) },
  )
  assert.ok(cursor.length <= c.MAX_CURSOR_LENGTH, String(cursor.length))
  const quotes = c.encodeSessionCatalogCursor({ t: 0, h: 'a'.repeat(253), c: '"'.repeat(256) }, QUERY)
  assert.ok(quotes.length <= c.MAX_CURSOR_LENGTH, String(quotes.length))
})

// ─── hide ──────────────────────────────────────────────────────────────────

test('isValidHiddenItem limits', () => {
  assert.equal(c.isValidHiddenItem({ agent: HOST, chatId: 'x' }), true)
  assert.equal(c.isValidHiddenItem({ agent: HOST, chatId: '😀'.repeat(256) }), true)
  assert.equal(c.isValidHiddenItem({ agent: HOST, chatId: '😀'.repeat(257) }), false)
  assert.equal(c.isValidHiddenItem({ agent: HOST, chatId: '' }), false)
  assert.equal(c.isValidHiddenItem({ agent: 'a'.repeat(253), chatId: 'x' }), true)
  assert.equal(c.isValidHiddenItem({ agent: 'a'.repeat(254), chatId: 'x' }), false)
  assert.equal(c.isValidHiddenItem({ agent: HOST, chatId: 'a\u0000' }), false)
  assert.equal(c.isValidHiddenItem({ agent: HOST }), false)
  assert.equal(c.isValidHiddenItem(null), false)
})

test('parseHideBatchRequest: 0 and 500 items ok, 501 or missing items rejected', () => {
  const item = { agent: HOST, chatId: 'x' }
  assert.deepEqual(c.parseHideBatchRequest({ items: [] }), { ok: true, items: [] })
  assert.equal(c.parseHideBatchRequest({ items: Array(500).fill(item) }).ok, true)
  assert.equal(c.parseHideBatchRequest({ items: Array(501).fill(item) }).ok, false)
  assert.equal(c.parseHideBatchRequest({}).ok, false)
  assert.equal(c.parseHideBatchRequest(null).ok, false)
  // Invalid items do not fail the batch: they are judged one by one by the route.
  assert.deepEqual(c.parseHideBatchRequest({ items: [item, 5] }), { ok: true, items: [item, 5] })
})

test('hide batch response build -> parse round trip', () => {
  const body = c.buildHideBatchResponse({ hidden: 2, rejected: [{ index: 1, code: 'invalid_item' }] })
  assert.deepEqual(body, { hidden: 2, rejected: [{ index: 1, code: 'invalid_item' }] })
  assert.deepEqual(c.parseHideBatchResponse(JSON.parse(JSON.stringify(body))), { ok: true, ...body })
  assert.throws(() => c.buildHideBatchResponse({ hidden: 0, rejected: [{ index: 0, code: 'other' }] }), TypeError)
  assert.throws(() => c.buildHideBatchResponse({ hidden: -1, rejected: [] }), TypeError)
  assert.equal(c.parseHideBatchResponse({ hidden: 0, rejected: [{ index: 500, code: 'invalid_item' }] }).ok, false)
})

test('hide batch response carries hidden_limit rejections', () => {
  assert.deepEqual(c.HIDE_REJECTION_CODES, ['invalid_item', 'hidden_limit'])
  const body = c.buildHideBatchResponse({
    hidden: 1,
    rejected: [
      { index: 0, code: 'invalid_item' },
      { index: 2, code: 'hidden_limit' },
    ],
  })
  assert.deepEqual(c.parseHideBatchResponse(JSON.parse(JSON.stringify(body))), { ok: true, ...body })
  assert.equal(c.parseHideBatchResponse({ hidden: 0, rejected: [{ index: 0, code: 'hidden_limited' }] }).ok, false)
})

test('versions out of order are an envelope error even when an event is also invalid', () => {
  const c = require('./index.cjs')
  const good = c.serializeCatalogEvent({ kind: 'delete', version: 5, session: { userId: '11111111-1111-4111-8111-111111111111', hostRef: 'h1', chatId: 'c', startedAtMs: 0, lastActivityAtMs: 0 } })
  const r = c.parseIngestBatch({ hostEpoch: 'abcdefghijklmnop.1', events: [good, { version: 3, kind: 'x' }] })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'versions_not_increasing')
  assert.equal('eventIndex' in r, false)
})

test('cursor query hash ignores UUID case', () => {
  const c = require('./index.cjs')
  const u = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const cur = c.encodeSessionCatalogCursor({ t: 1, h: 'h1', c: 'x' }, { userId: u, teamId: null, agent: null })
  assert.equal(c.decodeSessionCatalogCursor(cur, { userId: u.toUpperCase(), teamId: null, agent: null }).ok, true)
})

test('decode with a malformed query throws instead of returning invalid_cursor', () => {
  const c = require('./index.cjs')
  assert.throws(() => c.decodeSessionCatalogCursor('abc', { userId: undefined }))
})

// ─── pendingConnect ────────────────────────────────────────────────────────

const PENDING_CONNECT = { mcpServerName: 'github', requestId: 'req-1' }

test('pendingConnect round trip: serialize -> validate keeps the pair with pendingApproval', () => {
  const event = upsert({ pendingApproval: true, pendingConnect: PENDING_CONNECT }, 2)
  assert.deepEqual(event.fields.pendingConnect, PENDING_CONNECT)
  const parsed = c.validateCatalogEvent(JSON.parse(JSON.stringify(event)))
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.event.pendingConnect, PENDING_CONNECT)
  assert.equal(parsed.event.pendingConnectDropped, null)
  // Absent and null are both "no pending connect", not a drop.
  for (const pendingConnect of [undefined, null]) {
    const r = c.validateCatalogEvent(upsert({ pendingApproval: true, pendingConnect }))
    assert.equal(r.ok, true)
    assert.equal(r.event.pendingConnect, null)
    assert.equal(r.event.pendingConnectDropped, null)
  }
})

test('pendingConnect limits: 253/254 and 256/257 code points, clean strings', () => {
  const EMOJI = '\u{1F600}'
  function read(pendingConnect) {
    const r = c.validateCatalogEvent(withFields(upsert({ pendingApproval: true }), { pendingConnect }))
    assert.equal(r.ok, true, 'an invalid pendingConnect never invalidates the event')
    return r.event
  }
  for (const unit of ['x', EMOJI]) {
    assert.deepEqual(read({ mcpServerName: unit.repeat(253), requestId: 'r' }).pendingConnect, {
      mcpServerName: unit.repeat(253),
      requestId: 'r',
    })
    assert.equal(read({ mcpServerName: unit.repeat(254), requestId: 'r' }).pendingConnectDropped, 'invalid_pending_connect_server')
    assert.deepEqual(read({ mcpServerName: 's', requestId: unit.repeat(256) }).pendingConnect, {
      mcpServerName: 's',
      requestId: unit.repeat(256),
    })
    assert.equal(read({ mcpServerName: 's', requestId: unit.repeat(257) }).pendingConnectDropped, 'invalid_pending_connect_request_id')
  }
  const dropped = [
    [{ mcpServerName: '', requestId: 'r' }, 'invalid_pending_connect_server'],
    [{ mcpServerName: 'a\u0000b', requestId: 'r' }, 'invalid_pending_connect_server'],
    [{ mcpServerName: 'bell\u0007', requestId: 'r' }, 'invalid_pending_connect_server'],
    [{ mcpServerName: '\uD800', requestId: 'r' }, 'invalid_pending_connect_server'],
    [{ mcpServerName: 's', requestId: '' }, 'invalid_pending_connect_request_id'],
    [{ mcpServerName: 's', requestId: 'line\nbreak' }, 'invalid_pending_connect_request_id'],
    [{ mcpServerName: 's' }, 'invalid_pending_connect_request_id'],
    [{ requestId: 'r' }, 'invalid_pending_connect_server'],
    [{ mcpServerName: 1, requestId: 'r' }, 'invalid_pending_connect_server'],
    ['github', 'pending_connect_not_object'],
    [['github', 'r'], 'pending_connect_not_object'],
  ]
  for (const [value, reason] of dropped) {
    const event = read(value)
    assert.equal(event.pendingConnect, null, JSON.stringify(value))
    assert.equal(event.pendingConnectDropped, reason, JSON.stringify(value))
  }
})

test('pendingConnect: extra keys inside the object are ignored and the pair is kept', () => {
  const event = c.validateCatalogEvent(
    withFields(upsert({ pendingApproval: true }), {
      pendingConnect: { ...PENDING_CONNECT, scopes: ['repo'], future: { nested: true } },
    }),
  )
  assert.equal(event.ok, true)
  assert.deepEqual(event.event.pendingConnect, PENDING_CONNECT)
  assert.equal(event.event.pendingConnectDropped, null)
})

test('pendingConnect with pendingApproval false is dropped and the event stays valid', () => {
  const r = c.validateCatalogEvent(upsert({ pendingApproval: false, pendingConnect: PENDING_CONNECT }))
  assert.equal(r.ok, true)
  assert.equal(r.event.pendingConnect, null)
  assert.equal(r.event.pendingConnectDropped, 'pending_connect_without_approval')
})

test('a throwing pendingConnect is dropped, not an invalid event', () => {
  const event = upsert({ pendingApproval: true })
  const hostile = {}
  Object.defineProperty(hostile, 'mcpServerName', {
    enumerable: true,
    get() {
      throw new Error('boom')
    },
  })
  const r = c.validateCatalogEvent(withFields(event, { pendingConnect: hostile }))
  assert.equal(r.ok, true)
  assert.equal(r.event.pendingConnect, null)
  assert.equal(r.event.pendingConnectDropped, 'pending_connect_exception')
})

test('an ingest batch and a rebuild page keep an event whose pendingConnect is invalid', () => {
  const bad = withFields(upsert({ pendingApproval: true }, 1), {
    pendingConnect: { mcpServerName: 'a\u0007', requestId: 'r' },
  })
  const good = upsert({ chatId: 'chat-2', pendingApproval: true, pendingConnect: PENDING_CONNECT }, 2)
  const parsed = c.parseIngestBatch(batch([bad, good]))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.batch.events[0].pendingConnect, null)
  assert.equal(parsed.batch.events[0].pendingConnectDropped, 'invalid_pending_connect_server')
  assert.deepEqual(parsed.batch.events[1].pendingConnect, PENDING_CONNECT)

  const page = c.parseRebuildPhase({
    phase: 'rows',
    nonce: NONCE,
    attempt: 1,
    pageSeq: 0,
    rows: [
      { version: bad.version, sessionKey: bad.sessionKey, fields: bad.fields },
      { version: good.version, sessionKey: good.sessionKey, fields: good.fields },
    ],
  })
  assert.equal(page.ok, true)
  assert.equal(page.phase.rowError, null)
  assert.equal(page.phase.rows.length, 2)
  assert.equal(page.phase.rows[0].pendingConnectDropped, 'invalid_pending_connect_server')
})

test('a delete ignores pendingConnect', () => {
  const event = c.serializeCatalogEvent({ kind: 'delete', version: 3, session: session({ pendingConnect: PENDING_CONNECT }) })
  assert.equal('pendingConnect' in event.fields, false)
  const r = c.validateCatalogEvent(withFields(event, { pendingConnect: PENDING_CONNECT }))
  assert.equal(r.ok, true)
  assert.equal(r.event.pendingConnect, null)
  assert.equal(r.event.pendingConnectDropped, null)
})

function readRow(overrides = {}) {
  return {
    hostRef: HOST,
    chatId: 'chat-1',
    title: null,
    lastActivityAt: 1_700_000_000_123,
    turnCount: 1,
    messageCount: 2,
    state: null,
    activeTaskId: null,
    pendingApproval: true,
    ...overrides,
  }
}

test('buildSessionCatalogPage -> parseSessionCatalogPage carries a valid pendingConnect', () => {
  const page = c.buildSessionCatalogPage([readRow({ pendingConnect: PENDING_CONNECT })], { ...QUERY, limit: 1 })
  assert.deepEqual(page.items[0].pendingConnect, PENDING_CONNECT)
  const parsed = c.parseSessionCatalogPage(JSON.parse(JSON.stringify(page)))
  assert.deepEqual(parsed, { ok: true, items: page.items, dropped: 0 })
  // No pair, no key.
  const plain = c.buildSessionCatalogPage([readRow({ pendingConnect: null })], { ...QUERY, limit: 1 })
  assert.equal('pendingConnect' in plain.items[0], false)
})

test('buildItem omits an invalid pair, or one without pendingApproval, and still builds the page', () => {
  const rows = [
    readRow({ chatId: 'a', pendingConnect: { mcpServerName: 'bell\u0007', requestId: 'r' } }),
    readRow({ chatId: 'b', pendingConnect: { mcpServerName: 's', requestId: null } }),
    readRow({ chatId: 'c', pendingApproval: false, pendingConnect: PENDING_CONNECT }),
    readRow({ chatId: 'd', pendingConnect: PENDING_CONNECT }),
  ]
  let page
  assert.doesNotThrow(() => {
    page = c.buildSessionCatalogPage(rows, { ...QUERY, limit: 10 })
  })
  assert.deepEqual(
    page.items.map((item) => [item.chatId, item.pendingConnect ?? null]),
    [
      ['a', null],
      ['b', null],
      ['c', null],
      ['d', PENDING_CONNECT],
    ],
  )
})

test('parseItem keeps the item and omits an invalid pendingConnect or one without pendingApproval true', () => {
  const valid = c.buildSessionCatalogPage([readRow({ pendingConnect: PENDING_CONNECT })], { ...QUERY, limit: 1 })
  const item = JSON.parse(JSON.stringify(valid.items[0]))
  const variants = [
    { ...item, pendingConnect: { mcpServerName: 'x'.repeat(254), requestId: 'r' } },
    { ...item, pendingConnect: 'github' },
    { ...item, pendingConnect: null },
    { ...item, pendingApproval: false },
  ]
  const parsed = c.parseSessionCatalogPage({ items: variants })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.dropped, 0)
  assert.equal(parsed.items.length, variants.length)
  for (const kept of parsed.items) assert.equal('pendingConnect' in kept, false)
  // Extra keys inside the object are ignored on read as well.
  const extra = c.parseSessionCatalogPage({ items: [{ ...item, pendingConnect: { ...PENDING_CONNECT, more: 1 } }] })
  assert.deepEqual(extra.items[0].pendingConnect, PENDING_CONNECT)
})

test('pendingConnect drops invisible format characters in either field, not "__"', () => {
  const formats = ['‮', '​', '‍', '⁦', '⁩', '﻿', '­']
  for (const ch of formats) {
    for (const [field, reason] of [
      ['mcpServerName', 'invalid_pending_connect_server'],
      ['requestId', 'invalid_pending_connect_request_id'],
    ]) {
      const value = { ...PENDING_CONNECT, [field]: `git${ch}hub` }
      const r = c.validateCatalogEvent(withFields(upsert({ pendingApproval: true }), { pendingConnect: value }))
      assert.equal(r.ok, true)
      assert.equal(r.event.pendingConnect, null, `${field} U+${ch.codePointAt(0).toString(16)}`)
      assert.equal(r.event.pendingConnectDropped, reason)
      // The same rule on the read side: the item stays, the hint goes.
      const page = c.buildSessionCatalogPage([readRow({ pendingConnect: value })], { ...QUERY, limit: 1 })
      assert.equal('pendingConnect' in page.items[0], false)
    }
  }
  const underscores = { mcpServerName: 'my__server', requestId: 'req__1' }
  const kept = c.validateCatalogEvent(withFields(upsert({ pendingApproval: true }), { pendingConnect: underscores }))
  assert.deepEqual(kept.event.pendingConnect, underscores)
})

test('pendingConnect reads each field once: the validated value is the one returned', () => {
  let reads = 0
  const shifty = {}
  Object.defineProperty(shifty, 'mcpServerName', {
    enumerable: true,
    get() {
      reads += 1
      return reads === 1 ? 'github' : 'bell\u0007'
    },
  })
  shifty.requestId = 'req-1'
  const r = c.validateCatalogEvent(withFields(upsert({ pendingApproval: true }), { pendingConnect: shifty }))
  assert.equal(r.ok, true)
  assert.deepEqual(r.event.pendingConnect, { mcpServerName: 'github', requestId: 'req-1' })
  assert.equal(reads, 1)
})
