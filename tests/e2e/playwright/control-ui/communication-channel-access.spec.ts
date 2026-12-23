/**
 * Control UI — who can talk to an agent in an external channel.
 *
 * One operator journey: create a Teams channel open to everyone, take the agent
 * from one person, save the channel again, add a new user, restrict the channel
 * to a list, and give the agent to a person and a team on the agent's page.
 *
 * After each step the stored CommunicationChannel is read with kubectl and the
 * grants with the admin API; the page alone proves nothing here. The journey
 * uses its own agent, Context, users, team and channel. It sends no message:
 * the Teams credentials are synthetic.
 *
 * Needs KUBECONTEXT (or E2E_K8S_CONTEXT / K8S_CONTEXT), the CRD with
 * spec.access.mode, and the control-api and control-ui images of the branch.
 */
import type { Page, Response } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { controlApi } from '../helpers/api-client'
import { expect, test } from '../helpers/auth-fixture'
import {
  type Person,
  addTeamMember,
  createPerson,
  readAgentHolders,
  readAgentTeamIds,
  readContextTeamIds,
  readContextUserIds,
  readStoredChannel,
  removeJourneyResources,
  requireChannelAccessSupport,
} from './communication-channel-access.helpers'

const RUN = Date.now()
const AGENT = `e2e-channel-access-agent-${RUN}`
const CONTEXT = `e2e-channel-access-ctx-${RUN}`
const CHANNEL = `e2e-channel-access-${RUN}`
const TEAM = `e2e-channel-access-team-${RUN}`
const EVERYONE = 'Everyone in Evenfire'
const SELECTED = 'Only selected members and teams'
const WAIT_MS = 20_000

const people: Person[] = []
let teamId = ''

async function newPerson(label: string): Promise<Person> {
  const person = await createPerson(`e2e-channel-access-${label}-${RUN}`)
  people.push(person)
  return person
}

/** Runs `action` and returns the accepted answer of the write it sends. */
async function acceptedWrite(
  page: Page,
  method: string,
  path: string,
  action: () => Promise<void>
): Promise<{ response: Response; body: Record<string, unknown> }> {
  const [response] = await Promise.all([
    page.waitForResponse(
      candidate =>
        candidate.request().method() === method && new URL(candidate.url()).pathname.endsWith(path),
      { timeout: WAIT_MS * 2 }
    ),
    action(),
  ])
  const text = await response.text()
  expect(response.ok(), `${method} ${path} → ${response.status()}: ${text}`).toBe(true)
  return { response, body: JSON.parse(text) as Record<string, unknown> }
}

async function openEditStep(page: Page, step: RegExp): Promise<void> {
  await page.goto(`/external-channels/${CHANNEL}/edit`)
  await page
    .locator('aside[aria-label="Channel details steps"]')
    .getByRole('button', { name: step })
    .click()
}

async function saveChannel(page: Page) {
  const save = page.getByRole('button', { name: 'Save changes' })
  await expect(save).toBeEnabled({ timeout: WAIT_MS })
  const saved = await acceptedWrite(
    page,
    'PUT',
    `/api/v1/admin/communication-channels/${CHANNEL}`,
    () => save.click()
  )
  // The page returns to the list by itself; a later goto must not race with it.
  await expect(page).toHaveURL(/\/external-channels$/, { timeout: WAIT_MS })
  return saved
}

async function openAgentAccess(page: Page): Promise<void> {
  await page.goto(`/agents/${AGENT}/access`)
  await expect(page.getByRole('region', { name: 'Access', exact: true })).toBeVisible({
    timeout: WAIT_MS,
  })
}

async function grantOnAgentPage(
  page: Page,
  kind: 'member' | 'team',
  subjectName: string
): Promise<void> {
  await page.getByRole('button', { name: `Add ${kind}`, exact: true }).click()
  const dialog = page.getByRole('dialog', { name: `Add ${kind}s` })
  await dialog.getByLabel(`Search ${kind}s...`).fill(subjectName)
  await dialog.getByRole('option', { name: subjectName }).click()
  await acceptedWrite(page, 'POST', `/api/v1/admin/agents/${AGENT}/grants`, () =>
    dialog.getByRole('button', { name: `Add ${kind}`, exact: true }).click()
  )
}

test.describe('Control UI — external channel access', () => {
  test.beforeAll(async () => {
    test.setTimeout(120_000)
    await requireChannelAccessSupport()
    await controlApi.createContext({
      metadata: { name: CONTEXT },
      spec: { contextId: CONTEXT, description: 'E2E channel access scope' },
    })
    await controlApi.createHost({
      metadata: { name: AGENT },
      spec: { host: AGENT, contextRef: CONTEXT, secretRef: '', channels: [] },
    })
    teamId = (await controlApi.createTeam(TEAM)).id
  })

  test.afterAll(async () => {
    test.setTimeout(180_000)
    await removeJourneyResources({
      channelName: CHANNEL,
      hostName: AGENT,
      contextName: CONTEXT,
      people,
      teamId,
    })
  })

  test('opens a channel to everyone, restricts it, and keeps the list and the grants in step', async ({
    authedPage: page,
  }) => {
    test.setTimeout(300_000)
    page.setDefaultTimeout(WAIT_MS)

    const revoked = await newPerson('revoked')
    const unlisted = await newPerson('unlisted')
    await addTeamMember(teamId, unlisted.id)
    let holdersWhenOpen: string[] = []

    await test.step('create a channel open to everyone', async () => {
      const before = await readAgentHolders(AGENT)
      expect(before.userIds).toEqual([])
      const memberCount = before.activeMembersWithoutAgent
      expect(memberCount).toBeGreaterThanOrEqual(2)

      await page.goto('/external-channels/new')
      await page.locator('#ch-name').fill(CHANNEL)
      await page.locator('#ch-host').click()
      await page.getByRole('option', { name: AGENT, exact: true }).click()
      await page.getByRole('button', { name: 'Continue' }).click()

      await page.locator('#ch-provider').click()
      await page.getByRole('option', { name: /Teams/ }).click()
      await page.locator('#teams-app-name').fill('Evenfire E2E Access Bot')
      await page.locator('#teams-app-id').fill(randomUUID())
      await page.locator('#teams-tenant-id').fill(randomUUID())
      await page.locator('#channel-cred-teams-app-password').fill(`fixture-value-${RUN}`)
      await page.getByRole('button', { name: 'Continue' }).click()

      const mode = page.getByRole('radiogroup', { name: 'Who can talk to this agent' })
      await expect(mode.getByRole('radio', { name: EVERYONE })).toBeChecked()
      await expect(
        page.getByText(
          'Every active Evenfire member gets access to this agent when you create the channel, and can talk to it here once their Teams account is linked.'
        )
      ).toBeVisible()

      const create = page.getByRole('button', { name: 'Create channel' })
      await expect(create).toBeEnabled({ timeout: WAIT_MS })
      await create.click()
      const confirmation = page.getByRole('alertdialog', { name: `Give ${AGENT} to everyone?` })
      await expect(confirmation).toContainText(
        `${memberCount} members who do not have the agent ${AGENT} will get it now, and members who join later will get it too, except guests who sign in without an invitation.`
      )
      const { body } = await acceptedWrite(
        page,
        'POST',
        '/api/v1/admin/communication-channels',
        () => confirmation.getByRole('button', { name: 'Create and give access' }).click()
      )
      expect(body.grantedEveryone).toEqual({ agent: AGENT, users: memberCount })
      await expect(page).toHaveURL(/\/external-channels$/, { timeout: WAIT_MS })

      expect(readStoredChannel(CHANNEL)).toMatchObject({
        hostRef: AGENT,
        mode: 'workspace',
        users: [],
        teams: [],
      })
      const after = await readAgentHolders(AGENT)
      expect(after.activeMembersWithoutAgent).toBe(0)
      expect(after.userIds).toHaveLength(memberCount)
      expect(after.userIds).toEqual(expect.arrayContaining([revoked.id, unlisted.id]))
      expect(await readContextUserIds(CONTEXT)).toEqual(after.userIds)
      holdersWhenOpen = after.userIds
    })

    await test.step('take the agent from one person on the agent page', async () => {
      await openAgentAccess(page)
      await expect(
        page.getByText(`${AGENT} has channels open to everyone: ${CHANNEL}.`)
      ).toBeVisible({ timeout: WAIT_MS })

      await page.getByRole('button', { name: `Actions for member ${revoked.name}` }).click()
      await page.getByRole('menuitem', { name: 'Revoke access' }).click()
      const confirmation = page.getByRole('alertdialog', { name: 'Revoke Member Access' })
      await confirmation.getByRole('button', { name: 'Revoke', exact: true }).click()
      await expect(page.getByText(`${revoked.name} can no longer use this agent.`)).toBeVisible({
        timeout: WAIT_MS,
      })

      const expected = holdersWhenOpen.filter(id => id !== revoked.id)
      expect(await readAgentHolders(AGENT)).toEqual({
        userIds: expected,
        activeMembersWithoutAgent: 1,
      })
      expect(await readContextUserIds(CONTEXT)).toEqual(expected)
      expect(readStoredChannel(CHANNEL).mode).toBe('workspace')
    })

    await test.step('an ordinary save of the open channel does not give the agent back', async () => {
      const renamed = 'Evenfire E2E Renamed Bot'
      await openEditStep(page, /Provider/)
      await page.locator('#teams-app-name').fill(renamed)
      const { response, body } = await saveChannel(page)
      expect(response.request().postDataJSON().accessChange).toEqual({})
      expect(body.accessChangeApplied).toBe(true)
      expect(body.grantedEveryone).toBeUndefined()

      // The new name shows that the save was written.
      expect(readStoredChannel(CHANNEL)).toMatchObject({
        mode: 'workspace',
        teamsAppName: renamed,
      })
      const holders = await readAgentHolders(AGENT)
      expect(holders.userIds).toContain(unlisted.id)
      expect(holders.userIds).not.toContain(revoked.id)
      expect(holders.activeMembersWithoutAgent).toBe(1)
    })

    await test.step('a user created while the channel is open gets the agent', async () => {
      const joined = await newPerson('joined')
      const holders = await readAgentHolders(AGENT)
      expect(holders.userIds).toContain(joined.id)
      expect(holders.userIds).not.toContain(revoked.id)
      expect(await readContextUserIds(CONTEXT)).toEqual(holders.userIds)
      expect(readStoredChannel(CHANNEL).users).toEqual([])
    })

    let listed: string[] = []
    await test.step('restrict the channel to a list without one of the holders', async () => {
      const before = await readAgentHolders(AGENT)
      await openEditStep(page, /Access/)
      await page.getByRole('radio', { name: SELECTED }).check()
      await expect(page.getByText(/^Everyone who has the agent is selected\./)).toBeVisible({
        timeout: WAIT_MS,
      })
      await expect(
        page.getByRole('tab', { name: `Members (${before.userIds.length})` })
      ).toBeVisible({ timeout: WAIT_MS })
      await page.getByRole('button', { name: `Remove ${unlisted.name}`, exact: true }).click()
      await expect(
        page.getByRole('tab', { name: `Members (${before.userIds.length - 1})` })
      ).toBeVisible()
      const { body } = await saveChannel(page)
      expect(body.accessChangeApplied).toBe(true)

      listed = before.userIds.filter(id => id !== unlisted.id)
      expect(readStoredChannel(CHANNEL)).toMatchObject({
        hostRef: AGENT,
        mode: 'members',
        users: listed,
        teams: [],
      })
      // Leaving the list takes the agent from nobody.
      expect(before.userIds).toContain(unlisted.id)
      expect(await readAgentHolders(AGENT)).toEqual(before)
    })

    await test.step('a user created after the restriction gets neither the agent nor a place in the list', async () => {
      const before = await readAgentHolders(AGENT)
      const late = await newPerson('late')
      const after = await readAgentHolders(AGENT)
      // The count shows that the new user exists and is active.
      expect(after.activeMembersWithoutAgent).toBe(before.activeMembersWithoutAgent + 1)
      expect(after.userIds).toEqual(before.userIds)
      expect(readStoredChannel(CHANNEL).users).toEqual(listed)

      await openAgentAccess(page)
      await grantOnAgentPage(page, 'member', late.name)

      const granted = await readAgentHolders(AGENT)
      expect(granted.userIds).toEqual([...before.userIds, late.id].sort())
      expect(await readContextUserIds(CONTEXT)).toEqual(granted.userIds)
      listed = [...listed, late.id].sort()
      expect(readStoredChannel(CHANNEL)).toMatchObject({
        mode: 'members',
        users: listed,
        teams: [],
      })
    })

    await test.step('a team granted on the agent page joins the list', async () => {
      await openAgentAccess(page)
      await page
        .getByRole('tablist', { name: 'Access type' })
        .getByRole('tab', { name: 'Teams' })
        .click()
      await grantOnAgentPage(page, 'team', TEAM)

      expect(await readAgentTeamIds(AGENT)).toEqual([teamId])
      expect(await readContextTeamIds(CONTEXT)).toEqual([teamId])
      expect(readStoredChannel(CHANNEL)).toMatchObject({
        mode: 'members',
        users: listed,
        teams: [teamId],
      })
    })
  })
})
