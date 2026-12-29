// Slack Events API bodies for the BUG-344 share scenarios: two Socket Mode apps A and B in
// one private channel. The structure (keys, nesting and value shapes) is copied from a Slack
// capture; the team, channel, user, bot and app ids, the person's name and username, the
// workspace domain, the avatar URL and event_context are synthetic. Each constant keeps only
// the event fields (type, team_id, api_app_id, event_id, event_time, event, authorizations,
// is_ext_shared_channel, event_context); the verification token is not included.

export const SHARE_CAPTURE_TEAM_ID = 'T0FIXTURE01'
export const SHARE_CAPTURE_CHANNEL_ID = 'C0FIXTURE01'
export const SHARE_CAPTURE_HUMAN_USER_ID = 'U0FIXHUMAN1'
/** App A's bot user id. */
export const SHARE_CAPTURE_BOT_A_USER_ID = 'U0FIXBOTA01'
/** App B's bot user id. */
export const SHARE_CAPTURE_BOT_B_USER_ID = 'U0FIXBOTB01'

/** App A: #1, bot A posts. */
export const CAPTURE_A_BOT_POST: Readonly<Record<string, unknown>> = {
  "type": "event_callback",
  "team_id": "T0FIXTURE01",
  "api_app_id": "A0FIXAPPA01",
  "event_id": "Ev0CNWMXSSUA",
  "event_time": 1796239528,
  "event": {
    "type": "message",
    "user": "U0FIXBOTA01",
    "ts": "1796239528.437909",
    "bot_id": "B0FIXBOTA01",
    "app_id": "A0FIXAPPA01",
    "text": "Stage 1 capture: message posted by bot A",
    "team": "T0FIXTURE01",
    "bot_profile": {
      "id": "B0FIXBOTA01",
      "deleted": false,
      "name": "PR21 Capture A",
      "updated": 1795964433,
      "app_id": "A0FIXAPPA01",
      "user_id": "U0FIXBOTA01",
      "icons": {
        "image_36": "https://a.slack-edge.com/80588/img/plugins/app/bot_36.png",
        "image_48": "https://a.slack-edge.com/80588/img/plugins/app/bot_48.png",
        "image_72": "https://a.slack-edge.com/80588/img/plugins/app/service_72.png"
      },
      "team_id": "T0FIXTURE01"
    },
    "blocks": [
      {
        "type": "rich_text",
        "block_id": "JjeK",
        "elements": [
          {
            "type": "rich_text_section",
            "elements": [
              {
                "type": "text",
                "text": "Stage 1 capture: message posted by bot A"
              }
            ]
          }
        ]
      }
    ],
    "channel": "C0FIXTURE01",
    "event_ts": "1796239528.437909",
    "channel_type": "group"
  },
  "authorizations": [
    {
      "enterprise_id": null,
      "team_id": "T0FIXTURE01",
      "user_id": "U0FIXBOTA01",
      "is_bot": true,
      "is_enterprise_install": false
    }
  ],
  "is_ext_shared_channel": false,
  "event_context": "4-eyJldCI6Im1lc3NhZ2UiLCJ0aWQiOiJUMEZJWFRVUkUwMSIsImFpZCI6IkEwRklYQVBQQTAxIiwiY2lkIjoiQzBGSVhUVVJFMDEifQ"
}

/** App A: #2, the human message that is forwarded. */
export const CAPTURE_A_ORIGINAL: Readonly<Record<string, unknown>> = {
  "type": "event_callback",
  "team_id": "T0FIXTURE01",
  "api_app_id": "A0FIXAPPA01",
  "event_id": "Ev0CP0JS8GLU",
  "event_time": 1796239545,
  "event": {
    "type": "message",
    "user": "U0FIXHUMAN1",
    "ts": "1796239545.456449",
    "client_msg_id": "30fcd3b3-1496-49f1-af09-b147ed6a8eb0",
    "text": "BUG-344 original",
    "team": "T0FIXTURE01",
    "blocks": [
      {
        "type": "rich_text",
        "block_id": "j2FlY",
        "elements": [
          {
            "type": "rich_text_section",
            "elements": [
              {
                "type": "text",
                "text": "BUG-344 original"
              }
            ]
          }
        ]
      }
    ],
    "channel": "C0FIXTURE01",
    "event_ts": "1796239545.456449",
    "channel_type": "group"
  },
  "authorizations": [
    {
      "enterprise_id": null,
      "team_id": "T0FIXTURE01",
      "user_id": "U0FIXBOTA01",
      "is_bot": true,
      "is_enterprise_install": false
    }
  ],
  "is_ext_shared_channel": false,
  "event_context": "4-eyJldCI6Im1lc3NhZ2UiLCJ0aWQiOiJUMEZJWFRVUkUwMSIsImFpZCI6IkEwRklYQVBQQTAxIiwiY2lkIjoiQzBGSVhUVVJFMDEifQ"
}

/** App A: #3, forward of #2 without a comment. */
export const CAPTURE_A_SHARE_NO_COMMENT: Readonly<Record<string, unknown>> = {
  "type": "event_callback",
  "team_id": "T0FIXTURE01",
  "api_app_id": "A0FIXAPPA01",
  "event_id": "Ev0CNRK0TRA9",
  "event_time": 1796239569,
  "event": {
    "type": "message",
    "user": "U0FIXHUMAN1",
    "ts": "1796239569.564939",
    "client_msg_id": "fb32de51-b1bb-4c9b-a01a-a860ea576f2d",
    "text": "",
    "team": "T0FIXTURE01",
    "attachments": [
      {
        "fallback": "[December 2nd, 2026 8:25 PM] fixture.person: BUG-344 original",
        "blocks": [
          {
            "type": "rich_text",
            "block_id": "j2FlY",
            "elements": [
              {
                "type": "rich_text_section",
                "elements": [
                  {
                    "type": "text",
                    "text": "BUG-344 original"
                  }
                ]
              }
            ]
          }
        ],
        "author_id": "U0FIXHUMAN1",
        "author_subname": "Fixture Person",
        "is_msg_unfurl": true,
        "ts": "1796239545.456449",
        "channel_id": "C0FIXTURE01",
        "channel_team": "T0FIXTURE01",
        "text": "BUG-344 original",
        "author_name": "Fixture Person",
        "author_link": "https://fixture-workspace.slack.com/team/U0FIXHUMAN1",
        "author_icon": "https://avatars.slack-edge.com/2026-01-01/1000000000001_0123456789abcdef0123_48.jpg",
        "mrkdwn_in": [
          "text"
        ],
        "color": "D0D0D0",
        "is_share": true,
        "from_url": "https://fixture-workspace.slack.com/archives/C0FIXTURE01/p1796239545456449",
        "id": 1,
        "footer": "Slack Conversation"
      }
    ],
    "channel": "C0FIXTURE01",
    "event_ts": "1796239569.564939",
    "channel_type": "group"
  },
  "authorizations": [
    {
      "enterprise_id": null,
      "team_id": "T0FIXTURE01",
      "user_id": "U0FIXBOTA01",
      "is_bot": true,
      "is_enterprise_install": false
    }
  ],
  "is_ext_shared_channel": false,
  "event_context": "4-eyJldCI6Im1lc3NhZ2UiLCJ0aWQiOiJUMEZJWFRVUkUwMSIsImFpZCI6IkEwRklYQVBQQTAxIiwiY2lkIjoiQzBGSVhUVVJFMDEifQ"
}

/** App A: #4, forward of #2 with a comment that mentions app A (app_mention). */
export const CAPTURE_A_SHARE_COMMENT_APP_MENTION: Readonly<Record<string, unknown>> = {
  "type": "event_callback",
  "team_id": "T0FIXTURE01",
  "api_app_id": "A0FIXAPPA01",
  "event_id": "Ev0CNWN9KT5Y",
  "event_time": 1796239594,
  "event": {
    "type": "app_mention",
    "user": "U0FIXHUMAN1",
    "ts": "1796239594.213789",
    "client_msg_id": "f80ab672-8b31-45b7-8f48-00b27fb617d8",
    "text": "<@U0FIXBOTA01> revisa esto",
    "team": "T0FIXTURE01",
    "attachments": [
      {
        "fallback": "[December 2nd, 2026 8:25 PM] fixture.person: BUG-344 original",
        "blocks": [
          {
            "type": "rich_text",
            "block_id": "j2FlY",
            "elements": [
              {
                "type": "rich_text_section",
                "elements": [
                  {
                    "type": "text",
                    "text": "BUG-344 original"
                  }
                ]
              }
            ]
          }
        ],
        "author_id": "U0FIXHUMAN1",
        "author_subname": "Fixture Person",
        "is_msg_unfurl": true,
        "ts": "1796239545.456449",
        "channel_id": "C0FIXTURE01",
        "channel_team": "T0FIXTURE01",
        "text": "BUG-344 original",
        "author_name": "Fixture Person",
        "author_link": "https://fixture-workspace.slack.com/team/U0FIXHUMAN1",
        "author_icon": "https://avatars.slack-edge.com/2026-01-01/1000000000001_0123456789abcdef0123_48.jpg",
        "mrkdwn_in": [
          "text"
        ],
        "color": "D0D0D0",
        "is_share": true,
        "from_url": "https://fixture-workspace.slack.com/archives/C0FIXTURE01/p1796239545456449",
        "id": 1,
        "footer": "Slack Conversation"
      }
    ],
    "blocks": [
      {
        "type": "rich_text",
        "block_id": "Y5Of5",
        "elements": [
          {
            "type": "rich_text_section",
            "elements": [
              {
                "type": "user",
                "user_id": "U0FIXBOTA01"
              },
              {
                "type": "text",
                "text": " revisa esto"
              }
            ]
          }
        ]
      }
    ],
    "channel": "C0FIXTURE01",
    "event_ts": "1796239594.213789"
  },
  "authorizations": [
    {
      "enterprise_id": null,
      "team_id": "T0FIXTURE01",
      "user_id": "U0FIXBOTA01",
      "is_bot": true,
      "is_enterprise_install": false
    }
  ],
  "is_ext_shared_channel": false,
  "event_context": "4-eyJldCI6ImFwcF9tZW50aW9uIiwidGlkIjoiVDBGSVhUVVJFMDEiLCJhaWQiOiJBMEZJWEFQUEEwMSIsImNpZCI6IkMwRklYVFVSRTAxIn0"
}

/** App A: #4, the message twin of the app_mention above. */
export const CAPTURE_A_SHARE_COMMENT_MESSAGE: Readonly<Record<string, unknown>> = {
  "type": "event_callback",
  "team_id": "T0FIXTURE01",
  "api_app_id": "A0FIXAPPA01",
  "event_id": "Ev0CNFGG0M9V",
  "event_time": 1796239594,
  "event": {
    "type": "message",
    "user": "U0FIXHUMAN1",
    "ts": "1796239594.213789",
    "client_msg_id": "f80ab672-8b31-45b7-8f48-00b27fb617d8",
    "text": "<@U0FIXBOTA01> revisa esto",
    "team": "T0FIXTURE01",
    "attachments": [
      {
        "fallback": "[December 2nd, 2026 8:25 PM] fixture.person: BUG-344 original",
        "blocks": [
          {
            "type": "rich_text",
            "block_id": "j2FlY",
            "elements": [
              {
                "type": "rich_text_section",
                "elements": [
                  {
                    "type": "text",
                    "text": "BUG-344 original"
                  }
                ]
              }
            ]
          }
        ],
        "author_id": "U0FIXHUMAN1",
        "author_subname": "Fixture Person",
        "is_msg_unfurl": true,
        "ts": "1796239545.456449",
        "channel_id": "C0FIXTURE01",
        "channel_team": "T0FIXTURE01",
        "text": "BUG-344 original",
        "author_name": "Fixture Person",
        "author_link": "https://fixture-workspace.slack.com/team/U0FIXHUMAN1",
        "author_icon": "https://avatars.slack-edge.com/2026-01-01/1000000000001_0123456789abcdef0123_48.jpg",
        "mrkdwn_in": [
          "text"
        ],
        "color": "D0D0D0",
        "is_share": true,
        "from_url": "https://fixture-workspace.slack.com/archives/C0FIXTURE01/p1796239545456449",
        "id": 1,
        "footer": "Slack Conversation"
      }
    ],
    "blocks": [
      {
        "type": "rich_text",
        "block_id": "Y5Of5",
        "elements": [
          {
            "type": "rich_text_section",
            "elements": [
              {
                "type": "user",
                "user_id": "U0FIXBOTA01"
              },
              {
                "type": "text",
                "text": " revisa esto"
              }
            ]
          }
        ]
      }
    ],
    "channel": "C0FIXTURE01",
    "event_ts": "1796239594.213789",
    "channel_type": "group"
  },
  "authorizations": [
    {
      "enterprise_id": null,
      "team_id": "T0FIXTURE01",
      "user_id": "U0FIXBOTA01",
      "is_bot": true,
      "is_enterprise_install": false
    }
  ],
  "is_ext_shared_channel": false,
  "event_context": "4-eyJldCI6Im1lc3NhZ2UiLCJ0aWQiOiJUMEZJWFRVUkUwMSIsImFpZCI6IkEwRklYQVBQQTAxIiwiY2lkIjoiQzBGSVhUVVJFMDEifQ"
}

/** App A: #5, forward of the bot post #1 without a comment. */
export const CAPTURE_A_SHARE_BOT_POST: Readonly<Record<string, unknown>> = {
  "type": "event_callback",
  "team_id": "T0FIXTURE01",
  "api_app_id": "A0FIXAPPA01",
  "event_id": "Ev0CNFGK5UKZ",
  "event_time": 1796239613,
  "event": {
    "type": "message",
    "user": "U0FIXHUMAN1",
    "ts": "1796239613.860239",
    "client_msg_id": "4670bd94-a607-413a-a025-612cebf7dfd7",
    "text": "",
    "team": "T0FIXTURE01",
    "attachments": [
      {
        "fallback": "[December 2nd, 2026 8:25 PM] pr21_capture_a: Stage 1 capture: message posted by bot A",
        "blocks": [
          {
            "type": "rich_text",
            "block_id": "euW",
            "elements": [
              {
                "type": "rich_text_section",
                "elements": [
                  {
                    "type": "text",
                    "text": "Stage 1 capture: message posted by bot A"
                  }
                ]
              }
            ]
          }
        ],
        "author_id": "U0FIXBOTA01",
        "author_subname": "pr21_capture_a",
        "is_msg_unfurl": true,
        "ts": "1796239528.437909",
        "channel_id": "C0FIXTURE01",
        "channel_team": "T0FIXTURE01",
        "text": "Stage 1 capture: message posted by bot A",
        "author_name": "PR21 Capture A",
        "author_icon": "https://a.slack-edge.com/80588/img/plugins/app/bot_48.png",
        "author_link": "https://fixture-workspace.slack.com/services/B0FIXBOTA01",
        "mrkdwn_in": [
          "text"
        ],
        "color": "D0D0D0",
        "is_share": true,
        "from_url": "https://fixture-workspace.slack.com/archives/C0FIXTURE01/p1796239528437909",
        "id": 1,
        "footer": "Slack Conversation"
      }
    ],
    "channel": "C0FIXTURE01",
    "event_ts": "1796239613.860239",
    "channel_type": "group"
  },
  "authorizations": [
    {
      "enterprise_id": null,
      "team_id": "T0FIXTURE01",
      "user_id": "U0FIXBOTA01",
      "is_bot": true,
      "is_enterprise_install": false
    }
  ],
  "is_ext_shared_channel": false,
  "event_context": "4-eyJldCI6Im1lc3NhZ2UiLCJ0aWQiOiJUMEZJWFRVUkUwMSIsImFpZCI6IkEwRklYQVBQQTAxIiwiY2lkIjoiQzBGSVhUVVJFMDEifQ"
}

/** App B: #4 as app B receives it (message only). */
export const CAPTURE_B_SHARE_COMMENT_MESSAGE: Readonly<Record<string, unknown>> = {
  "type": "event_callback",
  "team_id": "T0FIXTURE01",
  "api_app_id": "A0FIXAPPB01",
  "event_id": "Ev0CNRK57Y2Z",
  "event_time": 1796239594,
  "event": {
    "type": "message",
    "user": "U0FIXHUMAN1",
    "ts": "1796239594.213789",
    "client_msg_id": "f80ab672-8b31-45b7-8f48-00b27fb617d8",
    "text": "<@U0FIXBOTA01> revisa esto",
    "team": "T0FIXTURE01",
    "attachments": [
      {
        "fallback": "[December 2nd, 2026 8:25 PM] fixture.person: BUG-344 original",
        "blocks": [
          {
            "type": "rich_text",
            "block_id": "j2FlY",
            "elements": [
              {
                "type": "rich_text_section",
                "elements": [
                  {
                    "type": "text",
                    "text": "BUG-344 original"
                  }
                ]
              }
            ]
          }
        ],
        "author_id": "U0FIXHUMAN1",
        "author_subname": "Fixture Person",
        "is_msg_unfurl": true,
        "ts": "1796239545.456449",
        "channel_id": "C0FIXTURE01",
        "channel_team": "T0FIXTURE01",
        "text": "BUG-344 original",
        "author_name": "Fixture Person",
        "author_link": "https://fixture-workspace.slack.com/team/U0FIXHUMAN1",
        "author_icon": "https://avatars.slack-edge.com/2026-01-01/1000000000001_0123456789abcdef0123_48.jpg",
        "mrkdwn_in": [
          "text"
        ],
        "color": "D0D0D0",
        "is_share": true,
        "from_url": "https://fixture-workspace.slack.com/archives/C0FIXTURE01/p1796239545456449",
        "id": 1,
        "footer": "Slack Conversation"
      }
    ],
    "blocks": [
      {
        "type": "rich_text",
        "block_id": "Y5Of5",
        "elements": [
          {
            "type": "rich_text_section",
            "elements": [
              {
                "type": "user",
                "user_id": "U0FIXBOTA01"
              },
              {
                "type": "text",
                "text": " revisa esto"
              }
            ]
          }
        ]
      }
    ],
    "channel": "C0FIXTURE01",
    "event_ts": "1796239594.213789",
    "channel_type": "group"
  },
  "authorizations": [
    {
      "enterprise_id": null,
      "team_id": "T0FIXTURE01",
      "user_id": "U0FIXBOTB01",
      "is_bot": true,
      "is_enterprise_install": false
    }
  ],
  "is_ext_shared_channel": false,
  "event_context": "4-eyJldCI6Im1lc3NhZ2UiLCJ0aWQiOiJUMEZJWFRVUkUwMSIsImFpZCI6IkEwRklYQVBQQjAxIiwiY2lkIjoiQzBGSVhUVVJFMDEifQ"
}
