/** The scope a Slack app needs before control-api can link a sender by email. */
export const SLACK_EMAIL_SCOPE = 'users:read.email'

/**
 * The connect guide's section on turning on email linking. The anchor exists
 * on `main` only from the next promotion onward; until then the link opens the
 * document.
 */
export const SLACK_EMAIL_LINKING_RUNBOOK_URL =
  'https://github.com/evenfire-ai/evenfire/blob/main/docs/how-to/connect-slack.md#turn-on-email-linking'
