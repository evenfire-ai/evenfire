/**
 * Permission-rule engine tests (spec §6.1): compilation/admission validation and
 * matching (provenance + predicates, all-match AND, wildcard names).
 */
import { describe, expect, it } from 'vitest'
import type { GuardrailRule } from '../../config'
import { aggregateDecision } from '../../decision'
import type { ToolIdentity } from '../provenance'
import { compileRules, evaluateDerivedFileReads, evaluateRules } from '../rules'

const nativeTool = (name: string): ToolIdentity => ({ provenance: 'native', name })
const mcpTool = (server: string, name: string): ToolIdentity => ({
  provenance: 'mcp',
  server,
  name,
})

const denyWritesOutsideWorkspace: GuardrailRule = {
  id: 'deny-writes-outside-workspace',
  action: 'deny',
  reasonCode: 'path_out_of_bounds',
  match: {
    tool: { provenance: 'native', name: 'file_write' },
    arguments: [{ type: 'path', pointer: '/path', op: 'outside', value: '/workspace' }],
  },
}

describe('compileRules (admission)', () => {
  it('accepts a valid set and reports hasRules', () => {
    const c = compileRules([denyWritesOutsideWorkspace])
    expect(c.hasRules).toBe(true)
    expect(c.rules).toHaveLength(1)
  })
  it('absent/empty → hasRules false (no-config compatibility)', () => {
    expect(compileRules(undefined).hasRules).toBe(false)
    expect(compileRules([]).hasRules).toBe(false)
  })
  it('rejects duplicate ids, bad action, missing provenance, over-limit', () => {
    expect(() => compileRules([denyWritesOutsideWorkspace, denyWritesOutsideWorkspace])).toThrow(
      /duplicate/
    )
    expect(() =>
      compileRules([{ ...denyWritesOutsideWorkspace, id: 'x', action: 'nope' as never }])
    ).toThrow(/invalid rule action/)
    expect(() => compileRules([denyWritesOutsideWorkspace], 0)).toThrow(/too many/)
  })
})

describe('evaluateRules (matching)', () => {
  const compiled = compileRules([denyWritesOutsideWorkspace])

  it('emits a host_rule deny when tool + predicate match', () => {
    const out = evaluateRules(compiled, nativeTool('file_write'), { path: '/etc/passwd' })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      source: 'host_rule',
      decision: 'deny',
      sourceId: 'deny-writes-outside-workspace',
    })
  })

  it('no contribution when the predicate does not match (in-workspace write)', () => {
    expect(
      evaluateRules(compiled, nativeTool('file_write'), { path: '/workspace/n.txt' })
    ).toHaveLength(0)
  })

  it('no contribution when the tool name differs', () => {
    expect(evaluateRules(compiled, nativeTool('file_read'), { path: '/etc/passwd' })).toHaveLength(
      0
    )
  })

  it('provenance must match (native rule does not fire on an mcp tool)', () => {
    expect(
      evaluateRules(compiled, mcpTool('github', 'file_write'), { path: '/etc/passwd' })
    ).toHaveLength(0)
  })

  it('all predicates must match (AND)', () => {
    const rule: GuardrailRule = {
      id: 'deny-rm-rf',
      action: 'deny',
      match: {
        tool: { provenance: 'native', name: 'run_command' },
        arguments: [
          { type: 'command', pointer: '/command', op: 'executable_is', value: 'rm' },
          { type: 'command', pointer: '/command', op: 'argv_prefix', value: ['-rf'] },
        ],
      },
    }
    const c = compileRules([rule])
    expect(
      evaluateRules(c, nativeTool('run_command'), { command: ['rm', '-rf', '/tmp/x'] })
    ).toHaveLength(1)
    expect(
      evaluateRules(c, nativeTool('run_command'), { command: ['rm', '-v', 'f'] })
    ).toHaveLength(0)
  })

  it('matches mcp server + wildcard name', () => {
    const rule: GuardrailRule = {
      id: 'ask-gh-writes',
      action: 'ask',
      match: { tool: { provenance: 'mcp', server: 'github', name: 'create_*' } },
    }
    const c = compileRules([rule])
    expect(evaluateRules(c, mcpTool('github', 'create_issue'), {})).toHaveLength(1)
    expect(evaluateRules(c, mcpTool('github', 'get_issue'), {})).toHaveLength(0)
    expect(evaluateRules(c, mcpTool('gitlab', 'create_issue'), {})).toHaveLength(0)
  })
})

describe('evaluateDerivedFileReads (file_read rules over another tool’s reads)', () => {
  const allowNative: GuardrailRule = {
    id: 'allow-native',
    action: 'allow',
    match: { tool: { provenance: 'native', name: '*' } },
  }
  const fileReadRule = (
    id: string,
    action: GuardrailRule['action'],
    op: string,
    value: unknown,
    type: 'path' | 'json' = 'path'
  ): GuardrailRule => ({
    id,
    action,
    match: {
      tool: { provenance: 'native', name: 'file_read' },
      arguments: [{ type, pointer: '/path', op, value }],
    },
  })
  const decisionOf = (
    rules: GuardrailRule[],
    reads: Parameters<typeof evaluateDerivedFileReads>[1]
  ) => aggregateDecision(evaluateDerivedFileReads(compileRules(rules), reads))

  it('a Host with no rules contributes nothing', () => {
    expect(evaluateDerivedFileReads(compileRules([]), { paths: ['secrets/a.json'] })).toEqual([])
  })

  it('a declared path gets exactly what file_read {path} gets', () => {
    const rules = [allowNative, fileReadRule('deny-secrets', 'deny', 'under', 'secrets')]
    expect(decisionOf(rules, { paths: ['secrets/a.json'] })).toBe('deny')
    expect(decisionOf(rules, { paths: ['pub/a.json'] })).toBe('allow')
    expect(evaluateDerivedFileReads(compileRules(rules), { paths: ['secrets/a.json'] })).toEqual([
      {
        phase: 'pre',
        source: 'host_rule',
        sourceId: 'allow-native',
        decision: 'allow',
        reasonCode: 'rule:allow-native',
      },
      {
        phase: 'pre',
        source: 'host_rule',
        sourceId: 'deny-secrets',
        decision: 'deny',
        reasonCode: 'rule:deny-secrets',
      },
    ])
  })

  it('a path no file_read rule matches gets the unmatched ask, as file_read would', () => {
    const allowlist: GuardrailRule[] = [
      {
        id: 'allow-json',
        action: 'allow',
        match: { tool: { provenance: 'native', name: 'json_transform' } },
      },
      fileReadRule('allow-pub', 'allow', 'under', 'pub'),
    ]
    expect(
      evaluateDerivedFileReads(compileRules(allowlist), { paths: ['secrets/a.json'] })
    ).toEqual([
      {
        phase: 'pre',
        source: 'current',
        sourceId: 'unmatched',
        decision: 'ask',
        reasonCode: 'unmatched_ask',
      },
    ])
    expect(decisionOf(allowlist, { paths: ['pub/a.json'] })).toBe('allow')
  })

  it('an allow on one path never hides a deny on another', () => {
    const rules = [allowNative, fileReadRule('deny-secrets', 'deny', 'under', 'secrets')]
    expect(decisionOf(rules, { paths: ['pub/a.json', 'secrets/a.json'] })).toBe('deny')
  })

  it('with subtrees, a rule on a path inside a declared directory applies', () => {
    const rules = [allowNative, fileReadRule('deny-pub-secret', 'deny', 'under', 'pub/secret')]
    // Control: file_read {path: 'pub'} alone does not match the nested rule.
    expect(decisionOf(rules, { paths: ['pub'] })).toBe('allow')
    expect(decisionOf(rules, { paths: ['pub'], subtrees: true })).toBe('deny')
    expect(decisionOf(rules, { paths: ['other'], subtrees: true })).toBe('allow')
  })

  it('with subtrees, equals, json equals, json one_of and json contains rules inside the directory apply', () => {
    const cases: GuardrailRule[] = [
      fileReadRule('eq', 'ask', 'equals', 'pub/secret/a.txt'),
      fileReadRule('json-eq', 'ask', 'equals', 'pub/secret/a.txt', 'json'),
      fileReadRule('json-one-of', 'ask', 'one_of', ['x', 'pub/secret/a.txt'], 'json'),
      fileReadRule('json-contains', 'ask', 'contains', 'secret', 'json'),
    ]
    for (const rule of cases) {
      expect(decisionOf([allowNative, rule], { paths: ['pub'] }), rule.id).toBe('allow')
      expect(decisionOf([allowNative, rule], { paths: ['pub'], subtrees: true }), rule.id).toBe(
        'ask'
      )
    }
  })

  it('without subtrees, a substring rule applies only as file_read would', () => {
    const rules = [allowNative, fileReadRule('json-contains', 'deny', 'contains', 'secret', 'json')]
    expect(decisionOf(rules, { paths: ['pub/a.json'] })).toBe('allow')
    expect(decisionOf(rules, { paths: ['pub/secret.json'] })).toBe('deny')
  })

  it('a whole-workspace read takes every ask or deny file_read rule with a /path predicate', () => {
    const outside = [allowNative, fileReadRule('deny-outside-pub', 'deny', 'outside', 'pub')]
    const under = [allowNative, fileReadRule('ask-secrets', 'ask', 'under', 'secrets')]
    expect(decisionOf(outside, { paths: ['.'], wholeWorkspace: true })).toBe('deny')
    expect(decisionOf(under, { paths: ['.'], wholeWorkspace: true })).toBe('ask')
    // Control: the root alone does not match `under secrets`.
    expect(decisionOf(under, { paths: ['.'] })).toBe('allow')
    // An allow rule with a /path predicate does not widen a whole-workspace read.
    const allowOnly = [allowNative, fileReadRule('allow-pub', 'allow', 'under', 'pub')]
    expect(decisionOf(allowOnly, { paths: ['.'], wholeWorkspace: true })).toBe('allow')
  })

  // A tool allow that is not a file_read rule, as on an allowlist Host.
  const allowReader: GuardrailRule = {
    id: 'allow-reader',
    action: 'allow',
    match: { tool: { provenance: 'native', name: 'reader_tool' } },
  }

  it('a whole-workspace read takes the unmatched ask unless a rule matches every file', () => {
    // `outside secrets` matches the root, but not secrets/a: file_read asks for that file.
    const outside = [allowReader, fileReadRule('allow-outside', 'allow', 'outside', 'secrets')]
    expect(decisionOf(outside, { paths: ['secrets/a'] })).toBe('ask')
    expect(decisionOf(outside, { paths: ['.'] })).toBe('allow')
    expect(decisionOf(outside, { paths: ['.'], wholeWorkspace: true })).toBe('ask')
    // Without the root among the paths, the read still takes the default.
    const allowlist = [allowReader, fileReadRule('allow-pub', 'allow', 'under', 'pub')]
    expect(decisionOf(allowlist, { paths: [], wholeWorkspace: true })).toBe('ask')
    // A rule with no /path predicate matches every file, and contributes.
    expect(decisionOf([allowNative], { paths: [], wholeWorkspace: true })).toBe('allow')
    const askAll: GuardrailRule = {
      id: 'ask-all',
      action: 'ask',
      match: { tool: { provenance: 'native', name: 'file_read' } },
    }
    expect(
      evaluateDerivedFileReads(compileRules([askAll]), { paths: [], wholeWorkspace: true })
    ).toEqual([
      {
        phase: 'pre',
        source: 'host_rule',
        sourceId: 'ask-all',
        decision: 'ask',
        reasonCode: 'rule:ask-all',
      },
    ])
  })

  it('a subtree read takes the unmatched ask unless a rule matches every file inside it', () => {
    const allowEquals = [allowReader, fileReadRule('allow-pub', 'allow', 'equals', 'pub')]
    expect(decisionOf(allowEquals, { paths: ['pub'] })).toBe('allow')
    expect(decisionOf(allowEquals, { paths: ['pub'], subtrees: true })).toBe('ask')
    const allowUnder = [allowReader, fileReadRule('allow-pub', 'allow', 'under', 'pub')]
    expect(decisionOf(allowUnder, { paths: ['pub/docs'], subtrees: true })).toBe('allow')
    const allowOutside = [allowReader, fileReadRule('allow-out', 'allow', 'outside', 'pub/secret')]
    // pub/secret is inside pub, so some file in pub is not outside it.
    expect(decisionOf(allowOutside, { paths: ['pub'] })).toBe('allow')
    expect(decisionOf(allowOutside, { paths: ['pub'], subtrees: true })).toBe('ask')
    // Disjoint trees: every file in src is outside pub/secret.
    expect(decisionOf(allowOutside, { paths: ['src'], subtrees: true })).toBe('allow')
  })

  it('a rule matches every file only through a shape that holds for any path', () => {
    const wholeWorkspace = { paths: [], wholeWorkspace: true as const }
    const allowWith = (predicate: Record<string, unknown>): GuardrailRule[] => [
      allowReader,
      {
        id: 'allow-reads',
        action: 'allow',
        match: {
          tool: { provenance: 'native', name: 'file_read' },
          arguments: [predicate as never],
        },
      },
    ]
    // `exists` on /path holds for every path.
    expect(
      decisionOf(allowWith({ type: 'json', pointer: '/path', op: 'exists' }), wholeWorkspace)
    ).toBe('allow')
    // A predicate on another argument never holds for `file_read {path}`.
    expect(
      decisionOf(allowWith({ type: 'json', pointer: '/offset', op: 'exists' }), wholeWorkspace)
    ).toBe('ask')
    // Pointers '' and '/path/0' are treated as unproven. For `exists` on ''
    // that is stricter than needed (it holds for every file_read {path}); it
    // fails closed. '/path/0' never resolves inside a path string.
    for (const pointer of ['', '/path/0']) {
      expect(
        decisionOf(allowWith({ type: 'json', pointer, op: 'exists' }), wholeWorkspace),
        pointer
      ).toBe('ask')
    }
  })

  it('a subtree at the workspace root is read as the whole workspace', () => {
    const rules = [allowNative, fileReadRule('deny-secrets', 'deny', 'under', 'secrets')]
    for (const root of ['.', './', 'src/..']) {
      // Control: file_read on the root itself is allowed.
      expect(decisionOf(rules, { paths: [root] }), root).toBe('allow')
      expect(decisionOf(rules, { paths: [root], subtrees: true }), root).toBe('deny')
    }
  })

  it('an ask or deny rule on the whole arguments applies to subtree and whole-workspace reads', () => {
    const denyWith = (predicate: Record<string, unknown>): GuardrailRule[] => [
      allowNative,
      {
        id: 'deny-reads',
        action: 'deny',
        match: {
          tool: { provenance: 'native', name: 'file_read' },
          arguments: [predicate as never],
        },
      },
    ]
    // Review R3-F1, subtree: the rule names a file inside the directory.
    const exact = denyWith({
      type: 'json',
      pointer: '',
      op: 'equals',
      value: { path: 'secrets/a' },
    })
    expect(decisionOf(exact, { paths: ['secrets/a'] })).toBe('deny')
    expect(decisionOf(exact, { paths: ['secrets'] })).toBe('allow')
    expect(decisionOf(exact, { paths: ['secrets'], subtrees: true })).toBe('deny')
    // Other direction: no file inside pub is named by the rule.
    expect(decisionOf(exact, { paths: ['pub'], subtrees: true })).toBe('allow')
    const oneOf = denyWith({
      type: 'json',
      pointer: '',
      op: 'one_of',
      value: [{ path: 'x' }, { path: 'secrets/a' }],
    })
    expect(decisionOf(oneOf, { paths: ['secrets'], subtrees: true })).toBe('deny')
    expect(decisionOf(oneOf, { paths: ['pub'], subtrees: true })).toBe('allow')
    // Review R3-F1, whole workspace: the rule matches every file_read.
    const all = denyWith({ type: 'json', pointer: '', op: 'exists' })
    expect(decisionOf(all, { paths: ['pub/a'] })).toBe('deny')
    expect(decisionOf(all, { paths: [], wholeWorkspace: true })).toBe('deny')
  })

  it('a url rule on the path applies to a subtree whose files parse as URLs', () => {
    const rules = [
      allowNative,
      {
        id: 'deny-url',
        action: 'deny',
        match: {
          tool: { provenance: 'native', name: 'file_read' },
          arguments: [{ type: 'url', pointer: '/path', op: 'path_under', value: '/x' }],
        },
      } satisfies GuardrailRule,
    ]
    // `c:/x/y` parses as a URL with pathname /x/y; `c:` has an empty pathname.
    expect(decisionOf(rules, { paths: ['c:/x/y'] })).toBe('deny')
    expect(decisionOf(rules, { paths: ['c:'] })).toBe('allow')
    expect(decisionOf(rules, { paths: ['c:'], subtrees: true })).toBe('deny')
  })

  // Issue #1703: a rule counted for a directory or the whole workspace must be
  // able to match `file_read {path}` for some file there.
  const denyReadsWith = (id: string, predicate: Record<string, unknown>): GuardrailRule[] => [
    allowNative,
    {
      id,
      action: 'deny',
      match: {
        tool: { provenance: 'native', name: 'file_read' },
        arguments: [predicate as never],
      },
    },
  ]

  it('a url rule on the path applies to a subtree only when its files can parse as URLs', () => {
    const rules = denyReadsWith('deny-http', {
      type: 'url',
      pointer: '/path',
      op: 'scheme_in',
      value: ['http'],
    })
    // No file under README.md or pub parses as a URL: file_read allows each.
    expect(decisionOf(rules, { paths: ['README.md/a'] })).toBe('allow')
    expect(decisionOf(rules, { paths: ['README.md'], subtrees: true })).toBe('allow')
    expect(decisionOf(rules, { paths: ['pub'], subtrees: true })).toBe('allow')
    // A directory whose first segment is a scheme holds files that parse as URLs.
    expect(decisionOf(rules, { paths: ['http:/a'] })).toBe('deny')
    expect(decisionOf(rules, { paths: ['http:'] })).toBe('allow')
    expect(decisionOf(rules, { paths: ['http:'], subtrees: true })).toBe('deny')
    expect(decisionOf(rules, { paths: ['./http:'], subtrees: true })).toBe('deny')
  })

  it('a rule on the whole arguments applies to a subtree only through a path it names', () => {
    // `{path}` is an object: these shapes never match any file_read call.
    const neverMatching: Array<[string, Record<string, unknown>]> = [
      ['deny-contains', { type: 'json', pointer: '', op: 'contains', value: 'secret' }],
      ['deny-path', { type: 'path', pointer: '', op: 'under', value: 'pub' }],
      ['deny-url', { type: 'url', pointer: '', op: 'scheme_in', value: ['http'] }],
      ['deny-command', { type: 'command', pointer: '', op: 'executable_is', value: 'cat' }],
    ]
    for (const [id, predicate] of neverMatching) {
      const rules = denyReadsWith(id, predicate)
      expect(decisionOf(rules, { paths: ['pub/secret/a'] }), id).toBe('allow')
      expect(decisionOf(rules, { paths: ['pub'], subtrees: true }), id).toBe('allow')
      expect(decisionOf(rules, { paths: ['.'], wholeWorkspace: true }), id).toBe('allow')
      expect(decisionOf(rules, { paths: [], wholeWorkspace: true }), id).toBe('allow')
    }
    // A rule that names a file inside still applies (review R3-F1).
    const named = denyReadsWith('deny-named', {
      type: 'json',
      pointer: '',
      op: 'equals',
      value: { path: 'pub/secret/a' },
    })
    expect(decisionOf(named, { paths: ['pub'], subtrees: true })).toBe('deny')
    expect(decisionOf(named, { paths: [], wholeWorkspace: true })).toBe('deny')
  })

  it('a whole-workspace read skips path predicates that never match a path string', () => {
    const neverMatching: Array<[string, Record<string, unknown>]> = [
      ['deny-command', { type: 'command', pointer: '/path', op: 'executable_is', value: 'cat' }],
      ['deny-json-number', { type: 'json', pointer: '/path', op: 'equals', value: 7 }],
      ['deny-json-one-of', { type: 'json', pointer: '/path', op: 'one_of', value: [7, null] }],
      ['deny-json-contains', { type: 'json', pointer: '/path', op: 'contains', value: 7 }],
    ]
    for (const [id, predicate] of neverMatching) {
      const rules = denyReadsWith(id, predicate)
      expect(decisionOf(rules, { paths: ['pub/a'] }), id).toBe('allow')
      expect(decisionOf(rules, { paths: ['.'], wholeWorkspace: true }), id).toBe('allow')
      expect(decisionOf(rules, { paths: ['pub'], subtrees: true }), id).toBe('allow')
    }
    // Predicates that can match some path still apply to the whole workspace.
    const canMatch: Array<[string, Record<string, unknown>]> = [
      ['deny-under', { type: 'path', pointer: '/path', op: 'under', value: 'secrets' }],
      ['deny-json-contains', { type: 'json', pointer: '/path', op: 'contains', value: 'secret' }],
      // A workspace directory named `http:` holds files that parse as URLs.
      ['deny-http', { type: 'url', pointer: '/path', op: 'scheme_in', value: ['http'] }],
    ]
    for (const [id, predicate] of canMatch) {
      expect(
        decisionOf(denyReadsWith(id, predicate), { paths: ['.'], wholeWorkspace: true }),
        id
      ).toBe('deny')
    }
  })

  it('rules for other tools never contribute', () => {
    const rules: GuardrailRule[] = [
      allowNative,
      {
        id: 'deny-write-secrets',
        action: 'deny',
        match: {
          tool: { provenance: 'native', name: 'file_write' },
          arguments: [{ type: 'path', pointer: '/path', op: 'under', value: 'secrets' }],
        },
      },
      {
        id: 'deny-mcp-read',
        action: 'deny',
        match: { tool: { provenance: 'mcp', name: 'file_read' } },
      },
    ]
    expect(
      decisionOf(rules, { paths: ['secrets/a.json'], subtrees: true, wholeWorkspace: true })
    ).toBe('allow')
  })
})
