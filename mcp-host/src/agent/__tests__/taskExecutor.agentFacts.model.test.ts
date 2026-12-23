/**
 * Model-based oracle for what a turn tells the agent about itself. fast-check
 * picks an order of renames, connector edits, Context description edits,
 * identity edits and turns of two chats; the reference model is the current
 * value of each. Every request must hold exactly those values, and the parts
 * kept in the cache must never hold anything private of the other chat.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { quotePromptValue } from '@clerum/gfs-interaction-policy'
import { config } from '../../config'
import { ConversationManager } from '../../core/conversation/conversation'
import { DefaultPromptBuilder } from '../../core/reasoning/promptBuilder'
import { PromptCache } from '../../llm/promptCache'
import { McpManager } from '../../mcp/manager'
import type { McpServerInfo } from '../../types'
import { ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import { channelTask, runTurn, slackMessage } from './channelTurnHarness'

type Step =
  | { kind: 'rename'; name: string }
  | { kind: 'connector'; name: string; description: string | undefined; ready: boolean }
  | { kind: 'removeConnector'; name: string }
  | { kind: 'transport'; name: string; revision: number }
  | { kind: 'description'; description: string | undefined }
  | { kind: 'identity'; identity: string }
  | { kind: 'turn'; chat: 0 | 1; renameDuringBuild: string | undefined }

const connectorName = fc.constantFrom('calendar', 'mail', 'tracker')
const agentName = fc.constantFrom('Support desk', 'Night desk', 'Sales "north"')
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant('rename' as const), name: agentName }),
  fc.record({
    kind: fc.constant('connector' as const),
    name: connectorName,
    description: fc.constantFrom(undefined, 'Books rooms.', 'Reads issues.'),
    ready: fc.boolean(),
  }),
  fc.record({ kind: fc.constant('removeConnector' as const), name: connectorName }),
  fc.record({
    kind: fc.constant('transport' as const),
    name: connectorName,
    revision: fc.integer({ min: 1, max: 9 }),
  }),
  fc.record({
    kind: fc.constant('description' as const),
    description: fc.constantFrom(undefined, 'Answers people from sales.', 'Helps at night.'),
  }),
  fc.record({
    kind: fc.constant('identity' as const),
    identity: fc.constantFrom('', 'You help the support team.', 'You plan the week.'),
  }),
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('turn' as const),
      chat: fc.constantFrom(0 as const, 1 as const),
      renameDuringBuild: fc.option(agentName, { nil: undefined }),
    }),
  }
)

const SENDERS = ['U0FIRST', 'U0SECOND']
/** Private to each person, and part of the cached prompt. */
const DAILY_NOTES = ['Note of the first person.', 'Note of the second person.']
const NOT_FILLED = 'Your identity is not filled in yet.'

let root: string
const promptCacheEnabled = config.promptCacheEnabled

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-facts-model-'))
  config.promptCacheEnabled = true
})

afterEach(async () => {
  config.promptCacheEnabled = promptCacheEnabled
  vi.restoreAllMocks()
  await fs.rm(root, { recursive: true, force: true })
})

it('every turn holds the current name, description, connectors and identity', async () => {
  const seen = { turns: 0, builds: 0, renamedDuringBuild: 0 }
  let run = 0
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 3, maxLength: 14 }), async steps => {
      run += 1
      const provider = new ScopedWorkspaceProvider(path.join(root, `run-${run}`))
      const workspaces = SENDERS.map(sender => provider.forSource({ sender, channelType: 'slack' }))
      for (const [chat, workspace] of workspaces.entries()) {
        await workspace.appendDailyLog(DAILY_NOTES[chat])
      }
      const promptCache = new PromptCache()
      const conversationManager = new ConversationManager()
      const mcpManager = new McpManager()
      const model = {
        name: 'Support desk',
        description: undefined as string | undefined,
        identity: '',
        connectors: new Map<string, McpServerInfo>(),
      }
      let duringBuild: (() => void) | undefined
      const readIdentity = workspaces.map(workspace => workspace.readIdentityFiles.bind(workspace))
      workspaces.forEach((workspace, chat) => {
        vi.spyOn(workspace, 'readIdentityFiles').mockImplementation(async () => {
          const files = await readIdentity[chat]()
          duringBuild?.()
          return files
        })
      })
      const build = vi.spyOn(DefaultPromptBuilder.prototype, 'buildParts')

      for (const [index, current] of [
        ...steps,
        // At rest, both chats see the last state.
        { kind: 'turn', chat: 0, renameDuringBuild: undefined } as const,
        { kind: 'turn', chat: 1, renameDuringBuild: undefined } as const,
      ].entries()) {
        switch (current.kind) {
          case 'rename':
            model.name = current.name
            break
          case 'connector': {
            const info: McpServerInfo = {
              name: current.name,
              ...(current.description === undefined ? {} : { description: current.description }),
              transport: { type: 'streamableHttp', url: `http://${current.name}/mcp` },
              authKind: 'oauth-user',
              remote: true,
              enabled: true,
              status: { deployed: true, ready: current.ready },
            }
            model.connectors.set(current.name, info)
            await mcpManager.addServer(info)
            break
          }
          case 'removeConnector':
            model.connectors.delete(current.name)
            await mcpManager.removeServer(current.name)
            break
          case 'transport': {
            const known = model.connectors.get(current.name)
            if (!known) break
            const info = { ...known, credentialRevision: `revision-${current.revision}` }
            model.connectors.set(current.name, info)
            await mcpManager.addServer(info)
            break
          }
          case 'description':
            model.description = current.description
            mcpManager.setContextDescription(current.description)
            break
          case 'identity':
            // What the Host watch does with an edit in Control UI.
            model.identity = current.identity
            await provider.collectiveWorkspace.applyAdminIdentityFiles({
              enabled: true,
              identity: current.identity,
            })
            promptCache.invalidateAll('identity_reconciled')
            break
          case 'turn': {
            const nameAtStart = model.name
            duringBuild = undefined
            if (current.renameDuringBuild !== undefined) {
              duringBuild = () => {
                if (model.name !== current.renameDuringBuild) seen.renamedDuringBuild += 1
                model.name = current.renameDuringBuild!
              }
            }
            const sender = SENDERS[current.chat]
            const message = slackMessage({ sender, channelId: `D0CHAT${current.chat}` })
            message.providerIdentity = {
              ...message.providerIdentity!,
              providerUserId: sender,
              providerChannelId: message.channelId,
            }
            const result = await runTurn(channelTask(message, `model-${run}-${index}`), undefined, {
              conversationManager,
              promptCache,
              mcpManager,
              workspaceService: workspaces[current.chat],
              agentNameProvider: () => model.name,
            })
            duringBuild = undefined
            seen.turns += 1

            const text = result.requests[0].messages
              .filter(({ role }) => role === 'system')
              .map(({ content }) => content)
              .join('\n\n---\n\n')
            const facts = text
              .split('\n\n---\n\n')
              .filter(section => section.startsWith('## About You\n\n'))
            expect(facts).toHaveLength(1)
            expect(facts[0].match(/^Your name is .*$/gm)).toEqual([
              `Your name is ${quotePromptValue(nameAtStart)}.`,
            ])
            expect(facts[0].match(/^What the administrator wrote .*$/gm)).toEqual(
              model.description === undefined
                ? null
                : [
                    `What the administrator wrote about this agent's context: "${model.description}"`,
                  ]
            )
            const lines = [...model.connectors.values()]
              .filter(({ status }) => status?.ready)
              .map(({ name, description }) =>
                description === undefined
                  ? `- "${name}" (personal account)`
                  : `- "${name}": "${description}" (personal account)`
              )
              .sort()
            expect(facts[0].match(/^- .*$/gm)).toEqual(lines.length > 0 ? lines : null)
            expect(facts[0].includes(NOT_FILLED)).toBe(model.identity === '')
            if (model.identity) expect(text).toContain(`## Identity\n\n${model.identity}`)
            // Nothing private of the other person, neither in the request nor in
            // the parts or key kept for this chat.
            const kept = JSON.stringify(promptCache.get(result.executor.sessionKey!))
            for (const held of [text, kept]) {
              expect(held).toContain(DAILY_NOTES[current.chat])
              expect(held).not.toContain(DAILY_NOTES[1 - current.chat])
              expect(held).not.toContain(SENDERS[1 - current.chat])
            }
            break
          }
        }
      }
      seen.builds += build.mock.calls.length
      build.mockRestore()
    }),
    { numRuns: 60 }
  )
  // The sequences reached both a kept build and a rename inside a build.
  expect(seen.builds).toBeGreaterThan(0)
  expect(seen.turns).toBeGreaterThan(seen.builds)
  expect(seen.renamedDuringBuild).toBeGreaterThan(0)
}, 60_000)
