import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { EmailAdapter } from '../../src/channels/email.js'
import { caughtErrorSummary } from '../../src/safeLog.js'

// nodemailer/lib/smtp-connection has no type declarations.
type SmtpConnectionClass = {
  prototype: {
    _formatError(
      message: string,
      type: string,
      response: string,
      command: string
    ): Error & { code?: string; responseCode?: number; command?: string }
  }
}

function smtpConnection(): SmtpConnectionClass {
  return createRequire(import.meta.url)('nodemailer/lib/smtp-connection') as SmtpConnectionClass
}

// T-P05-2: the email adapter's log lines hold no sender or recipient address
// and no Message-ID (an RFC Message-ID can carry the sender's mail host).

const imapState = vi.hoisted(() => ({
  fetchMessages: [] as Array<{
    uid: number
    envelope?: {
      messageId?: string
      from?: Array<{ address?: string }>
      subject?: string
    }
    source?: Buffer
  }>,
}))

const transporterState = vi.hoisted(() => ({
  sendMailFn: vi.fn().mockResolvedValue({ messageId: 'sent-1' }),
}))

vi.mock('imapflow', () => ({
  ImapFlow: vi.fn().mockImplementation(function () {
    const instance = {
      usable: false,
      connect: vi.fn(async () => {
        instance.usable = true
      }),
      logout: vi.fn().mockResolvedValue(undefined),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      search: vi
        .fn()
        .mockImplementation(() => Promise.resolve(imapState.fetchMessages.map(msg => msg.uid))),
      fetch: vi.fn().mockImplementation(async function* () {
        for (const msg of imapState.fetchMessages) {
          yield msg
        }
      }),
    }
    return instance
  }),
}))

vi.mock('nodemailer', () => ({
  createTransport: vi.fn().mockImplementation(function () {
    return { sendMail: transporterState.sendMailFn, close: vi.fn() }
  }),
}))

vi.mock('../../src/config', () => ({
  config: {
    emailImapHost: 'imap.example.com',
    emailImapPort: 993,
    emailSmtpHost: 'smtp.example.com',
    emailSmtpPort: 587,
  },
}))

const ACCEPTED_SENDER = 'fixture-accepted-sender@example.com'
const REFUSED_SENDER = 'fixture-refused-sender@example.com'
// The domain of every Message-ID is the marker a log line must never hold.
const MESSAGE_ID_MARKER = 'fixture-sender-mail-host.example'
const RECIPIENT_REJECTED_TEXT = 'Recipient address rejected'

let consoleCalls: string[]

beforeEach(() => {
  imapState.fetchMessages = []
  transporterState.sendMailFn.mockClear()
  consoleCalls = []
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleCalls.push(args.map(arg => String(arg)).join(' '))
    })
  }
})

afterEach(() => {
  vi.restoreAllMocks()
})

function jsonLines(msg: string): Array<Record<string, unknown>> {
  return consoleCalls
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(entry => entry.msg === msg)
}

describe('EmailAdapter — log lines', () => {
  it('T-P05-2: logs no address and no Message-ID for an accepted mail, a refused sender and a sent reply', async () => {
    const adapter = new EmailAdapter()
    await adapter.connect({
      emailUsername: 'fixture-bot@example.com',
      emailPassword: 'fixture-password',
    })

    const acceptedMessageId = `<accepted-1@${MESSAGE_ID_MARKER}>`
    imapState.fetchMessages = [
      {
        uid: 7,
        envelope: {
          messageId: `<refused-1@${MESSAGE_ID_MARKER}>`,
          from: [{ address: REFUSED_SENDER }],
          subject: 'Refused',
        },
        source: Buffer.from('Content-Type: text/plain\n\nNot allowed'),
      },
      {
        uid: 8,
        envelope: {
          messageId: acceptedMessageId,
          from: [{ address: ACCEPTED_SENDER }],
          subject: 'Question',
        },
        source: Buffer.from('Content-Type: text/plain\n\nCan you help?'),
      },
    ]

    const messages = await adapter.fetchMessages('INBOX', new Set([ACCEPTED_SENDER]))
    await adapter.sendMessage('INBOX', 'Here is the answer.', acceptedMessageId)

    // Witnesses: the accepted mail was returned, the reply reached the transporter,
    // and each of the three paths wrote its line.
    expect(messages.map(m => m.messageId)).toEqual([acceptedMessageId])
    expect(transporterState.sendMailFn).toHaveBeenCalledTimes(1)
    expect(transporterState.sendMailFn.mock.calls[0]?.[0]).toMatchObject({ to: ACCEPTED_SENDER })
    expect(jsonLines('email_message_received')).toEqual([
      { level: 'info', msg: 'email_message_received', uid: 8 },
    ])
    expect(jsonLines('email_sender_refused')).toEqual([
      { level: 'info', msg: 'email_sender_refused', uid: 7 },
    ])
    expect(jsonLines('email_reply_sent')).toEqual([{ level: 'info', msg: 'email_reply_sent' }])

    for (const forbidden of [ACCEPTED_SENDER, REFUSED_SENDER, MESSAGE_ID_MARKER]) {
      expect(consoleCalls.filter(line => line.includes(forbidden))).toEqual([])
    }
  })

  it('PB-S3: a refused SMTP recipient reaches neither the adapter line nor the rejection summary', async () => {
    const adapter = new EmailAdapter()
    await adapter.connect({
      emailUsername: 'fixture-bot@example.com',
      emailPassword: 'fixture-password',
    })
    const acceptedMessageId = `<accepted-2@${MESSAGE_ID_MARKER}>`
    imapState.fetchMessages = [
      {
        uid: 9,
        envelope: {
          messageId: acceptedMessageId,
          from: [{ address: ACCEPTED_SENDER }],
          subject: 'Question',
        },
        source: Buffer.from('Content-Type: text/plain\n\nCan you help?'),
      },
    ]
    await adapter.fetchMessages('INBOX', new Set([ACCEPTED_SENDER]))

    // The error Nodemailer's SMTP connection builds when the server refuses
    // every recipient, made by its own _formatError (the `nodemailer` mock
    // above does not replace this subpath).
    const refusedResponse = `550 5.1.1 <${ACCEPTED_SENDER}>: ${RECIPIENT_REJECTED_TEXT}`
    const nodemailerError = Object.assign(
      smtpConnection().prototype._formatError.call(
        {},
        "Can't send mail - all recipients were rejected",
        'EENVELOPE',
        refusedResponse,
        'RCPT TO'
      ),
      { rejected: [ACCEPTED_SENDER] }
    )
    // The producer really carries the address, so the assertions below test
    // the adapter and not the fixture.
    expect(nodemailerError.message).toContain(ACCEPTED_SENDER)
    transporterState.sendMailFn.mockRejectedValueOnce(nodemailerError)

    const rejection = await adapter
      .sendMessage('INBOX', 'Here is the answer.', acceptedMessageId)
      .catch((err: unknown) => err)

    // Witness: the send reached the transporter and the adapter wrote its line.
    expect(transporterState.sendMailFn).toHaveBeenCalledTimes(1)
    expect(jsonLines('email_send_failed')).toEqual([
      expect.objectContaining({
        level: 'error',
        msg: 'email_send_failed',
        code: 'EENVELOPE',
        responseCode: 550,
        command: 'RCPT TO',
      }),
    ])
    for (const forbidden of [ACCEPTED_SENDER, RECIPIENT_REJECTED_TEXT]) {
      expect(consoleCalls.filter(line => line.includes(forbidden))).toEqual([])
    }
    // What main.ts logs for the rejected reply (reply_send_failed).
    const summary = JSON.stringify(caughtErrorSummary(rejection))
    expect(summary).not.toContain(ACCEPTED_SENDER)
    expect(summary).not.toContain(RECIPIENT_REJECTED_TEXT)
  })
})
