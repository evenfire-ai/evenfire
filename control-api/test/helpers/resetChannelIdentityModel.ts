import type { Pool } from 'pg'

// Each model owns a disposable database. Between runs only a few rows change,
// but TRUNCATE users CASCADE rewrites even empty dependent tables. Delete the
// fixtures in one implicit transaction. The admin lives in control_admin_users.
// When a model writes another table, include it here unless these deletes
// already remove its rows through a cascading foreign key.
// The retirement FK is RESTRICT, so users must go before their operations.
export async function resetChannelIdentityModel(pool: Pool): Promise<void> {
  await pool.query(`
    DELETE FROM notification_deliveries;
    DELETE FROM workflow_approval_trigger_intents;
    DELETE FROM workflow_approval_requests;
    DELETE FROM external_channel_unmatched_senders;
    DELETE FROM external_channel_lookup_pauses;
    DELETE FROM external_channel_identities;
    DELETE FROM workflow_approval_medium_challenges;
    DELETE FROM workflow_approval_medium_accounts;
    DELETE FROM user_notification_preferences;
    DELETE FROM team_members;
    DELETE FROM user_agents;
    DELETE FROM users;
    DELETE FROM desktop_user_retirement_operations;
    DELETE FROM teams;
  `)
}
