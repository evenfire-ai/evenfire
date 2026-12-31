import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { GfsSubjectResolutionDeniedError, resolveAuthzContext } from './subjectResolver'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

describeRealPostgres('gfsc subject lifecycle resolution on real PostgreSQL', () => {
  const database = `gfsc_subject_lifecycle_${randomBytes(6).toString('hex')}`
  const userId = randomUUID()
  const adminId = randomUUID()
  const lineageId = randomUUID()
  let adminPool: Pool
  let db: Pool

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    db = new Pool({ connectionString: databaseUrl(adminUrl as string, database) })
    await db.query(`
      CREATE TABLE users (
        id UUID PRIMARY KEY,
        lifecycle_state TEXT NOT NULL,
        lifecycle_version BIGINT NOT NULL
      );
      CREATE TABLE control_admin_users (
        id UUID PRIMARY KEY,
        status TEXT NOT NULL,
        session_version INTEGER NOT NULL
      );
      CREATE TABLE gfs_desktop_operator_links (
        id UUID PRIMARY KEY,
        lineage_id UUID NOT NULL,
        generation INTEGER NOT NULL,
        user_id UUID NOT NULL,
        control_admin_id UUID NOT NULL,
        state TEXT NOT NULL,
        source TEXT NOT NULL
      );
      CREATE TABLE team_members (
        team_id UUID NOT NULL,
        user_id UUID NOT NULL,
        status TEXT NOT NULL
      );
      INSERT INTO users (id, lifecycle_state, lifecycle_version)
      VALUES ('${userId}', 'active', 1);
      INSERT INTO control_admin_users (id, status, session_version)
      VALUES ('${adminId}', 'active', 1);
      INSERT INTO gfs_desktop_operator_links
        (id, lineage_id, generation, user_id, control_admin_id, state, source)
      VALUES ('${randomUUID()}', '${lineageId}', 1, '${userId}', '${adminId}', 'active', 'initial_setup');
    `)
  }, 60_000)

  afterAll(async () => {
    await db?.end()
    if (!adminPool) return
    await adminPool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [database]
    )
    await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    await adminPool.end()
  })

  const userClaims = () => ({
    sub: userId,
    drive: 'main',
    principalType: 'user' as const,
    authGeneration: 1,
  })

  const linkedClaims = () => ({
    sub: adminId,
    drive: 'main',
    principalType: 'control-admin' as const,
    authGeneration: 1,
    brokeredAuthority: {
      desktopUserId: userId,
      controlAdminId: adminId,
      authoritySource: 'linked-admin' as const,
      linkLineageId: lineageId,
      linkGeneration: 1,
      desktopUserGeneration: 1,
    },
  })

  it('allows the current user generation, then denies the same bearer after retirement', async () => {
    await expect(
      resolveAuthzContext(db, { ...userClaims(), scopes: [], pathBindings: [] })
    ).resolves.toMatchObject({
      primarySubject: userId,
      isOperator: false,
    })
    await db.query(
      `UPDATE users SET lifecycle_state = 'retired', lifecycle_version = 2 WHERE id = $1`,
      [userId]
    )
    await expect(
      resolveAuthzContext(db, { ...userClaims(), scopes: [], pathBindings: [] })
    ).rejects.toBeInstanceOf(GfsSubjectResolutionDeniedError)
  })

  it('denies a linked-admin bearer after the active link generation is revoked', async () => {
    await db.query(
      `UPDATE users SET lifecycle_state = 'active', lifecycle_version = 1 WHERE id = $1`,
      [userId]
    )
    await db.query(`UPDATE gfs_desktop_operator_links SET state = 'revoked' WHERE user_id = $1`, [
      userId,
    ])
    await expect(resolveAuthzContext(db, linkedClaims())).rejects.toBeInstanceOf(
      GfsSubjectResolutionDeniedError
    )
  })

  it('denies a linked-admin bearer when the link generation is stale', async () => {
    await db.query(
      `UPDATE users SET lifecycle_state = 'active', lifecycle_version = 1 WHERE id = $1`,
      [userId]
    )
    await db.query(
      `UPDATE control_admin_users SET status = 'active', session_version = 1 WHERE id = $1`,
      [adminId]
    )
    await db.query(
      `UPDATE gfs_desktop_operator_links
       SET state = 'active', generation = 2
       WHERE user_id = $1 AND control_admin_id = $2`,
      [userId, adminId]
    )
    await expect(resolveAuthzContext(db, linkedClaims())).rejects.toBeInstanceOf(
      GfsSubjectResolutionDeniedError
    )
  })

  it('denies a linked-admin bearer when the control-admin session generation is stale', async () => {
    await db.query(
      `UPDATE users SET lifecycle_state = 'active', lifecycle_version = 1 WHERE id = $1`,
      [userId]
    )
    await db.query(
      `UPDATE control_admin_users SET status = 'active', session_version = 1 WHERE id = $1`,
      [adminId]
    )
    await db.query(
      `UPDATE gfs_desktop_operator_links
       SET state = 'active', generation = 1
       WHERE user_id = $1 AND control_admin_id = $2`,
      [userId, adminId]
    )
    await expect(resolveAuthzContext(db, linkedClaims())).resolves.toMatchObject({
      primarySubject: adminId,
      isOperator: true,
    })

    await db.query(`UPDATE control_admin_users SET session_version = 2 WHERE id = $1`, [adminId])
    await expect(resolveAuthzContext(db, linkedClaims())).rejects.toBeInstanceOf(
      GfsSubjectResolutionDeniedError
    )
  })
})

describeRealPostgres('gfsc resolution of administrators on real PostgreSQL', () => {
  const database = `gfsc_administrators_${randomBytes(6).toString('hex')}`
  const lineageId = randomUUID()
  // The administrator, the Desktop user linked to them, and the old account
  // whose link was adopted by the administrator.
  const memberId = randomUUID()
  const desktopUserId = randomUUID()
  const oldAdminId = randomUUID()
  let adminPool: Pool
  let pool: Pool
  let statements: string[] = []
  const db = {
    query: (text: string, values?: unknown[]) => {
      statements.push(text)
      return pool.query(text, values)
    },
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl as string, database) })
    await pool.query(`
      CREATE TABLE identity_authority (singleton BOOLEAN PRIMARY KEY, mode TEXT NOT NULL);
      CREATE TABLE users (
        id UUID PRIMARY KEY,
        lifecycle_state TEXT NOT NULL,
        lifecycle_version BIGINT NOT NULL,
        is_administrator BOOLEAN NOT NULL,
        admin_authority_generation BIGINT NOT NULL
      );
      CREATE TABLE control_admin_users (
        id UUID PRIMARY KEY,
        status TEXT NOT NULL,
        session_version INTEGER NOT NULL
      );
      CREATE TABLE gfs_desktop_operator_links (
        id UUID PRIMARY KEY,
        lineage_id UUID NOT NULL,
        generation INTEGER NOT NULL,
        user_id UUID NOT NULL,
        control_admin_id UUID,
        canonical_admin_user_id UUID,
        state TEXT NOT NULL,
        source TEXT NOT NULL
      );
      CREATE TABLE team_members (team_id UUID NOT NULL, user_id UUID NOT NULL, status TEXT NOT NULL);
    `)
  }, 60_000)

  beforeEach(async () => {
    await pool.query(`
      TRUNCATE identity_authority, users, control_admin_users, gfs_desktop_operator_links;
      INSERT INTO identity_authority VALUES (true, 'canonical');
      INSERT INTO users VALUES
        ('${memberId}', 'active', 5, true, 9007199254740993),
        ('${desktopUserId}', 'active', 3, false, 1);
      INSERT INTO control_admin_users VALUES ('${oldAdminId}', 'disabled', 4);
      INSERT INTO gfs_desktop_operator_links VALUES
        ('${randomUUID()}', '${lineageId}', 2, '${desktopUserId}', '${oldAdminId}', '${memberId}',
         'active', 'initial_setup');
    `)
    statements = []
  })

  afterAll(async () => {
    try {
      await pool?.end()
      // end() does not wait for the server to close the connections, and ending
      // them by force would reach their clients as an unhandled error.
      await vi.waitFor(() => adminPool.query(`DROP DATABASE IF EXISTS "${database}"`), 10_000)
    } finally {
      await adminPool?.end()
    }
  })

  const link = {
    desktopUserId,
    authoritySource: 'linked-admin' as const,
    linkLineageId: lineageId,
    linkGeneration: 2,
    desktopUserGeneration: 3,
  }
  const old = {
    sub: oldAdminId,
    drive: 'main',
    principalType: 'control-admin' as const,
    authGeneration: 4,
  }
  const member = {
    sub: memberId,
    drive: 'main',
    principalType: 'control-admin' as const,
    regime: 'canonical_admin' as const,
    adminGeneration: '9007199254740993',
  }
  const tokens = {
    oldDirect: old,
    oldBrokered: { ...old, brokeredAuthority: { ...link, controlAdminId: oldAdminId } },
    memberDirect: member,
    memberBrokered: { ...member, brokeredAuthority: { ...link, controlAdminId: memberId } },
  }
  type Token = Parameters<typeof resolveAuthzContext>[1]
  const refused = async (claims: Token) => {
    await expect(resolveAuthzContext(db, claims)).rejects.toBeInstanceOf(
      GfsSubjectResolutionDeniedError
    )
  }

  it('gives a member account that administers operator authority under its own name', async () => {
    await expect(resolveAuthzContext(db, tokens.memberDirect, 'request-1')).resolves.toEqual({
      drive: 'main',
      subjects: ['operator:'],
      isOperator: true,
      primarySubject: `canonical_admin:${memberId}`,
      requestId: 'request-1',
    })
    // One statement reads all of it, and none asks the old accounts.
    expect(statements).toHaveLength(1)
    expect(statements.join()).not.toContain('control_admin_users')
  })

  it('gives a Desktop user linked to that account operator authority in its name', async () => {
    await expect(resolveAuthzContext(db, tokens.memberBrokered, 'request-2')).resolves.toEqual({
      drive: 'main',
      subjects: ['operator:'],
      isOperator: true,
      primarySubject: memberId,
      effectiveControlAdminId: `canonical_admin:${memberId}`,
      desktopUserId,
      authoritySource: 'linked-admin',
      requestId: 'request-2',
    })
    expect(statements).toHaveLength(3)
    expect(statements.join()).not.toContain('control_admin_users')
  })

  it('accepts the claims in any letter case', async () => {
    const upper = memberId.toUpperCase()
    const context = await resolveAuthzContext(db, {
      ...tokens.memberBrokered,
      sub: upper,
      brokeredAuthority: {
        ...link,
        controlAdminId: upper,
        desktopUserId: desktopUserId.toUpperCase(),
        linkLineageId: lineageId.toUpperCase(),
      },
    })
    expect(context.effectiveControlAdminId).toBe(`canonical_admin:${memberId}`)
  })

  it('resolves both forms of an old account as long as it is active', async () => {
    await pool.query(`UPDATE control_admin_users SET status = 'active'`)
    await expect(resolveAuthzContext(db, tokens.oldDirect)).resolves.toMatchObject({
      isOperator: true,
      primarySubject: oldAdminId,
    })
    await expect(resolveAuthzContext(db, tokens.oldBrokered)).resolves.toMatchObject({
      isOperator: true,
      effectiveControlAdminId: oldAdminId,
    })
  })

  it('refuses both forms of a disabled old account whose generation still matches', async () => {
    await refused(tokens.oldDirect)
    await refused(tokens.oldBrokered)
    expect(statements).toHaveLength(2)
    expect((await resolveAuthzContext(db, tokens.memberBrokered)).isOperator).toBe(true)
  })

  // Each change alone ends both forms, although an active old account with the
  // administrator's id, generation and link exists the whole time.
  it.each([
    ['the installation is in legacy mode', `UPDATE identity_authority SET mode = 'legacy'`],
    ['there is no authority record', `DELETE FROM identity_authority`],
    ['the account no longer administers', `UPDATE users SET is_administrator = false`],
    [
      'the account is retired',
      `UPDATE users SET lifecycle_state = 'retired' WHERE is_administrator`,
    ],
    [
      'the generation has moved on',
      `UPDATE users SET admin_authority_generation = admin_authority_generation + 1`,
    ],
    ['the account does not exist', `DELETE FROM users WHERE is_administrator`],
  ])('refuses both forms of a member account when %s', async (_name, change) => {
    await pool.query(`INSERT INTO control_admin_users VALUES ('${memberId}', 'active', 4)`)
    await pool.query(`UPDATE gfs_desktop_operator_links SET control_admin_id = '${memberId}'`)
    await resolveAuthzContext(db, tokens.memberBrokered)
    await pool.query(change)
    statements = []
    await refused(tokens.memberDirect)
    await refused(tokens.memberBrokered)
    expect(statements).toHaveLength(2)
    expect(statements.join()).not.toContain('control_admin_users')
  })

  it.each([
    [
      'the Desktop user is retired',
      `UPDATE users SET lifecycle_state = 'retired' WHERE NOT is_administrator`,
    ],
    [
      'the Desktop user has a newer generation',
      `UPDATE users SET lifecycle_version = 4 WHERE NOT is_administrator`,
    ],
    ['the link is revoked', `UPDATE gfs_desktop_operator_links SET state = 'revoked'`],
    ['the link has another source', `UPDATE gfs_desktop_operator_links SET source = 'other'`],
    ['the link has a newer generation', `UPDATE gfs_desktop_operator_links SET generation = 3`],
    [
      'the link has another lineage',
      `UPDATE gfs_desktop_operator_links SET lineage_id = '${randomUUID()}'`,
    ],
    [
      'the link has no member account as parent',
      `UPDATE gfs_desktop_operator_links
          SET canonical_admin_user_id = NULL, control_admin_id = '${memberId}'`,
    ],
    [
      'the link has another member account as parent',
      `UPDATE gfs_desktop_operator_links SET canonical_admin_user_id = '${randomUUID()}'`,
    ],
  ])('refuses the brokered form alone when %s', async (_name, change) => {
    await resolveAuthzContext(db, tokens.memberBrokered)
    await pool.query(change)
    await refused(tokens.memberBrokered)
    expect((await resolveAuthzContext(db, tokens.memberDirect)).isOperator).toBe(true)
  })

  it('gives nothing for the old id of an adopted link, also when a member has that UUID', async () => {
    const asOldId = { ...tokens.memberDirect, sub: oldAdminId, adminGeneration: '1' }
    const linkedAsOldId = {
      ...asOldId,
      brokeredAuthority: { ...link, controlAdminId: oldAdminId },
    }
    await refused(asOldId)
    await refused(linkedAsOldId)
    await pool.query(`INSERT INTO users VALUES ('${oldAdminId}', 'active', 1, false, 1)`)
    await refused(asOldId)
    await refused(linkedAsOldId)
    // Even a member who administers is not the parent of a link that only names
    // their UUID as its old account.
    await pool.query(`UPDATE users SET is_administrator = true WHERE id = '${oldAdminId}'`)
    expect((await resolveAuthzContext(db, asOldId)).isOperator).toBe(true)
    await refused(linkedAsOldId)
  })

  // The parser lets none of these through. The resolver refuses them as well,
  // so a caller that hands on only part of the claims never gains authority.
  it.each([
    ['a regime without its generation', { adminGeneration: undefined }],
    ['a generation without its regime', { regime: undefined }],
    ['a generation of each kind, but no regime', { regime: undefined, authGeneration: 4 }],
    ['an unknown regime', { regime: 'other' }],
    ['a generation of an old account as well', { authGeneration: 4 }],
    ['the principal type of a user', { principalType: 'user' }],
    ['a generation that is not a number', { adminGeneration: 'x' }],
    ['neither regime nor generation', { regime: undefined, adminGeneration: undefined }],
  ])('refuses both forms with %s', async (_name, change) => {
    await pool.query(`INSERT INTO control_admin_users VALUES ('${memberId}', 'active', 4)`)
    await refused({ ...tokens.memberDirect, ...change } as Token)
    await refused({ ...tokens.memberBrokered, ...change } as Token)
    expect((await resolveAuthzContext(db, tokens.memberBrokered)).isOperator).toBe(true)
  })

  it.each(['controlAdminId', 'linkLineageId', 'linkGeneration', 'desktopUserGeneration'] as const)(
    'refuses a brokered token whose %s does not come with it or is another',
    async field => {
      const { brokeredAuthority, ...claims } = tokens.memberBrokered
      const other = field === 'controlAdminId' ? oldAdminId : undefined
      await refused({
        ...claims,
        brokeredAuthority: { ...brokeredAuthority, [field]: other },
      } as Token)
      expect((await resolveAuthzContext(db, tokens.memberBrokered)).isOperator).toBe(true)
    }
  )

  it('reports an unreadable table as a failure, not as a refusal or an old account', async () => {
    await pool.query(`INSERT INTO control_admin_users VALUES ('${memberId}', 'active', 4)`)
    await pool.query('ALTER TABLE identity_authority RENAME TO identity_authority_away')
    try {
      await expect(resolveAuthzContext(db, tokens.memberDirect)).rejects.toMatchObject({
        code: '42P01',
      })
      expect(statements).toHaveLength(1)
    } finally {
      await pool.query('ALTER TABLE identity_authority_away RENAME TO identity_authority')
    }
  })
})
