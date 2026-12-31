/**
 * validateCommunicationChannelSpec: chatType and access mode validation.
 *
 * The validator rejects CommunicationChannel specs with Telegram items that
 * have a missing or invalid chatType, preventing a raw CRD 422 from surfacing
 * to the caller. Valid specs and non-Telegram specs pass through unchanged.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { validateCommunicationChannelSpec } from '../src/http/validateCommunicationChannelSpec.js'

describe('validateCommunicationChannelSpec — chatType', () => {
  it('returns no errors for a valid telegram item with chatType private', () => {
    const errors = validateCommunicationChannelSpec({
      telegram: [{ channelId: '-1001', chatType: 'private', userIds: ['123'] }],
    })
    expect(errors).toEqual([])
  })

  it('returns no errors for a valid telegram item with chatType group', () => {
    const errors = validateCommunicationChannelSpec({
      telegram: [{ channelId: '-1001', chatType: 'group' }],
    })
    expect(errors).toEqual([])
  })

  it('returns no errors for a valid telegram item with chatType supergroup', () => {
    const errors = validateCommunicationChannelSpec({
      telegram: [{ channelId: '-1001', chatType: 'supergroup', userIds: ['456'] }],
    })
    expect(errors).toEqual([])
  })

  it('rejects a telegram item with a missing chatType', () => {
    const errors = validateCommunicationChannelSpec({
      telegram: [{ channelId: '-1001' }],
    })
    expect(errors).toContainEqual(
      expect.objectContaining({
        field: 'spec.telegram[0].chatType',
        message: expect.stringContaining('chatType is required'),
      })
    )
  })

  it('rejects a telegram item with an empty chatType string', () => {
    const errors = validateCommunicationChannelSpec({
      telegram: [{ channelId: '-1001', chatType: '' }],
    })
    expect(errors).toContainEqual(
      expect.objectContaining({
        field: 'spec.telegram[0].chatType',
        message: expect.stringContaining('chatType is required'),
      })
    )
  })

  it('rejects a telegram item with an unsupported chatType (e.g. "channel")', () => {
    const errors = validateCommunicationChannelSpec({
      telegram: [{ channelId: '-1001', chatType: 'channel' }],
    })
    expect(errors).toContainEqual(
      expect.objectContaining({
        field: 'spec.telegram[0].chatType',
        message: expect.stringContaining('private, group, or supergroup'),
      })
    )
  })

  it('rejects a telegram item with an unsupported chatType (e.g. "broadcast")', () => {
    const errors = validateCommunicationChannelSpec({
      telegram: [{ channelId: '-1001', chatType: 'broadcast' }],
    })
    expect(errors).toContainEqual(
      expect.objectContaining({
        field: 'spec.telegram[0].chatType',
        message: expect.stringContaining('private, group, or supergroup'),
      })
    )
  })

  it('names the correct index in the error field for multi-item arrays', () => {
    const errors = validateCommunicationChannelSpec({
      telegram: [
        { channelId: '-1001', chatType: 'private' },
        { channelId: '-1002', chatType: 'invalid-type' },
      ],
    })
    expect(errors).toContainEqual(
      expect.objectContaining({
        field: 'spec.telegram[1].chatType',
      })
    )
    // The first item is valid — no error for index 0 chatType
    expect(errors.every(e => e.field !== 'spec.telegram[0].chatType')).toBe(true)
  })

  it('returns no errors when spec.telegram is absent', () => {
    const errors = validateCommunicationChannelSpec({ hostRef: 'agent-a' })
    expect(errors).toEqual([])
  })

  it('returns no errors when spec.telegram is an empty array', () => {
    const errors = validateCommunicationChannelSpec({ telegram: [] })
    expect(errors).toEqual([])
  })

  it('does not validate chatType for non-telegram arrays (email, slack)', () => {
    const errors = validateCommunicationChannelSpec({
      email: [{ channelId: 'inbox' }],
      slack: [{ channelId: 'C123', workspaceId: 'T456' }],
    })
    // email and slack items are not in scope for chatType; no chatType errors
    expect(errors.filter(e => e.field.includes('chatType'))).toHaveLength(0)
  })
})

describe('validateCommunicationChannelSpec — access mode', () => {
  const slackSpec = (access: Record<string, unknown>) => ({
    hostRef: 'agent-a',
    slackSettings: { workspaceId: 'T456' },
    access,
  })
  const emailGroups = [{ channelId: 'INBOX', emails: ['sender@example.test'] }]

  it('accepts workspace, members and a missing mode, with or without a list', () => {
    for (const mode of [{ mode: 'workspace' }, { mode: 'members' }, {}]) {
      for (const list of [{}, { users: ['user-1'], teams: ['team-1'] }]) {
        expect(validateCommunicationChannelSpec(slackSpec({ ...mode, ...list }))).toEqual([])
      }
    }
  })

  it('refuses every other mode', () => {
    expect(validateCommunicationChannelSpec(slackSpec({ mode: 'members' }))).toEqual([])
    for (const mode of ['everyone', 'Workspace', ' workspace ', '', null, true, 1, ['workspace']]) {
      expect(validateCommunicationChannelSpec(slackSpec({ mode }))).toEqual([
        { field: 'spec.access.mode', message: 'mode must be workspace or members' },
      ])
    }
  })

  it('refuses workspace on a channel with email groups', () => {
    expect(
      validateCommunicationChannelSpec({ ...slackSpec({ mode: 'workspace' }), email: emailGroups })
    ).toEqual([
      {
        field: 'spec.access.mode',
        message: 'mode workspace cannot be used on a channel with email',
      },
    ])

    // The same channel is valid as a list channel, and an empty email list is no email.
    for (const access of [{ mode: 'members' }, {}]) {
      expect(
        validateCommunicationChannelSpec({ ...slackSpec(access), email: emailGroups })
      ).toEqual([])
    }
    expect(
      validateCommunicationChannelSpec({ ...slackSpec({ mode: 'workspace' }), email: [] })
    ).toEqual([])
  })
})

const READABLE_FIELD = 'spec.slackSettings.readableExternalBots'
const fiftyBots = Array.from({ length: 50 }, (_, i) => `U${String(i).padStart(8, '0')}`)

// S27 (R56): the same sample values go through the control-api validator and
// through the CRD's own schema for the field, so the two cannot drift apart.
const readableExternalBotsCases: Array<{ name: string; value: unknown; valid: boolean }> = [
  { name: 'U and W bot user ids', value: ['U0ABCDEF12', 'W0ABCDEF12'], valid: true },
  { name: 'an empty list', value: [], valid: true },
  { name: 'fifty ids', value: fiftyBots, valid: true },
  { name: 'fifty-one ids', value: [...fiftyBots, 'U99999999'], valid: false },
  { name: 'a legacy B bot id', value: ['B0ABCDEF12'], valid: false },
  { name: 'a lower-case id', value: ['u0abcdef12'], valid: false },
  { name: 'an id with surrounding spaces', value: [' U0ABCDEF12'], valid: false },
  { name: 'a too short id', value: ['U1'], valid: false },
  { name: 'a duplicate id', value: ['U0ABCDEF12', 'U0ABCDEF12'], valid: false },
  { name: 'a non-string entry', value: [42], valid: false },
  { name: 'a string instead of a list', value: 'U0ABCDEF12', valid: false },
]

describe('validateCommunicationChannelSpec — slackSettings.readableExternalBots', () => {
  it.each(readableExternalBotsCases)('$name → valid: $valid', ({ value, valid }) => {
    const errors = validateCommunicationChannelSpec({
      slackSettings: { botHandle: 'Evenfire', readableExternalBots: value },
    })
    const fieldErrors = errors.filter(error => error.field.startsWith(READABLE_FIELD))
    if (valid) {
      // Liveness: the same call reports a bad sibling setting, so the validator ran.
      expect(
        validateCommunicationChannelSpec({
          slackSettings: { botHandle: '', readableExternalBots: value },
        }).map(error => error.field)
      ).toEqual(['spec.slackSettings.botHandle'])
      expect(fieldErrors).toEqual([])
    } else {
      expect(fieldErrors.length).toBeGreaterThan(0)
    }
  })

  it('leaves a spec without the field unchanged', () => {
    expect(validateCommunicationChannelSpec({ slackSettings: { botHandle: 'Evenfire' } })).toEqual(
      []
    )
  })
})

type JsonSchema = Record<string, unknown>

const crdPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../charts/clerum-crds/crds/communicationchannel.yaml'
)

function readableExternalBotsSchema(): JsonSchema {
  const crd = parse(readFileSync(crdPath, 'utf8')) as {
    spec: { versions: Array<{ storage?: boolean; schema: { openAPIV3Schema: JsonSchema } }> }
  }
  const stored = crd.spec.versions.find(version => version.storage === true)
  if (!stored) throw new Error('communicationchannel.yaml has no storage version')
  const spec = (stored.schema.openAPIV3Schema.properties as Record<string, JsonSchema>).spec
  const slackSettings = (spec.properties as Record<string, JsonSchema>).slackSettings
  const field = (slackSettings.properties as Record<string, JsonSchema>).readableExternalBots
  if (!field) throw new Error('slackSettings.readableExternalBots is not in the CRD')
  return field
}

/**
 * Applies the openAPIV3Schema keywords this field declares to a sample value,
 * offline: this is not an apiserver dry run (no cluster is reached). A keyword
 * this evaluator does not know fails the test, so a later schema change cannot
 * pass unchecked.
 */
function crdAccepts(schema: JsonSchema, value: unknown): boolean {
  const known = new Set(['type', 'maxItems', 'x-kubernetes-list-type', 'description', 'items'])
  for (const key of Object.keys(schema)) {
    if (!known.has(key)) throw new Error(`unhandled CRD keyword ${key}`)
  }
  const items = schema.items as JsonSchema
  for (const key of Object.keys(items)) {
    if (!['type', 'pattern'].includes(key)) throw new Error(`unhandled CRD items keyword ${key}`)
  }
  if (schema.type !== 'array' || !Array.isArray(value)) return false
  if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return false
  if (schema['x-kubernetes-list-type'] === 'set' && new Set(value).size !== value.length) {
    return false
  }
  const pattern = new RegExp(String(items.pattern))
  return value.every(entry => typeof entry === items.type && pattern.test(entry as string))
}

describe('communicationchannel.yaml slackSettings.readableExternalBots schema', () => {
  it('declares a bounded set of Slack bot user ids', () => {
    expect(readableExternalBotsSchema()).toEqual(
      expect.objectContaining({
        type: 'array',
        maxItems: 50,
        'x-kubernetes-list-type': 'set',
        items: { type: 'string', pattern: '^[UW][A-Z0-9]{2,31}$' },
      })
    )
  })

  it.each(readableExternalBotsCases)('$name → CRD accepts: $valid', ({ value, valid }) => {
    expect(crdAccepts(readableExternalBotsSchema(), value)).toBe(valid)
  })
})

// The same values go through the control-api validator and the CRD's own schema.
describe.each([
  { value: true, valid: true },
  { value: false, valid: true },
  { value: 'false', valid: false },
  { value: 0, valid: false },
  { value: null, valid: false },
])('teamsSettings.replyInThreads $value (valid: $valid)', ({ value, valid }) => {
  it('in the validator', () => {
    expect(
      validateCommunicationChannelSpec({ teamsSettings: { replyInThreads: value } }).map(
        error => error.field
      )
    ).toEqual(valid ? [] : ['spec.teamsSettings.replyInThreads'])
  })

  it('in the CRD', () => {
    const crd = parse(readFileSync(crdPath, 'utf8')) as {
      spec: { versions: Array<{ storage?: boolean; schema: { openAPIV3Schema: JsonSchema } }> }
    }
    const stored = crd.spec.versions.find(version => version.storage === true)!
    const spec = (stored.schema.openAPIV3Schema.properties as Record<string, JsonSchema>).spec
    const settings = (spec.properties as Record<string, JsonSchema>).teamsSettings
    const field = (settings.properties as Record<string, JsonSchema>).replyInThreads
    expect(Object.keys(field).sort()).toEqual(['description', 'type'])
    expect(typeof value === field.type).toBe(valid)
  })
})
