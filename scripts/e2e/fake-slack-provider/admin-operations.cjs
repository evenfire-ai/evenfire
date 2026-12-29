'use strict'
// The admin API calls of the lane's access checks. Each one runs inside the
// control-api pod, so the lane needs no port-forward:
//
//   node admin-operations.cjs program <operation> <port> [<input json>]
//
// prints a program that the lane pipes into `kubectl exec -i ... -- node -`.
// The secret of the call is read from stdin and only ever written into that
// program, so it reaches no argument list: for `login` the admin user name and
// password separated by a NUL byte, for every other operation the admin session
// `login` printed.
//
// In the pod the program prints one line and exits 0, or prints the failed call
// (method, path, status and error code, never a body) on stderr and exits 1.
//
// Operations and their input:
//   login                                 prints the admin session
//   set-access   {channel, mode}          saves the channel as the edit page
//                does after an access edit: `accessChange` with the access it
//                read and the new one. `members` is saved with an empty list
//   create-user  {email, name}            prints {id}
//   revoke-agent {userId, agent}          removes the direct grant
//   retire-user  {email, idempotencyKey}  retires the active user with that
//                email; a user that does not exist is not an error, because the
//                lane also calls it when it was stopped before the create

const fs = require('node:fs')

const SESSION_COOKIE = 'control_ui_admin_session'
const REQUEST_TIMEOUT_MS = 10000

function client({ port, session }) {
  return async (method, path, body, headers = {}) => {
    const url = new URL(`/api/v1/admin${path}`, 'http://localhost')
    url.port = String(port)
    const response = await fetch(url, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(session ? { cookie: `${SESSION_COOKIE}=${session}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const text = await response.text()
    let answer = null
    try {
      answer = JSON.parse(text)
    } catch {
      // Not dropped: a refused call is reported by its status below, and an
      // accepted one without JSON is refused here.
      if (response.ok)
        throw new Error(`${method} ${url.pathname}: HTTP ${response.status} without a JSON body`)
    }
    if (!response.ok) {
      const code = [answer?.error, answer?.reason]
        .filter(value => typeof value === 'string')
        .join(' ')
      throw new Error(`${method} ${url.pathname}: HTTP ${response.status} ${code}`.trimEnd())
    }
    return { answer, response }
  }
}

function readAccess(channel) {
  const { hostRef, access = {} } = channel.spec
  return {
    hostRef,
    mode: access.mode === 'workspace' ? 'workspace' : 'members',
    users: access.users || [],
    teams: access.teams || [],
  }
}

const OPERATIONS = {
  async login(call, { username, password }) {
    const { response } = await call('POST', '/auth/login', { username, password })
    const cookie = response.headers
      .getSetCookie()
      .find(value => value.startsWith(`${SESSION_COOKIE}=`))
    const session = cookie ? cookie.slice(SESSION_COOKIE.length + 1).split(';')[0] : ''
    if (!session) throw new Error('the login set no admin session cookie')
    return session
  },

  async 'set-access'(call, { channel, mode }) {
    const path = `/communication-channels/${encodeURIComponent(channel)}`
    const { answer: stored } = await call('GET', path)
    const base = readAccess(stored)
    const shown =
      mode === 'workspace' ? { users: base.users, teams: base.teams } : { users: [], teams: [] }
    const { answer: saved } = await call('PUT', path, {
      spec: { ...stored.spec, access: { mode, ...shown } },
      accessChange: { base, access: mode === 'workspace' ? { mode } : { mode, ...shown } },
    })
    // A server that does not know accessChange also answers 200.
    if (saved.accessChangeApplied !== true) {
      throw new Error(`PUT ${path}: the server did not process accessChange`)
    }
    const after = readAccess((await call('GET', path)).answer)
    if (after.mode !== mode || after.users.length || after.teams.length) {
      throw new Error(
        `${channel} is stored with mode ${after.mode}, ${after.users.length} user(s) and ${after.teams.length} team(s), not ${mode} with an empty list`
      )
    }
    return { channel, mode, grantedEveryone: saved.grantedEveryone ?? null }
  },

  async 'create-user'(call, { email, name }) {
    const { answer } = await call('POST', '/users', { email, name })
    return { id: answer.id }
  },

  async 'revoke-agent'(call, { userId, agent }) {
    const path = `/users/${encodeURIComponent(userId)}/agents`
    const { answer: current } = await call('GET', path)
    if (!current.agentNames.includes(agent)) throw new Error(`the user does not hold ${agent}`)
    const { answer: updated } = await call('PUT', path, {
      agentNames: current.agentNames.filter(name => name !== agent),
      expectedCurrentAgentNames: [...current.agentNames, ...(current.deletedAgentNames || [])],
    })
    if (updated.agentNames.includes(agent)) throw new Error(`the user still holds ${agent}`)
    return { userId, agentNames: updated.agentNames }
  },

  async 'retire-user'(call, { email, idempotencyKey }) {
    const { answer } = await call('GET', `/users?q=${encodeURIComponent(email)}`)
    const user = answer.items.find(item => item.email === email && item.lifecycleState === 'active')
    if (!user) return { retired: null }
    await call(
      'DELETE',
      `/users/${encodeURIComponent(user.id)}`,
      { reason: 'end of the Slack lane run' },
      { 'idempotency-key': idempotencyKey }
    )
    return { retired: user.id }
  },
}

async function run({ operation, port, session, input }) {
  const result = await OPERATIONS[operation](client({ port, session }), input)
  process.stdout.write(`${typeof result === 'string' ? result : JSON.stringify(result)}\n`)
}

function buildProgram(operation, port, inputText, secret) {
  if (!Object.hasOwn(OPERATIONS, operation)) throw new Error(`unknown operation ${operation}`)
  if (!/^\d+$/.test(String(port || ''))) throw new Error(`invalid port ${port}`)
  if (!secret) throw new Error('no secret on stdin')
  const call = { operation, port: Number(port) }
  if (operation === 'login') {
    const [username, password] = secret.split('\0')
    if (!username || !password) throw new Error('login needs <user name> NUL <password> on stdin')
    call.input = { username, password }
  } else {
    call.session = secret
    call.input = JSON.parse(inputText)
  }
  return `globalThis.LANE_ADMIN_CALL = ${JSON.stringify(call)}\n${fs.readFileSync(__filename, 'utf8')}`
}

function report(err) {
  console.error(`admin-operations: ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
}

if (globalThis.LANE_ADMIN_CALL) {
  run(globalThis.LANE_ADMIN_CALL).catch(report)
} else if (require.main === module) {
  const [command, operation, port, inputText] = process.argv.slice(2)
  try {
    if (command !== 'program') {
      throw new Error('usage: admin-operations.cjs program <operation> <port> [<input json>]')
    }
    process.stdout.write(buildProgram(operation, port, inputText, fs.readFileSync(0, 'utf8')))
  } catch (err) {
    report(err)
  }
}

module.exports = { buildProgram }
