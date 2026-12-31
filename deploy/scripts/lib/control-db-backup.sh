#!/usr/bin/env bash
# What backup-control-postgres.sh writes and verify-backup-control-postgres.sh
# checks: the file names, the facts read from the database, and the digest.

# Consumed by the two scripts that source this file.
# shellcheck disable=SC2034
DUMP_FILE=database.dump
# shellcheck disable=SC2034
ROLES_FILE=roles.sql
# shellcheck disable=SC2034
MANIFEST_FILE=manifest.txt

# One `key=value` row per fact. The same statements run against the source and
# against the restored copy.
# shellcheck disable=SC2034
FACT_KEYS='newest_migration users_rows control_admin_users_rows schema_migrations_rows'
# shellcheck disable=SC2034
FACTS_SQL="SELECT 'newest_migration=' || coalesce((SELECT version FROM public.schema_migrations ORDER BY version COLLATE \"C\" DESC LIMIT 1), '');
SELECT 'users_rows=' || count(*) FROM public.users;
SELECT 'control_admin_users_rows=' || count(*) FROM public.control_admin_users;
SELECT 'schema_migrations_rows=' || count(*) FROM public.schema_migrations;"

sha256_of() { # <file>
  local line
  if command -v sha256sum >/dev/null 2>&1; then
    line="$(sha256sum <"$1")" || return 1
  else
    line="$(shasum -a 256 <"$1")" || return 1
  fi
  printf '%s' "${line%% *}"
}
