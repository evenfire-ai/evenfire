// The TypeScript E2E tests that change data or read a key, loaded with the wrong cluster or address:
// they have to stop before their first test, and their helpers may ask the checked cluster only.
// scripts/tests/test-e2e-safe-target.sh does the same for the scripts.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  requireLocalAddress,
  requireSafeKubeContext,
} from '../../tests/e2e/helpers/safeTarget.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const hooks = join(root, 'scripts/tests/lib/e2e-test-file-hooks.mjs')
const folder = mkdtempSync(join(tmpdir(), 'e2e-safe-target-'))
const calls = join(folder, 'calls')
writeFileSync(join(folder, 'kubectl'), '#!/bin/sh\necho "$*" >>"$CALLS"\nexit 1\n')
chmodSync(join(folder, 'kubectl'), 0o755)
after(() => rmSync(folder, { recursive: true, force: true }))

const local = 'http://localhost'
const elsewhere = 'https://control-api.example.com'
const foreign = 'gke_example_zone_fixture'

// file, the variable with its context, the variables with its addresses
const files = [
  ['tests/e2e/integration/channel-reader-via-api.test.ts', 'KUBECTL_CONTEXT', ['CONTROL_API_URL']],
  ['tests/e2e/integration/control-api-k8s.test.ts', null, ['CONTROL_API_URL']],
  // Always names clerum-test.
  ['tests/e2e/integration/workflow-lifecycle.test.ts', null, ['CONTROL_API_URL']],
  [
    'tests/e2e/mcp-host/artifacts.e2e.test.ts',
    'KUBECONTEXT',
    ['CONTROL_API_URL', 'EXTERNAL_REST_API_URL', 'MCP_HOST_URL', 'RPC_PROXY_URL'],
  ],
  // It reads the key that signs tokens. Its users stop with it, before their first test.
  [
    'tests/e2e/mcp-host/runtimeAuth.ts',
    'KUBECONTEXT',
    ['EXTERNAL_REST_API_URL', 'MCP_HOST_URL', 'RPC_PROXY_URL'],
  ],
  ['tests/e2e/mcp-host/antagonistic-safety.test.ts', 'KUBECONTEXT', []],
  ['tests/e2e/mcp-host/channel-attachments-e2e.test.ts', 'KUBECONTEXT', []],
  ['tests/e2e/mcp-host/desktop-auth-flow-e2e.test.ts', 'KUBECONTEXT', ['RPC_PROXY_URL']],
  ['tests/e2e/mcp-host/desktop-proxy-hop-e2e.test.ts', 'KUBECONTEXT', ['RPC_PROXY_URL']],
  ['tests/e2e/mcp-host/desktop-tools-e2e.test.ts', 'KUBECONTEXT', ['MCP_HOST_URL']],
  ['tests/e2e/mcp-host/sse-redaction.test.ts', 'KUBECONTEXT', ['MCP_HOST_URL']],
  ['tests/e2e/integration/mcpCredentialRotation.helpers.ts', 'KUBECONTEXT', []],
  ['tests/e2e/integration/network-policies.test.ts', 'KUBECONTEXT', []],
  ['tests/e2e/integration/registry-pull-secret-runtime.test.ts', 'KUBECONTEXT', []],
  ['tests/e2e/playwright/control-ui/communication-channel-access.helpers.ts', 'KUBECONTEXT', []],
  ['tests/e2e/playwright/control-ui/hosts.spec.ts', 'KUBECONTEXT', []],
  ['tests/e2e/playwright/control-ui/workflow-recipe-egressbindings.spec.ts', 'KUBECONTEXT', []],
  [
    'control-ui/e2e/artifact-full-flow.spec.ts',
    'KUBECONTEXT',
    ['CONTROL_API_URL', 'CONTROL_UI_URL'],
  ],
  ['control-ui/e2e/trigger-grants-ui.spec.ts', 'KUBECONTEXT', ['CONTROL_API_URL', 'CONTROL_UI_URL']],
]

// With a program as the second argument, that runs instead of the file.
function load(file, env, program) {
  rmSync(calls, { force: true })
  const { status, stderr } = spawnSync(
    process.execPath,
    [
      '--no-warnings',
      '--import',
      hooks,
      ...(program ? ['--input-type=module', '--eval', program] : [join(root, file)]),
    ],
    {
      encoding: 'utf8',
      env: { PATH: `${folder}${delimiter}${process.env.PATH}`, HOME: folder, CALLS: calls, ...env },
    }
  )
  return { status, stderr, called: existsSync(calls) ? readFileSync(calls, 'utf8') : '' }
}

for (const [file, contextVariable, addressVariables] of files) {
  test(`${file} stops with the wrong cluster or address, and goes on with local ones`, () => {
    const env = Object.fromEntries(addressVariables.map(name => [name, local]))
    if (contextVariable) env[contextVariable] = 'clerum-test'
    const refused = (change, message) => {
      const { status, stderr, called } = load(file, { ...env, ...change })
      assert.equal(status, 1, stderr)
      assert.match(stderr, message)
      assert.equal(called, '')
    }

    const loaded = load(file, env)
    assert.equal(loaded.status, 0, loaded.stderr)
    for (const name of addressVariables) {
      refused({ [name]: elsewhere }, new RegExp(`${name} is control-api\\.example\\.com`))
      assert.equal(load(file, { ...env, [name]: elsewhere, E2E_ALLOW_REMOTE: '1' }).status, 0)
    }
    if (contextVariable) {
      const message = new RegExp(`Refusing to run E2E on context "${foreign}"`)
      refused({ [contextVariable]: foreign }, message)
      refused({ [contextVariable]: foreign, E2E_ALLOW_REMOTE: '1' }, message)
      const allowed = { [contextVariable]: foreign, E2E_ALLOWED_CONTEXTS: foreign }
      assert.equal(load(file, { ...env, ...allowed }).status, 0)
    }
  })
}

// Every variable that has named a cluster for one of these files.
const CONTEXT_VARIABLES = [
  'CONTEXT',
  'E2E_K8S_CONTEXT',
  'K8S_CONTEXT',
  'KUBECONTEXT',
  'KUBECTL_CONTEXT',
  'KUBE_CONTEXT',
  'MINIKUBE_PROFILE',
]

// file, the variable that names its cluster, the calls that ask it
const callers = [
  [
    'tests/e2e/mcp-host/runtimeAuth.ts',
    'KUBECONTEXT',
    [
      "generateClusterJwt(['host:status:read'], ['fixture'])",
      'assertRpcAuthChainReady()',
      "await issueRealRpcToken(['host:status:read'], ['fixture'])",
      "kubectlExecInChatllm('true')",
    ],
  ],
  ['tests/e2e/helpers.ts', 'KUBECONTEXT', ["kubectl('get pods')", "mcpHostExec('true')"]],
  ['tests/e2e/gfsFixtureCore.ts', 'E2E_K8S_CONTEXT', ["kubectlOut(['get', 'pods'])"]],
  [
    'tests/e2e/integration/mcpCredentialRotation.helpers.ts',
    'KUBECONTEXT',
    ["kubectl('get pods')", "kubectlApply('{}')"],
  ],
  [
    'tests/e2e/playwright/helpers/agent-rollout.ts',
    'MINIKUBE_PROFILE',
    ["readAgentDeploymentGeneration('fixture')"],
  ],
  [
    'tests/e2e/fixtures/secret-manager.ts',
    'KUBECONTEXT',
    ["createTestSecretKubectl('fixture', { key: 'fixture' })"],
  ],
]

for (const [file, contextVariable, expressions] of callers) {
  test(`${file} asks no other cluster than the one that was checked`, () => {
    const call = (env, expression) =>
      load(
        null,
        env,
        `const { ${expression.match(/\w+(?=\()/)[0]} } = await import(${JSON.stringify(join(root, file))})
         try { ${expression} } catch (error) { console.error(error.message) }`
      )
    for (const expression of expressions) {
      // The others are left over from work with another cluster.
      const leftover = Object.fromEntries(CONTEXT_VARIABLES.map(name => [name, foreign]))
      const { called, stderr } = call({ ...leftover, [contextVariable]: 'clerum-test' }, expression)
      assert.match(called, /--context[= ]clerum-test /, `${expression}: ${stderr}`)
      for (const line of called.trim().split('\n')) {
        assert.match(line, /--context[= ]clerum-test /, expression)
        assert.ok(!line.includes(foreign), line)
      }

      const refused = call({ [contextVariable]: foreign }, expression)
      assert.match(refused.stderr, new RegExp(`Refusing to run E2E on context "${foreign}"`))
      assert.equal(refused.called, '', expression)
    }
  })
}

test('the connector helper says when KUBECTL_CONTEXT names another cluster than it uses', () => {
  const warningFor = env => {
    const { status, stderr } = load('tests/e2e/integration/mcpCredentialRotation.helpers.ts', env)
    assert.equal(status, 0, stderr)
    return stderr.trim()
  }
  assert.equal(
    warningFor({ KUBECTL_CONTEXT: foreign }),
    `[e2e] The connector tests use the cluster "clerum-test", not "${foreign}": KUBECONTEXT chooses it, and KUBECTL_CONTEXT does not count here.`
  )
  assert.equal(warningFor({ KUBECTL_CONTEXT: 'clerum-test' }), '')
  assert.equal(warningFor({}), '')
})

// So that a new file cannot ask a cluster that nobody checked.
// The program by itself, or a command line that starts with it.
const CALLS_KUBECTL = /['"`]kubectl['"`]|(?:exec|spawn)\w*\(\s*['"`]kubectl\s/
const callsKubectl = file =>
  CALLS_KUBECTL.test(
    readFileSync(join(root, file), 'utf8')
      .split('\n')
      .filter(line => !/^\s*(?:\/\/|\/?\*)/.test(line))
      .join('\n')
  )
const TAKES_A_CHECKED_CONTEXT = /\b(?:requireSafeKubeContext|kubeContext|kubectlContext)\(/
const WITHOUT_ITS_OWN_CHECK = {
  'tests/e2e/gfsBlobFixtureWriter.ts': 'gets the context of gfsFixtureCore.ts from its callers',
  'tests/e2e/gfsUploadV2Runtime.read.test.ts': 'replaces every program by a stand-in',
  'tests/e2e/integration/workflow-lifecycle.test.ts': 'always names clerum-test',
  'tests/e2e/playwright/issue-628/connector-persistence.spec.ts':
    'compares the context with its generated profile and the lease of it before every test',
}

test('every TypeScript file under tests/e2e that calls kubectl names a checked context', () => {
  const files = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'tests/e2e'],
    { cwd: root, encoding: 'utf8' }
  )
    .split('\0')
    .filter(file => /\.(?:[cm]?[jt]s|tsx)$/.test(file) && existsSync(join(root, file)))
    .filter(callsKubectl)
  assert.ok(files.length > 10, `only ${files.length} files were found`)
  const unchecked = files.filter(
    file => !TAKES_A_CHECKED_CONTEXT.test(readFileSync(join(root, file), 'utf8'))
  )
  assert.deepEqual(
    unchecked.sort(),
    Object.keys(WITHOUT_ITS_OWN_CHECK).sort(),
    'take the context from kubeContext() of tests/e2e/helpers.ts'
  )
})

const accepts = check => {
  try {
    check()
    return true
  } catch (error) {
    assert.match(error.message, /^Refusing to run E2E/)
    return false
  }
}
const shell = (command, value, env) =>
  spawnSync('bash', ['-c', `. scripts/e2e/e2e-lib.sh; ${command}`, 'bash', value], {
    cwd: root,
    // Without a kubectl of its own the shell function must not ask the one of this computer.
    env: { PATH: `${folder}${delimiter}${process.env.PATH}`, CALLS: calls, ...env },
  }).status === 0

test('decides like scripts/e2e/e2e-lib.sh', () => {
  const contexts = [
    ['clerum-test', true],
    ['minikube', true],
    ['clerum-feat-something-0a1b2c3d', true],
    ['', false],
    ['clerum', false],
    ['clerum-test-2', false],
    ['clerum-production-0a1b2c3d', false],
    ['clerum-feat-0a1b2c3', false],
    ['xclerum-feat-0a1b2c3d', false],
    [foreign, false],
  ]
  for (const allowed of [undefined, '', foreign, `clerum-test,${foreign}`]) {
    const env = allowed === undefined ? {} : { E2E_ALLOWED_CONTEXTS: allowed }
    delete process.env.E2E_ALLOWED_CONTEXTS
    Object.assign(process.env, env)
    for (const [context, byDefault] of contexts) {
      const inTypeScript = accepts(() => requireSafeKubeContext(context))
      assert.equal(
        inTypeScript,
        shell('E2E_KUBECONTEXT=$1; require_safe_kube_context', context, env),
        `${context} with ${allowed}`
      )
      if (!allowed) assert.equal(inTypeScript, byDefault, context)
    }
  }
  delete process.env.E2E_ALLOWED_CONTEXTS

  const port = 8090
  const addresses = [
    [local, true],
    [`${local}:${port}`, true],
    [`https://127.0.0.1:${port}/`, true],
    [`http://[::1]:${port}/path`, true],
    ['', false],
    ['localhost', false],
    [`localhost:${port}`, false],
    ['ftp://localhost', false],
    ['http://localhost.example.com', false],
    ['http://localhost@example.com', false],
    [`http://localhost:${port}@example.com`, false],
    ['http://example.com/localhost', false],
  ]
  delete process.env.E2E_ALLOW_REMOTE
  for (const [address, expected] of addresses) {
    assert.equal(
      accepts(() => requireLocalAddress('FIXTURE', address)),
      expected,
      address
    )
    assert.equal(shell('require_local_address FIXTURE "$1"', address, {}), expected, address)
  }
})

test('does not show the password of an address', () => {
  assert.throws(
    () => requireLocalAddress('FIXTURE', 'https://user:fixture-secret@example.com/path'),
    error => /FIXTURE is example\.com,/.test(error.message) && !/fixture-secret/.test(error.message)
  )
})
