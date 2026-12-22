/** The names a suspended Slack turn needs again after a restart. */
import { describe, expect, it } from 'vitest'
import { sourceMessageForResume } from '../sourceMessageForResume'
import { slackMessage } from './channelTurnHarness'

describe('sourceMessageForResume names', () => {
  it('keeps the sender name and the readable text beside the originals', () => {
    const message = slackMessage({
      content: 'tell <@U0MEMBER002>',
      readableContent: 'tell @Bruno Díaz',
      senderName: 'Ana López',
    })
    expect(sourceMessageForResume(message)).toMatchObject({
      content: 'tell <@U0MEMBER002>',
      readableContent: 'tell @Bruno Díaz',
      sender: message.sender,
      senderName: 'Ana López',
    })
  })

  it('adds no key to a message without names', () => {
    const kept = sourceMessageForResume(slackMessage())
    expect(kept).toMatchObject({ content: 'list the files' })
    expect(kept).not.toHaveProperty('senderName')
    expect(kept).not.toHaveProperty('readableContent')
  })
})
