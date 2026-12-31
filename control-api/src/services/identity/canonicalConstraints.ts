import type { DbClient } from '../../db.js'
import { rootLogger } from '../../observability/logger.js'

const logger = rootLogger.child({ module: 'canonical-constraints' })

type Db = Pick<DbClient, 'query'>

/**
 * Three rules of the database that hold as soon as member accounts administer
 * the deployment. A deployment with the old accounts has none of them.
 *
 * - `users_email_binding_key`: one address belongs to one account, compared
 *   without capitals and outer spaces. A retired user keeps the address.
 * - `users_admin_generation_guard`: only this trigger raises
 *   `admin_authority_generation`, so evidence of an earlier authority never
 *   counts again. A writer that supplies a number is refused. The one exception
 *   is the command for a restored database, see `raiseVersionsOfMembers`.
 * - `control_admin_users_sealed`: no old administrator account is active.
 */
const EMAIL_KEY = 'users_email_binding_key'
export const GENERATION_GUARD = 'users_admin_generation_guard'
const LEGACY_SEAL = 'control_admin_users_sealed'

// `lifecycle_version` is not in the list: signing out everywhere raises it and
// changes no authority. A new user starts at 1, which is the default. Activation
// gives migrated users a higher number, before it publishes the guard. The
// address is compared with the collation "C" for the reason given at `sameMailbox`.
const GUARD_BODY = `
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.admin_authority_generation IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'admin_authority_generation of a new user is 1'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.admin_authority_generation IS DISTINCT FROM OLD.admin_authority_generation THEN
    RAISE EXCEPTION 'admin_authority_generation is raised by the database only'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.is_administrator IS DISTINCT FROM OLD.is_administrator
     OR NEW.password_hash IS DISTINCT FROM OLD.password_hash
     OR lower(btrim(NEW.email) COLLATE "C") IS DISTINCT FROM lower(btrim(OLD.email) COLLATE "C")
     OR NEW.lifecycle_state IS DISTINCT FROM OLD.lifecycle_state THEN
    NEW.admin_authority_generation := OLD.admin_authority_generation + 1;
  END IF;
  RETURN NEW;
END;
`

// The definitions as PostgreSQL prints them.
const EMAIL_KEY_DEFINITION = `CREATE UNIQUE INDEX ${EMAIL_KEY} ON public.users USING btree (lower(btrim(email)))`
const GUARD_DEFINITION = `CREATE TRIGGER ${GENERATION_GUARD} BEFORE INSERT OR UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION ${GENERATION_GUARD}()`
const SEAL_DEFINITION = `CHECK ((status = 'disabled'::text))`

/** One address belongs to several accounts. It names none of them, because the message is logged. */
export class CanonicalEmailCollisionError extends Error {
  readonly code = 'CANONICAL_EMAIL_COLLISION'

  constructor(readonly collidingAddresses: number) {
    super(
      `CANONICAL_EMAIL_COLLISION: addresses that belong to more than one account: ${collidingAddresses}`
    )
    this.name = 'CanonicalEmailCollisionError'
  }
}

/**
 * Which of the three rules are not in force. One that has the name but not the
 * definition, or is switched off, is missing. The comparison includes the text of
 * the trigger function, so a release that changes it also has to replace it in
 * the databases that have it. The runtime role can call this.
 */
export async function readCanonicalConstraints(
  db: Db
): Promise<{ complete: boolean; missing: string[] }> {
  const result = await db.query(
    `SELECT EXISTS (
              SELECT 1 FROM pg_index i
               WHERE i.indexrelid = to_regclass('public.${EMAIL_KEY}')
                 AND i.indisvalid
                 AND pg_get_indexdef(i.indexrelid) = $1
            ) AS "${EMAIL_KEY}",
            EXISTS (
              SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
               WHERE t.tgrelid = to_regclass('public.users')
                 AND t.tgname = '${GENERATION_GUARD}'
                 AND t.tgenabled = 'O'
                 AND pg_get_triggerdef(t.oid) = $2
                 AND p.prosrc = $3
                 AND NOT p.prosecdef
                 AND p.proconfig = ARRAY['search_path=pg_catalog, public']
            ) AS "${GENERATION_GUARD}",
            EXISTS (
              SELECT 1 FROM pg_constraint c
               WHERE c.conrelid = to_regclass('public.control_admin_users')
                 AND c.conname = '${LEGACY_SEAL}'
                 AND pg_get_constraintdef(c.oid) = $4
            ) AS "${LEGACY_SEAL}"`,
    [EMAIL_KEY_DEFINITION, GUARD_DEFINITION, GUARD_BODY, SEAL_DEFINITION]
  )
  const inForce = result.rows[0] as { [rule: string]: boolean } | undefined
  const missing = [EMAIL_KEY, GENERATION_GUARD, LEGACY_SEAL].filter(
    rule => inForce?.[rule] !== true
  )
  return { complete: missing.length === 0, missing }
}

/**
 * Puts the missing rules in force, in the transaction of the caller. A rollback
 * takes them back.
 *
 * It stops every writer of `users` until the transaction ends, and every reader
 * of `control_admin_users`. If a wrong index has the name of the key, dropping it
 * stops every reader of `users` as well. It sets no time limit: the caller has to set
 * `lock_timeout` and `statement_timeout`. All old administrators have to be
 * disabled before, or PostgreSQL refuses the CHECK.
 */
export async function publishCanonicalConstraints(db: Db): Promise<void> {
  const { missing } = await readCanonicalConstraints(db)
  if (missing.length === 0) return
  await db.query('LOCK TABLE public.users IN SHARE ROW EXCLUSIVE MODE')
  if (missing.includes(EMAIL_KEY)) await publishEmailKey(db)
  if (missing.includes(GENERATION_GUARD)) {
    await db.query(`
      CREATE OR REPLACE FUNCTION public.${GENERATION_GUARD}() RETURNS trigger
        LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public
        AS $guard$${GUARD_BODY}$guard$;
      REVOKE ALL ON FUNCTION public.${GENERATION_GUARD}() FROM PUBLIC;
      CREATE OR REPLACE TRIGGER ${GENERATION_GUARD}
        BEFORE INSERT OR UPDATE ON public.users
        FOR EACH ROW EXECUTE FUNCTION public.${GENERATION_GUARD}();
    `)
  }
  if (missing.includes(LEGACY_SEAL)) {
    await db.query(`
      ALTER TABLE public.control_admin_users
        DROP CONSTRAINT IF EXISTS ${LEGACY_SEAL},
        ADD CONSTRAINT ${LEGACY_SEAL} CHECK (status = 'disabled');
    `)
  }
}

/**
 * The build decides whether two accounts share an address. Its own error names
 * the address, so only the number of them goes on from here. The build also sees
 * rows that are newer than the snapshot of the transaction, and the count does
 * not: it says one at least.
 */
async function publishEmailKey(db: Db): Promise<void> {
  await db.query(`DROP INDEX IF EXISTS public.${EMAIL_KEY}`)
  await db.query('SAVEPOINT canonical_email_key')
  try {
    await db.query(`CREATE UNIQUE INDEX ${EMAIL_KEY} ON public.users (lower(btrim(email)))`)
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== '23505') throw error
    await db.query('ROLLBACK TO SAVEPOINT canonical_email_key')
    const shared = await db.query(
      `SELECT greatest(count(*), 1)::int AS addresses
         FROM (SELECT 1 FROM public.users GROUP BY lower(btrim(email)) HAVING count(*) > 1) a`
    )
    const collision = new CanonicalEmailCollisionError(
      (shared.rows[0] as { addresses: number }).addresses
    )
    logger.error(
      { code: collision.code, collidingAddresses: collision.collidingAddresses },
      'Addresses belong to more than one account'
    )
    throw collision
  }
  await db.query('RELEASE SAVEPOINT canonical_email_key')
}

/**
 * Whether this is an installation with member accounts whose first setup is still
 * to come. A schema from before the record has none.
 */
export async function isFirstSetupPending(db: Db): Promise<boolean> {
  const table = await db.query(
    `SELECT to_regclass('public.identity_authority') IS NOT NULL AS present`
  )
  if ((table.rows[0] as { present: boolean } | undefined)?.present !== true) return false
  const pending = await db.query(
    `SELECT 1 FROM identity_authority WHERE mode = 'canonical' AND setup_state = 'setup_pending'`
  )
  return pending.rows.length > 0
}

/** SQL: the database gives an address to one account at most. */
export const EMAIL_KEY_IN_FORCE = `EXISTS (
          SELECT 1 FROM pg_index
           WHERE indexrelid = to_regclass('public.${EMAIL_KEY}') AND indisunique AND indisvalid
        )`

/**
 * SQL that tells mailboxes apart that `lower()` makes one of: it turns a Kelvin
 * sign into k, and a capital I with a dot into i. The collation "C" lowercases A
 * to Z only. The key itself does not tell them apart, so the second of the two
 * gets no account. That is safe, and to give it the account of the first is not.
 */
export const sameMailbox = (stored: string, given: string) =>
  `lower(btrim(${stored}) COLLATE "C") = lower(btrim(${given}) COLLATE "C")`

/** The same for a lookup that also serves the old accounts: without the key it decides nothing. */
export const sameMailboxWithBindingKey = (stored: string, given: string) =>
  `(NOT ${EMAIL_KEY_IN_FORCE} OR ${sameMailbox(stored, given)})`

/**
 * Whether lowercasing makes the address of another mailbox out of this one, and
 * the key is in force. No account may then be looked up or created with the
 * result. An address with other capitals outside ASCII counts as well.
 */
export async function lowercasesToAnotherMailbox(db: Db, email: string): Promise<boolean> {
  const inAscii = email.replace(/[A-Z]+/g, letters => letters.toLowerCase())
  if (email.toLowerCase() === inAscii) return false
  const result = await db.query(`SELECT ${EMAIL_KEY_IN_FORCE} AS keyed`)
  return (result.rows[0] as { keyed: boolean } | undefined)?.keyed === true
}

/**
 * Locks the account that `users_email_binding_key` gives this address to, and
 * returns its id. Look up the exact address first.
 *
 * Without the key nobody is the answer: two accounts can then differ only in
 * capitals or outer spaces, and neither of them is the account of the address.
 */
export async function lockUserIdByBindingKey(db: Db, email: string): Promise<string | undefined> {
  const result = await db.query(
    `SELECT id
       FROM users
      WHERE lower(btrim(email)) = lower(btrim($1))
        AND ${sameMailbox('email', '$1')}
        AND ${EMAIL_KEY_IN_FORCE}
      FOR NO KEY UPDATE`,
    [email]
  )
  return (result.rows[0] as { id: string } | undefined)?.id
}
