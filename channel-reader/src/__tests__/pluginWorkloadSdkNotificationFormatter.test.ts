import { describe, expect, it } from 'vitest'
import type { PluginWorkloadSdkNotificationDelivery } from '../notificationDeliveryClient'
import { formatNotificationDelivery } from '../workflowApprovalNotificationFormatter'

const delivery = (
  payload: Partial<PluginWorkloadSdkNotificationDelivery['payload']> = {}
): PluginWorkloadSdkNotificationDelivery => ({
  id: 'nd-1',
  eventType: 'plugin_workload_sdk.notification',
  attempts: 1,
  medium: 'telegram',
  providerUserId: '12345',
  providerWorkspaceId: null,
  providerChannelId: '67890',
  payload: {
    notificationId: 'not-1',
    origin: 'plugin_workload_sdk',
    recipeNamespace: 'sandbox-recipes',
    recipeName: 'sdk-recipe',
    callerRef: 'api',
    eventType: 'lead.followup.due',
    title: 'Follow up',
    body: 'Lead is due today',
    ...payload,
  },
})

describe('formatNotificationDelivery — plugin_workload_sdk.notification (plan §4.3)', () => {
  it('renders the authorized title and body verbatim on Telegram', () => {
    const formatted = formatNotificationDelivery(delivery())
    expect(formatted.content).toBe('Follow up\nLead is due today')
  })

  // Slack reads `<!channel>`, `<@U…>` and `<url|label>` in message text as
  // live markup, so the Slack text is escaped; the other media keep it as is.
  // Teams additionally marks the notice for a plain-text Adaptive Card.
  const markupTitle = '<!channel> deploy'
  const markupBody = 'see <https://example.invalid|docs> & ping <@U123>'
  it.each([
    {
      medium: 'slack' as const,
      expected:
        '&lt;!channel&gt; deploy\nsee &lt;https://example.invalid|docs&gt; &amp; ping &lt;@U123&gt;',
      expectedSendOptions: undefined,
    },
    {
      medium: 'telegram' as const,
      expected: `${markupTitle}\n${markupBody}`,
      expectedSendOptions: undefined,
    },
    {
      medium: 'teams' as const,
      expected: `${markupTitle}\n${markupBody}`,
      expectedSendOptions: { teamsPlainText: true },
    },
  ])(
    'PB-R2-TEAMS: renders markup in the title and body for $medium',
    ({ medium, expected, expectedSendOptions }) => {
      const formatted = formatNotificationDelivery({
        ...delivery({ title: markupTitle, body: markupBody }),
        medium,
      })
      expect(formatted.content).toBe(expected)
      expect(formatted.sendOptions).toEqual(expectedSendOptions)
    }
  )

  it('renders title-only notifications without a trailing newline', () => {
    const formatted = formatNotificationDelivery(delivery({ body: '' }))
    expect(formatted.content).toBe('Follow up')
  })

  it('falls back to a generic title when empty', () => {
    const formatted = formatNotificationDelivery(delivery({ title: '  ', body: 'b' }))
    expect(formatted.content).toBe('Workflow notification\nb')
  })

  it('still rejects unknown event types', () => {
    const unknown = { ...delivery(), eventType: 'mystery.event' } as never
    expect(() => formatNotificationDelivery(unknown)).toThrow(
      'unsupported_notification_delivery_event'
    )
  })
})
