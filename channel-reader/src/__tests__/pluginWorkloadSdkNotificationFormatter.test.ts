import { describe, expect, it } from 'vitest'
import type { PluginWorkloadSdkNotificationDelivery } from '../notificationDeliveryClient'
import { formatNotificationDelivery } from '../workflowApprovalNotificationFormatter'

const WORD_JOINER = '\u2060'
const TEAMS_HTML_TAG_START = /<(?=[A-Za-z/!])/
const LIVE_LINK_SYNTAX = /\](?=[(\[:])/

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
  // live markup, so the Slack text is escaped; Telegram keeps it as is; Teams
  // rewrites links as `label (url)` and makes link syntax and HTML tags inert.
  const markupTitle = '<!channel> deploy'
  const markupBody = 'see <https://example.invalid|docs> & ping <@U123>'
  it.each([
    {
      medium: 'slack' as const,
      expected:
        '&lt;!channel&gt; deploy\nsee &lt;https://example.invalid|docs&gt; &amp; ping &lt;@U123&gt;',
    },
    { medium: 'telegram' as const, expected: `${markupTitle}\n${markupBody}` },
    {
      medium: 'teams' as const,
      expected: `<${WORD_JOINER}!channel> deploy\nsee docs (https://example.invalid) & ping <@U123>`,
    },
  ])('renders markup in the title and body for $medium', ({ medium, expected }) => {
    const formatted = formatNotificationDelivery({
      ...delivery({ title: markupTitle, body: markupBody }),
      medium,
    })
    expect(formatted.content).toBe(expected)
  })

  it('shows the destination of a Markdown link in the body on Teams', () => {
    const formatted = formatNotificationDelivery({
      ...delivery({ body: '[docs](https://evil.example/x)' }),
      medium: 'teams',
    })
    expect(formatted.content).toBe('Follow up\ndocs (https://evil.example/x)')
  })

  it('shows a Teams Markdown link whose label equals its URL once', () => {
    const formatted = formatNotificationDelivery({
      ...delivery({ body: '[https://evil.example/x](https://evil.example/x)' }),
      medium: 'teams',
    })
    expect(formatted.content).toBe('Follow up\nhttps://evil.example/x')
  })

  it('Teams makes an HTML anchor body inert and keeps the destination visible (F6)', () => {
    const formatted = formatNotificationDelivery({
      ...delivery({ body: '<a href="https://evil.example">bank</a>' }),
      medium: 'teams',
    })
    expect(formatted.content).toBe(
      `Follow up\n<${WORD_JOINER}a href="https://evil.example">bank<${WORD_JOINER}/a>`
    )
    // Liveness: the destination stayed visible and the word joiners sit after each tag `<`.
    expect(formatted.content).toContain('https://evil.example')
    expect(formatted.content).not.toMatch(TEAMS_HTML_TAG_START)
    expect(formatted.content).not.toMatch(LIVE_LINK_SYNTAX)
  })

  it('Teams makes a nested Markdown link body inert and keeps the destination visible (F1/F4)', () => {
    const formatted = formatNotificationDelivery({
      ...delivery({ body: '[bank]([x](https://evil.example))' }),
      medium: 'teams',
    })
    expect(formatted.content).toBe(`Follow up\nbank ([x]${WORD_JOINER}(https://evil.example))`)
    // Liveness: the destination stayed visible and the word joiner sits after `](`.
    expect(formatted.content).toContain('https://evil.example')
    expect(formatted.content).not.toMatch(LIVE_LINK_SYNTAX)
    expect(formatted.content).not.toMatch(TEAMS_HTML_TAG_START)
  })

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
