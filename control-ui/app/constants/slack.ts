/**
 * Slack's "Create an app" chooser, where "From an app manifest" is one of the
 * options. Configuration rather than copy: it is an external service address,
 * and the edit page renders the same manifest block, so it belongs somewhere
 * both pages can reach instead of inline in one of them.
 */
export const SLACK_NEW_APP_URL = 'https://api.slack.com/apps?new_app=1'

/**
 * The runbook for Slack apps that share a workspace, linked from the warning
 * shown while a Slack channel replies to all messages. Like
 * TEAMS_SETUP_GUIDE_URL, the anchor exists on `main` only from the next
 * promotion onward; until then the link opens the document.
 */
export const SLACK_SHARED_WORKSPACE_RUNBOOK_URL =
  'https://github.com/evenfire-ai/evenfire/blob/main/docs/how-to/connect-slack.md#several-slack-apps-in-one-workspace'

/**
 * Shown while a Slack channel replies to all messages. control-api saves the
 * setting and reports the rule at start; this text is the operator's warning.
 */
export const SLACK_REPLY_TO_ALL_WARNING =
  'This app replies to every message in its conversations. Slack apps that share a workspace must all reply only when mentioned; otherwise one message is answered by several apps.'
