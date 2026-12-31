import { createHash, randomUUID } from 'node:crypto'
import type { ActivationDeployments } from './activationDeployment.js'

/** Nobody has such an address or name, so a test can look for it in every output. */
export const INVITED = 'fixture-zanzibar-invited@example.test'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')

export type OpenThings = Awaited<ReturnType<typeof openEverything>>

/**
 * One of everything that a restored database can have open, for a member and, where an
 * old administrator is given, for them. Each has a neighbour that has ended already.
 */
export async function openEverything(
  here: ActivationDeployments,
  { userId, administrator }: { userId: string; administrator?: { id: string } }
) {
  const insert = async (table: string, row: Record<string, unknown>, key = 'id') => {
    const names = Object.keys(row)
    const { rows } = await here.db.query(
      `INSERT INTO ${table} (${names.join(', ')})
       VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')}) RETURNING ${key}::text AS key`,
      Object.values(row)
    )
    return (rows[0] as { key: string }).key
  }
  const later = new Date(Date.now() + 3_600_000)

  // ── Invitations, resets and address changes ───────────────────────────────
  const invitation = { email: INVITED, role: 'member' }
  for (const purpose of ['member_invitation', 'password_reset', 'admin_desktop_access']) {
    await insert('invitations', { ...invitation, purpose, status: 'pending' })
  }
  await insert('invitations', { ...invitation, purpose: 'member_invitation', status: 'draft' })
  const accepted = await insert('invitations', {
    ...invitation,
    purpose: 'member_invitation',
    status: 'accepted',
    accepted_user_id: userId,
    accepted_at: new Date(),
  })
  const inviter = administrator
    ? { invited_by_admin_id: administrator.id }
    : { invited_by_canonical_admin_user_id: userId, regime: 'canonical' }
  for (const status of ['pending', 'opened']) {
    await insert('control_admin_invitations', {
      email: `${status}-${INVITED}`,
      status,
      ...inviter,
    })
  }
  if (administrator) {
    await insert('control_admin_password_reset_requests', {
      admin_id: administrator.id,
      email: INVITED,
    })
  }
  await insert('control_admin_email_change_requests', {
    email: INVITED,
    ...(administrator
      ? { admin_id: administrator.id }
      : { subject_user_id: userId, subject_password_generation: 1, subject_admin_generation: 1 }),
  })

  // ── Codes and sign-ins that have begun ────────────────────────────────────
  const registration = {
    registration_id: 'fixture',
    configuration_generation: 'fixture',
    expires_at: later,
  }
  await insert(
    'oidc_desktop_sign_in_codes',
    { code_hash: hash('code'), user_id: userId, code_challenge: 'f'.repeat(43), ...registration },
    'code_hash'
  )
  const attempt = {
    ...registration,
    issuer: 'https://provider.example.test',
    client_id: 'fixture',
    redirect_uri: 'https://control.example.test/callback',
    response_mode: 'query',
    purpose: 'identity-proof-v1',
    browser_binding_hash: hash('browser'),
  }
  await insert('oidc_protocol_attempts', {
    ...attempt,
    id: randomUUID(),
    state_hash: hash('pending'),
    status: 'pending',
    pkce_verifier_encrypted: 'fixture',
    nonce_encrypted: 'fixture',
  })
  await insert('oidc_protocol_attempts', {
    ...attempt,
    id: randomUUID(),
    state_hash: hash('redeeming'),
    status: 'redeeming',
    claimed_at: new Date(),
  })
  const subscription = {
    flow: 'device',
    intent: 'connect',
    status: 'pending',
    device_code_encrypted: 'fixture',
    connection_key: 'fixture',
    expires_at: later,
  }
  await insert('codex_subscription_oauth_states', { ...subscription, state: hash('one') })
  await insert('grok_subscription_oauth_states', { ...subscription, state: hash('two') })
  await insert('workflow_approval_medium_challenges', {
    user_id: userId,
    medium: 'telegram',
    provider_user_id: 'fixture',
    code_hash: hash('channel'),
    expires_at: later,
  })

  // ── Workflows ─────────────────────────────────────────────────────────────
  const run = (phase: string, more: Record<string, unknown> = {}) =>
    insert(
      'workflow_runs',
      {
        recipe_namespace: 'fixture',
        recipe_name: `run-${phase.toLowerCase()}`,
        phase,
        actor_type: 'user',
        actor_id: userId,
        trigger_source: 'onDemand',
        ...more,
      },
      'run_id'
    )
  const step = (runId: string, stepId: string, phase: string) =>
    insert('workflow_run_steps', { run_id: runId, step_id: stepId, phase }, 'step_id')
  const runs = {
    pending: await run('Pending'),
    running: await run('Running', { started_at: new Date() }),
    paused: await run('AuthorizationPaused'),
    failed: await run('Failed', { completed_at: new Date() }),
  }
  await step(runs.running, 'done', 'Succeeded')
  await step(runs.running, 'going', 'Running')
  await step(runs.running, 'next', 'Pending')
  await step(runs.failed, 'never', 'Pending')
  const approval = (status: string) =>
    insert('workflow_approval_requests', {
      recipe_namespace: 'fixture',
      recipe_name: 'approved-recipe',
      expires_at: later,
      status,
      target_user_id: userId,
      payload: {},
      idempotency_key: randomUUID(),
    })
  const approvals = {
    pending: await approval('pending'),
    approved: await approval('approved'),
    denied: await approval('denied'),
  }
  const schedule = (name: string, more: Record<string, unknown>) =>
    insert(
      'workflow_schedules',
      {
        recipe_namespace: 'fixture',
        recipe_name: name,
        cron_expression: '0 9 * * *',
        timezone: 'Europe/Madrid',
        next_fire_at: new Date(Date.now() - 3 * 86_400_000),
        enabled: true,
        ...more,
      },
      'schedule_id'
    )
  const schedules = {
    overdue: await schedule('overdue', {}),
    paused: await schedule('paused', { enabled: false }),
    coming: await schedule('coming', { next_fire_at: later }),
    unreadable: await schedule('unreadable', { cron_expression: 'fixture-quagga' }),
  }

  // ── Password checks that were going on ────────────────────────────────────
  const owner = { instance: randomUUID(), host: 'fixture-host', pid: 7 }
  const operation = randomUUID()
  await insert(
    'password_verification_work',
    {
      operation_id: operation,
      owner_instance: owner.instance,
      owner_host: owner.host,
      owner_pid: owner.pid,
    },
    'operation_id'
  )
  const identifier = hash('nobody@example.test')
  await insert('password_identifier_state', { identifier_key: identifier }, 'identifier_key')
  await here.db.query(
    `UPDATE password_identifier_state
        SET provisional_operation = $2, provisional_phase = 'running',
            provisional_scope = 'public_login', provisional_epoch = revision,
            provisional_expires_at_ms = 1, provisional_started_at_ms = 1,
            provisional_owner_instance = $3, provisional_owner_host = $4,
            provisional_owner_pid = $5
      WHERE identifier_key = $1`,
    [identifier, operation, owner.instance, owner.host, owner.pid]
  )
  return { accepted, runs, approvals, schedules, operation, identifier }
}
