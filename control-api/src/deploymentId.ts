/**
 * The form of the id of an installation, for a new one and for the switch to member
 * accounts. The migration script and the release-floor guard accept the same.
 */
export const DEPLOYMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
