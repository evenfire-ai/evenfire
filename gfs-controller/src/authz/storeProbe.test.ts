import { describe, expect, it } from "vitest";
import { type PingPool, type ProbeClient, createPermissionStoreProbe } from "./storeProbe.js";

/**
 * Issue #775: the readiness store check must detect a rotated database
 * credential on a long-lived pod. The pool masks rotation (idle clients
 * authenticated before the rotation stay alive), so the probe must dial a
 * fresh connection — amortized, success-cached-only, fail-closed.
 */

const DSN = "postgresql://gfs_controller:redacted@db.example:5432/profiles";
const INTERVAL = 60_000;

function fakePool(): PingPool & {
  pings: number;
  failPing: boolean;
  hangConnect: boolean;
  hangQuery: boolean;
  /** connect() resolves only after this many ms (late acquire, NOT a hang). */
  lateConnectMs: number;
  releases: Array<Error | undefined>;
} {
  const makeClient = () => ({
    query: async (_sql: string) => {
      if (pool.hangQuery) return new Promise<never>(() => undefined);
      pool.pings += 1;
      if (pool.failPing) throw new Error("pool exhausted: connection refused");
      return {};
    },
    // The checkout error-event surface; this fake never emits.
    on: () => undefined,
    removeListener: () => undefined,
    release: (err?: Error) => {
      pool.releases.push(err);
    },
  });
  const pool = {
    pings: 0,
    failPing: false,
    hangConnect: false,
    hangQuery: false,
    lateConnectMs: 0,
    releases: [] as Array<Error | undefined>,
    connect: async () => {
      if (pool.hangConnect) return new Promise<never>(() => undefined);
      if (pool.lateConnectMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, pool.lateConnectMs));
      }
      return makeClient();
    },
  };
  return pool;
}

interface FakeClientBehavior {
  connectError?: Error;
  /** connect() never settles — the black-hole partition case. */
  connectHangs?: boolean;
  /** query() never settles — partition AFTER a successful handshake. */
  queryHangs?: boolean;
  canRead?: boolean;
  canAudit?: boolean;
  immutableSchemaReady?: boolean;
  canInsertManifests?: boolean;
  canUpdateManifests?: boolean;
  canDeleteManifests?: boolean;
  canInsertResources?: boolean;
  canUpdateResources?: boolean;
  auditDecisionEvidenceSchemaReady?: boolean;
  auditDecisionEvidenceConstraintsReady?: boolean;
  auditActorCorrelationColumnsReady?: boolean;
  auditActorCorrelationConstraintReady?: boolean;
  authorityUsersColumnsReady?: boolean;
  authorityAdminColumnsReady?: boolean;
  authorityAdminSessionEpochReady?: boolean;
  authorityLinksColumnsReady?: boolean;
  authorityUsersPrivilegesReady?: boolean;
  authorityAdminPrivilegesReady?: boolean;
  authorityLinksPrivilegesReady?: boolean;
  canMutateResources?: boolean;
  canMutateGrants?: boolean;
  canMutateShares?: boolean;
  canMutateManifests?: boolean;
  canMutateAudit?: boolean;
  canUpdateAuditSequence?: boolean;
  /** What the second statement finds. Absent: the role cannot read the mode. */
  administrators?: { canonical?: boolean; columnsReady?: boolean } | { queryError: Error };
  queryError?: Error;
}

function fakeClientFactory(behavior: FakeClientBehavior): {
  factory: (cs: string) => ProbeClient;
  created: () => number;
  ends: () => number;
  lastDsn: () => string | null;
  lastSql: () => string | null;
  queries: () => number;
} {
  let created = 0;
  let queries = 0;
  let ends = 0;
  let lastDsn: string | null = null;
  let lastSql: string | null = null;
  const factory = (cs: string): ProbeClient => {
    created += 1;
    lastDsn = cs;
    return {
      connect: async () => {
        if (behavior.connectHangs) return new Promise<never>(() => undefined);
        if (behavior.connectError) throw behavior.connectError;
      },
      query: async (sql: string) => {
        lastSql = sql;
        queries += 1;
        if (behavior.queryHangs) return new Promise<never>(() => undefined);
        if (behavior.queryError) throw behavior.queryError;
        if (behavior.administrators && sql.includes("FROM identity_authority")) {
          if ("queryError" in behavior.administrators) throw behavior.administrators.queryError;
          const { canonical, columnsReady } = behavior.administrators;
          return {
            rows:
              canonical === undefined
                ? []
                : [{ is_canonical: canonical, administrator_columns_ready: columnsReady }],
          };
        }
        return {
          rows: [
            {
              can_read: behavior.canRead !== false,
              can_audit: behavior.canAudit !== false,
              can_read_blob_key: behavior.immutableSchemaReady !== false,
              can_read_digest: behavior.immutableSchemaReady !== false,
              can_read_manifests: behavior.immutableSchemaReady !== false,
              resource_schema_ready: behavior.immutableSchemaReady !== false,
              manifest_schema_ready: behavior.immutableSchemaReady !== false,
              can_insert_manifests: behavior.canInsertManifests !== false,
              can_update_manifests: behavior.canUpdateManifests !== false,
              can_delete_manifests: behavior.canDeleteManifests !== false,
              can_insert_resources: behavior.canInsertResources !== false,
              can_update_resources: behavior.canUpdateResources !== false,
              audit_decision_evidence_schema_ready:
                behavior.auditDecisionEvidenceSchemaReady !== false,
              audit_decision_evidence_constraints_ready:
                behavior.auditDecisionEvidenceConstraintsReady !== false,
              audit_actor_correlation_columns_ready:
                behavior.auditActorCorrelationColumnsReady !== false,
              audit_actor_correlation_constraint_ready:
                behavior.auditActorCorrelationConstraintReady !== false,
              authority_users_columns_ready: behavior.authorityUsersColumnsReady !== false,
              authority_admin_columns_ready: behavior.authorityAdminColumnsReady !== false,
              authority_admin_session_epoch_ready: behavior.authorityAdminSessionEpochReady !== false,
              authority_links_columns_ready: behavior.authorityLinksColumnsReady !== false,
              authority_users_privileges_ready: behavior.authorityUsersPrivilegesReady !== false,
              authority_admin_privileges_ready: behavior.authorityAdminPrivilegesReady !== false,
              authority_links_privileges_ready: behavior.authorityLinksPrivilegesReady !== false,
              authority_mode_readable: behavior.administrators !== undefined,
              can_mutate_resources: behavior.canMutateResources === true,
              can_mutate_grants: behavior.canMutateGrants === true,
              can_mutate_shares: behavior.canMutateShares === true,
              can_mutate_manifests: behavior.canMutateManifests === true,
              can_mutate_audit: behavior.canMutateAudit === true,
              can_update_audit_sequence: behavior.canUpdateAuditSequence === true,
            },
          ],
        };
      },
      end: async () => {
        ends += 1;
      },
      // The client error-event surface; this fake never emits.
      on: () => undefined,
      removeListener: () => undefined,
    };
  };
  return {
    factory,
    created: () => created,
    ends: () => ends,
    lastDsn: () => lastDsn,
    lastSql: () => lastSql,
    queries: () => queries,
  };
}

describe("createPermissionStoreProbe", () => {
  it("rejects when the fresh connection fails to authenticate (rotated credential)", async () => {
    const { factory } = fakeClientFactory({
      connectError: new Error('password authentication failed for user "gfs_controller"'),
    });
    const probe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "reader",
      clientFactory: factory,
      now: () => 0,
    });
    await expect(probe()).rejects.toThrow(/password authentication failed/);
  });

  // Each role's base grants come from a different migration, so the hint must
  // name the one that actually granted the missing privilege to that role.
  it.each([
    ["writer", "0048_gfs_permission_store"],
    ["reader", "0072_gfs_reader_database_role"],
  ] as const)(
    "rejects a %s lacking SELECT on gfs_resources with its own grant migration hint",
    async (storageRole, grantMigration) => {
      const { factory } = fakeClientFactory({ canRead: false });
      const probe = createPermissionStoreProbe({
        pool: fakePool(),
        connectionString: DSN,
        intervalMs: INTERVAL,
        storageRole,
        clientFactory: factory,
        now: () => 0,
      });
      await expect(probe()).rejects.toThrow(
        new RegExp(
          `lacks SELECT on gfs_resources \\(control-api migration ${grantMigration} not applied, ` +
            "or 0074_gfs_runtime_role_exact_contract grants drifted\\?\\)"
        )
      );
    }
  );

  it.each([
    ["writer", "0048_gfs_permission_store"],
    ["reader", "0072_gfs_reader_database_role"],
  ] as const)(
    "rejects a %s lacking INSERT on gfs_audit (chronic per-request 503 mode) with its own grant migration hint",
    async (storageRole, grantMigration) => {
      const { factory } = fakeClientFactory({ canAudit: false });
      const probe = createPermissionStoreProbe({
        pool: fakePool(),
        connectionString: DSN,
        intervalMs: INTERVAL,
        storageRole,
        clientFactory: factory,
        now: () => 0,
      });
      await expect(probe()).rejects.toThrow(
        new RegExp(
          `lacks INSERT on gfs_audit \\(audit-write failures would 503 every request; ` +
            `control-api migration ${grantMigration} not applied, ` +
            "or 0074_gfs_runtime_role_exact_contract grants drifted\\?\\)"
        )
      );
    }
  );

  it("rejects a pre-0071_gfs_immutable_blob_generations reader schema before serving requests", async () => {
    const { factory } = fakeClientFactory({ immutableSchemaReady: false });
    const probe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "reader",
      clientFactory: factory,
      now: () => 0,
    });
    await expect(probe()).rejects.toThrow(
      /migration 0071_gfs_immutable_blob_generations not applied, or 0074_gfs_runtime_role_exact_contract grants drifted\?/
    );
  });

  it.each([
    ["schema", { auditDecisionEvidenceSchemaReady: false }],
    ["constraint set", { auditDecisionEvidenceConstraintsReady: false }],
  ] satisfies Array<[string, FakeClientBehavior]>)(
    "rejects readiness before 0073_gfs_audit_decision_evidence when the audit decision-evidence %s is missing",
    async (_part, behavior) => {
      const { factory } = fakeClientFactory(behavior);
      const probe = createPermissionStoreProbe({
        pool: fakePool(),
        connectionString: DSN,
        intervalMs: INTERVAL,
        storageRole: "reader",
        clientFactory: factory,
        now: () => 0,
      });
      await expect(probe()).rejects.toThrow(/migration 0073_gfs_audit_decision_evidence /);
    }
  );

  it("keeps reader readiness independent of the writer-only manifest schema", async () => {
    const probeClient = fakeClientFactory({});
    const probe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "reader",
      clientFactory: probeClient.factory,
      now: () => 0,
    });
    await expect(probe()).resolves.toBeUndefined();
    expect(probeClient.lastSql()).not.toContain("manifest_schema_ready");
    expect(probeClient.lastSql()).not.toContain("candidate_kind, state");
    expect(probeClient.lastSql()).toContain("FROM pg_attribute");
    expect(probeClient.lastSql()).toContain("'cached_authorization_source'");
    expect(probeClient.lastSql()).toContain("gfs_audit_record_type_fields_valid");
  });

  it("rejects readiness when migration 0096_control_admin_session_version_default default or backfill is incomplete", async () => {
    const { factory } = fakeClientFactory({ authorityAdminSessionEpochReady: false });
    const probe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "reader",
      clientFactory: factory,
      now: () => 0,
    });
    await expect(probe()).rejects.toThrow(/migrations 0095_gfs_lifecycle_authority_projection\/0096_control_admin_session_version_default /);
  });

  it.each([
    ["resource mutation", { canMutateResources: true }],
    ["grant mutation", { canMutateGrants: true }],
    ["share mutation", { canMutateShares: true }],
    ["manifest mutation", { canMutateManifests: true }],
    ["non-append audit mutation", { canMutateAudit: true }],
    ["audit sequence update", { canUpdateAuditSequence: true }],
  ] satisfies Array<[string, FakeClientBehavior]>)(
    "rejects a reader granted forbidden %s privileges",
    async (_privilege, behavior) => {
      const { factory } = fakeClientFactory(behavior);
      const probe = createPermissionStoreProbe({
        pool: fakePool(),
        connectionString: DSN,
        intervalMs: INTERVAL,
        storageRole: "reader",
        clientFactory: factory,
        now: () => 0,
      });
      await expect(probe()).rejects.toThrow(/reader has forbidden GFS mutation privileges.*migration 0074_gfs_runtime_role_exact_contract /s);
    }
  );

  describe.each(["reader", "writer"] as const)("%s and the columns of member administrators", (storageRole) => {
    const probeWith = (administrators: FakeClientBehavior["administrators"]) => {
      const client = fakeClientFactory({ administrators });
      const probe = createPermissionStoreProbe({
        pool: fakePool(),
        connectionString: DSN,
        intervalMs: INTERVAL,
        storageRole,
        clientFactory: client.factory,
        now: () => 0,
      });
      return { client, probe };
    };

    it("does not ask for them on a schema that has no readable mode", async () => {
      const { client, probe } = probeWith(undefined);
      await expect(probe()).resolves.toBeUndefined();
      expect(client.queries()).toBe(1);
    });

    it.each([
      ["in legacy mode", { canonical: false, columnsReady: false }],
      ["without an authority record", {}],
      ["in canonical mode with all of them", { canonical: true, columnsReady: true }],
    ])("is ready %s", async (_name, administrators) => {
      const { client, probe } = probeWith(administrators);
      await expect(probe()).resolves.toBeUndefined();
      expect(client.queries()).toBe(2);
      expect(client.ends()).toBe(1);
    });

    it("is not ready in canonical mode without them, and asks again at once", async () => {
      const { client, probe } = probeWith({ canonical: true, columnsReady: false });
      await expect(probe()).rejects.toThrow(/member administrators/);
      await expect(probe()).rejects.toThrow(/member administrators/);
      expect(client.created()).toBe(2);
      expect(client.ends()).toBe(2);
    });

    it("is not ready when a readable mode cannot be read after all", async () => {
      const { probe } = probeWith({ queryError: new Error("relation is gone") });
      await expect(probe()).rejects.toThrow(/relation is gone/);
    });
  });

  it("does not apply reader-only negative privilege checks to the writer", async () => {
    const { factory } = fakeClientFactory({
      canMutateResources: true,
      canMutateManifests: true,
    });
    const probe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "writer",
      clientFactory: factory,
      now: () => 0,
    });
    await expect(probe()).resolves.toBeUndefined();
  });

  it.each(["actor_on_behalf_of", "desktop_user_id", "authority_source"] as const)(
    "rejects readiness before 0092_gfs_audit_actor_correlation when the required %s audit column is absent or drifted",
    async (_column) => {
      const { factory } = fakeClientFactory({ auditActorCorrelationColumnsReady: false });
      const probe = createPermissionStoreProbe({
        pool: fakePool(),
        connectionString: DSN,
        intervalMs: INTERVAL,
        storageRole: "reader",
        clientFactory: factory,
        now: () => 0,
      });
      await expect(probe()).rejects.toThrow(/migration 0092_gfs_audit_actor_correlation /);
    }
  );

  it.each([
    ["users columns", { authorityUsersColumnsReady: false }],
    ["admin columns", { authorityAdminColumnsReady: false }],
    ["link columns", { authorityLinksColumnsReady: false }],
    ["users privileges", { authorityUsersPrivilegesReady: false }],
    ["admin privileges", { authorityAdminPrivilegesReady: false }],
    ["link privileges", { authorityLinksPrivilegesReady: false }],
  ] satisfies Array<[string, FakeClientBehavior]>)(
    "rejects readiness when the 0095_gfs_lifecycle_authority_projection authority projection is missing (%s)",
    async (_projection, behavior) => {
      const { factory } = fakeClientFactory(behavior);
      const probe = createPermissionStoreProbe({
        pool: fakePool(),
        connectionString: DSN,
        intervalMs: INTERVAL,
        storageRole: "reader",
        clientFactory: factory,
        now: () => 0,
      });
      await expect(probe()).rejects.toThrow(
        /migrations 0095_gfs_lifecycle_authority_projection\/0096_control_admin_session_version_default /
      );
    }
  );

  it.each(["reader", "writer"] as const)(
    "rejects a %s when migration 0092_gfs_audit_actor_correlation audit actor-correlation constraints are missing or unvalidated",
    async (storageRole) => {
      const { factory } = fakeClientFactory({ auditActorCorrelationConstraintReady: false });
      const probe = createPermissionStoreProbe({
        pool: fakePool(),
        connectionString: DSN,
        intervalMs: INTERVAL,
        storageRole,
        clientFactory: factory,
        now: () => 0,
      });
      await expect(probe()).rejects.toThrow(/migration 0092_gfs_audit_actor_correlation /);
    }
  );

  it.each([
    ["manifest INSERT", { canInsertManifests: false }],
    ["manifest UPDATE", { canUpdateManifests: false }],
    ["manifest DELETE", { canDeleteManifests: false }],
    ["resource INSERT", { canInsertResources: false }],
    ["resource UPDATE", { canUpdateResources: false }],
  ] satisfies Array<[string, FakeClientBehavior]>)(
    "rejects a writer missing only %s",
    async (_privilege, behavior) => {
      const { factory } = fakeClientFactory(behavior);
      const probe = createPermissionStoreProbe({
        pool: fakePool(),
        connectionString: DSN,
        intervalMs: INTERVAL,
        storageRole: "writer",
        clientFactory: factory,
        now: () => 0,
      });
      await expect(probe()).rejects.toThrow(
        /writer lacks.*migration 0071_gfs_immutable_blob_generations not applied, or 0074_gfs_runtime_role_exact_contract grants drifted\?/s
      );
    }
  );

  it("pins the coherence canary SQL to both least-privilege grants", async () => {
    // Regression guard: gutting COHERENCE_SQL (e.g. SELECT true AS can_read...)
    // must fail here even though every behavior test uses a fake client.
    const probeClient = fakeClientFactory({});
    const probe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "writer",
      clientFactory: probeClient.factory,
      now: () => 0,
    });
    await probe();
    const sql = probeClient.lastSql() ?? "";
    expect(sql).toContain("has_table_privilege");
    expect(sql).toMatch(/gfs_resources'\s*,\s*'SELECT'/);
    expect(sql).toMatch(/gfs_audit'\s*,\s*'INSERT'/);
    expect(sql).toContain("gfs_blob_manifests");
    expect(sql).toContain("blob_key, content_sha256 FROM gfs_resources WHERE false");
    expect(sql).toMatch(/gfs_blob_manifests'\s*,\s*'INSERT'/);
    expect(sql).toMatch(/gfs_blob_manifests'\s*,\s*'UPDATE'/);
    expect(sql).toMatch(/gfs_blob_manifests'\s*,\s*'DELETE'/);
    expect(sql).toMatch(/gfs_resources'\s*,\s*'INSERT'/);
    expect(sql).toMatch(/gfs_resources'\s*,\s*'UPDATE'/);
    expect(sql).toContain("FROM pg_attribute");
    expect(sql).toContain("'record_type'");
    expect(sql).toContain("'actor_on_behalf_of'");
    expect(sql).toContain("'desktop_user_id'");
    expect(sql).toContain("'authority_source'");
    expect(sql).toContain("'matched_subject'");
    expect(sql).toContain("'authorization_source'");
    expect(sql).toContain("'cached_authorization_source'");
    expect(sql).toContain("'mutation_outcome'");
    expect(sql).toContain("gfs_audit_record_type_valid");
    expect(sql).toContain("gfs_audit_authorization_source_valid");
    expect(sql).toContain("gfs_audit_cached_authorization_source_valid");
    expect(sql).toContain("gfs_audit_mutation_outcome_valid");
    expect(sql).toContain("gfs_audit_record_type_fields_valid");
    expect(sql).toContain("gfs_audit_actor_correlation_valid");
    expect(sql).toContain("convalidated");
    expect(sql).toContain("pg_get_constraintdef");
    expect(sql).toContain("actor_on_behalf_ofISNULL");
    expect(sql).toContain("actor_on_behalf_ofISNOTNULL");
    expect(sql).toContain("authority_source=''user-session''");
    expect(sql).toContain("authority_source=''linked-admin''");
    expect(sql).toContain("desktop_user_idISNULL");
    expect(sql).toContain("NOT attnotnull");
    expect(sql).toContain("authority_users_columns_ready");
    expect(sql).toContain("authority_admin_columns_ready");
    expect(sql).toContain("authority_admin_session_epoch_ready");
    expect(sql).toContain("authority_links_columns_ready");
    expect(sql).toContain("authority_users_privileges_ready");
    expect(sql).toContain("authority_admin_privileges_ready");
    expect(sql).toContain("authority_links_privileges_ready");
    expect(sql).toContain("lifecycle_version");
    expect(sql).toContain("gfs_desktop_operator_links");
    expect(sql).not.toContain("can_mutate_resources");
    expect(sql).not.toContain("can_update_audit_sequence");
  });

  it("pins the reader coherence canary to every forbidden mutation class", async () => {
    const probeClient = fakeClientFactory({});
    const probe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "reader",
      clientFactory: probeClient.factory,
      now: () => 0,
    });
    await probe();
    const sql = probeClient.lastSql() ?? "";
    expect(sql).toMatch(/gfs_resources'\s*,\s*'INSERT, UPDATE, DELETE, TRUNCATE'/);
    expect(sql).toMatch(/gfs_grants'\s*,\s*'INSERT, UPDATE, DELETE, TRUNCATE'/);
    expect(sql).toMatch(/gfs_shares'\s*,\s*'INSERT, UPDATE, DELETE, TRUNCATE'/);
    expect(sql).toMatch(/gfs_blob_manifests'\s*,\s*'INSERT, UPDATE, DELETE, TRUNCATE'/);
    expect(sql).toMatch(/gfs_audit'\s*,\s*'UPDATE, DELETE, TRUNCATE'/);
    expect(sql).toMatch(/gfs_audit_sequence_no_seq'\s*,\s*'UPDATE'/);
  });

  it("bounds a hanging coherence QUERY with the probe timeout", async () => {
    const hanging = fakeClientFactory({ queryHangs: true });
    const probe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      connectTimeoutMs: 20,
      storageRole: "reader",
      clientFactory: hanging.factory,
      now: () => 0,
    });
    await expect(probe()).rejects.toThrow(/coherence query timed out after 20ms/);
    expect(hanging.ends()).toBe(1);
  });

  it("releases a pool client whose acquire resolves only AFTER the probe timed out", async () => {
    // The orphan case: the deadline wins the race, then the underlying
    // pool.connect() succeeds later (partition clears). The late client MUST
    // be handed back or the pool leaks one slot per probe cycle.
    const pool = fakePool();
    pool.lateConnectMs = 40;
    const { factory } = fakeClientFactory({});
    const probe = createPermissionStoreProbe({
      pool,
      connectionString: DSN,
      intervalMs: INTERVAL,
      connectTimeoutMs: 10,
      storageRole: "reader",
      clientFactory: factory,
      now: () => 0,
    });
    await expect(probe()).rejects.toThrow(/pool ping timed out after 10ms/);
    expect(pool.releases).toHaveLength(0); // not settled yet
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(pool.releases).toHaveLength(1); // late acquire returned to the pool
    expect(pool.releases[0]).toBeUndefined(); // clean release, not a destroy
  });

  it("DESTROYS the pooled client when the ping query hangs (release with error)", async () => {
    // A connection with an in-flight query must not go back into rotation.
    const pool = fakePool();
    pool.hangQuery = true;
    const { factory } = fakeClientFactory({});
    const probe = createPermissionStoreProbe({
      pool,
      connectionString: DSN,
      intervalMs: INTERVAL,
      connectTimeoutMs: 15,
      storageRole: "reader",
      clientFactory: factory,
      now: () => 0,
    });
    await expect(probe()).rejects.toThrow(/pool ping timed out after 15ms/);
    expect(pool.releases).toHaveLength(1);
    expect(pool.releases[0]).toBeInstanceOf(Error); // destroy, not reuse
  });

  it("bounds a hanging POOL ping with the probe timeout (full-partition case)", async () => {
    const pool = fakePool();
    pool.hangConnect = true;
    const { factory, created } = fakeClientFactory({});
    const probe = createPermissionStoreProbe({
      pool,
      connectionString: DSN,
      intervalMs: INTERVAL,
      connectTimeoutMs: 20,
      storageRole: "reader",
      clientFactory: factory,
      now: () => 0,
    });
    await expect(probe()).rejects.toThrow(/pool ping timed out after 20ms/);
    expect(created()).toBe(0); // fails before ever dialing a fresh client
  });

  it("bounds a black-hole connect with the probe timeout and still closes the client", async () => {
    const hanging = fakeClientFactory({ connectHangs: true });
    const probe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      connectTimeoutMs: 20,
      storageRole: "reader",
      clientFactory: hanging.factory,
      now: () => 0,
    });
    await expect(probe()).rejects.toThrow(/permission store connect timed out after 20ms/);
    expect(hanging.ends()).toBe(1); // the dangling attempt is torn down, not leaked
  });

  it("amortizes the fresh probe within intervalMs while the pool ping still runs", async () => {
    let t = 1_000;
    const pool = fakePool();
    const { factory, created } = fakeClientFactory({});
    const probe = createPermissionStoreProbe({
      pool,
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "reader",
      clientFactory: factory,
      now: () => t,
    });
    await probe();
    t += INTERVAL - 1;
    await probe();
    expect(created()).toBe(1); // fresh probe amortized
    expect(pool.pings).toBe(2); // pool ping never skipped
  });

  it("re-runs the fresh probe after intervalMs elapses", async () => {
    let t = 1_000;
    const { factory, created } = fakeClientFactory({});
    const probe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "reader",
      clientFactory: factory,
      now: () => t,
    });
    await probe();
    t += INTERVAL;
    await probe();
    expect(created()).toBe(2);
  });

  it("never caches a failure: an immediate retry dials a new connection", async () => {
    const { factory, created } = fakeClientFactory({
      connectError: new Error("password authentication failed"),
    });
    const probe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "reader",
      clientFactory: factory,
      now: () => 0,
    });
    await expect(probe()).rejects.toThrow();
    await expect(probe()).rejects.toThrow();
    expect(created()).toBe(2); // no time advanced, yet the probe retried
  });

  it("rejects on pool ping failure even when the fresh probe recently succeeded", async () => {
    let t = 1_000;
    const pool = fakePool();
    const { factory } = fakeClientFactory({});
    const probe = createPermissionStoreProbe({
      pool,
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "reader",
      clientFactory: factory,
      now: () => t,
    });
    await probe(); // fresh probe succeeds and is cached
    pool.failPing = true;
    t += 1;
    await expect(probe()).rejects.toThrow(/connection refused/);
  });

  it("always closes the ephemeral client, on success and on failure", async () => {
    const success = fakeClientFactory({});
    const okProbe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "reader",
      clientFactory: success.factory,
      now: () => 0,
    });
    await okProbe();
    expect(success.ends()).toBe(1);
    expect(success.lastDsn()).toBe(DSN);

    const failing = fakeClientFactory({ queryError: new Error("boom") });
    const failProbe = createPermissionStoreProbe({
      pool: fakePool(),
      connectionString: DSN,
      intervalMs: INTERVAL,
      storageRole: "reader",
      clientFactory: failing.factory,
      now: () => 0,
    });
    await expect(failProbe()).rejects.toThrow(/boom/);
    expect(failing.ends()).toBe(1);
  });
});
