import { type Page, expect, test } from '@playwright/test'
import {
  assertGfsFixtureCleaned,
  cleanupE2EUserTeamByName,
  cleanupGfsFixture,
  cleanupGfsWorkflowRecipeFixture,
  firstDataLine,
  getE2EUserId,
  getGfsGrantSummary,
  kubectlOut,
  runControlPostgresSql,
  seedE2EUserTeam,
  seedGfsDirectoryFixture,
  seedGfsWorkflowRecipeFixture,
  sqlLiteral,
  uniqueGfsFixtureName,
} from '../../../tests/e2e/gfsUiFixtures'
import { E2E_TEST_EMAIL, E2E_TEST_NAME } from '../../../tests/e2e/testUser'
import {
  CONTROL_UI_BASE_URL,
  loginControlUi,
  openGlobalFileSystemFromSidebar,
} from './gfs-control-ui-session'
import { exerciseGfsPerHostIsolationJourney } from './gfs-per-host-isolation-journey.test'
import { exerciseGfsResourceCrudJourney } from './gfs-resource-crud-journey.test'

const SUBJECT_PICKER_LABEL = 'Add people, teams, agents, or workflows'

async function chooseGrantSubject(
  panel: ReturnType<Page['getByRole']>,
  search: string,
  optionName: string
): Promise<void> {
  const input = panel.getByRole('combobox', { name: SUBJECT_PICKER_LABEL })
  await input.fill(search)
  const option = panel.getByRole('option', { name: optionName, exact: true })
  await expect(option).toBeVisible({ timeout: 20_000 })
  await option.click()
}

async function chooseRole(
  panel: ReturnType<Page['getByRole']>,
  roleName: 'Read' | 'Editor'
): Promise<void> {
  await panel.getByRole('button', { name: 'Access role for selected recipients' }).click()
  await panel.getByRole('option', { name: roleName, exact: true }).click()
}

export async function exerciseGfsBulkOperatorJourney(page: Page): Promise<void> {
  const targetUserId = getE2EUserId()
  const fixtureName = uniqueGfsFixtureName('e2e-gfs-operator')
  const teamName = uniqueGfsFixtureName('e2e-gfs-team')
  const workflowName = uniqueGfsFixtureName('e2e-gfs-workflow')

  try {
    const fixture = seedGfsDirectoryFixture(fixtureName)
    const targetTeam = seedE2EUserTeam(E2E_TEST_EMAIL, teamName)
    const workflowRecipe = seedGfsWorkflowRecipeFixture(workflowName)
    const grantPanel = () =>
      page.getByRole('dialog', { name: `Share folder ${fixture.name}`, exact: true })
    // Openable rows (folders, previewable files) render as role="button"
    // labelled "Open <name>", so they no longer expose the listitem role.
    const folderRow = (name: string) =>
      page
        .getByRole('list', { name: 'Current folder resources' })
        .getByRole('button', { name: `Open ${name}`, exact: true })

    await test.step('operator logs in and navigates to Global File System through the sidebar', async () => {
      await loginControlUi(page)
      await openGlobalFileSystemFromSidebar(page)
      await expect(page).toHaveURL(/\/global-file-system(?:$|\?)/, { timeout: 15_000 })
      await expect(page.getByRole('region', { name: 'EvenDrive browser' })).toBeVisible()
    })

    await exerciseGfsResourceCrudJourney({
      baseUi: CONTROL_UI_BASE_URL,
      fixture,
      folderRow,
      page,
    })
    await test.step('operator selects a mixed user, team, and per-runtime host batch through the visible picker', async () => {
      const panel = grantPanel()
      await expect(panel).toBeVisible()
      await expect(panel.getByLabel('Subject ID')).toHaveCount(0)
      await expect(
        panel.getByRole('checkbox', { name: 'Include contents of this folder' })
      ).toHaveCount(0)

      await chooseGrantSubject(panel, E2E_TEST_EMAIL, E2E_TEST_NAME)
      await chooseGrantSubject(panel, targetTeam.name, targetTeam.name)
      const selectedSubjects = panel.getByLabel('Grant subject', { exact: true })
      await expect(selectedSubjects).toContainText(E2E_TEST_NAME)
      await expect(selectedSubjects).toContainText(targetTeam.name)

      await chooseRole(panel, 'Editor')
      await chooseGrantSubject(panel, 'chatllm', 'chatllm (Stateful)')
      await chooseGrantSubject(panel, 'chatllm-stateless', 'chatllm-stateless (Stateless)')
      await expect(selectedSubjects).toContainText('chatllm (Stateful)')
      await expect(selectedSubjects).toContainText('chatllm-stateless (Stateless)')
      await expect(panel.getByText(/use read\/write access only/i)).toBeVisible()
      await chooseGrantSubject(panel, workflowRecipe.name, workflowRecipe.name)
      await expect(selectedSubjects).toContainText(workflowRecipe.name)
      await expect(selectedSubjects.getByRole('button', { name: /^Remove / })).toHaveCount(5)
      await expect(
        panel.getByRole('checkbox', { name: 'Include contents of this folder' })
      ).toBeChecked()
      await expect(
        panel.getByRole('button', { name: 'Access role for selected recipients' })
      ).toContainText('Editor')
    })

    await test.step('operator shares one atomic bulk grant and sees persisted access', async () => {
      const panel = grantPanel()
      const grantResponsePromise = page.waitForResponse(
        response =>
          response.request().method() === 'PUT' &&
          response.url().includes('/control-api/api/v1/gfs/grants')
      )
      await panel.getByRole('button', { name: 'Share', exact: true }).click()
      const grantResponse = await grantResponsePromise
      expect(grantResponse.status(), `${grantResponse.url()} ${await grantResponse.text()}`).toBe(
        200
      )

      const submittedBody = grantResponse.request().postDataJSON() as {
        subject?: unknown
        subjects?: Array<{ type: string; id?: string }>
        permissions?: string[]
      }
      const expectedSubjects = [
        { type: 'user', id: targetUserId },
        { type: 'team', id: targetTeam.id },
        { type: 'host', id: '1st:mcp-host/chatllm' },
        { type: 'host', id: '1st:mcp-host/chatllm-stateless' },
        { type: 'host', id: workflowRecipe.subjectId },
      ] as const
      expect(submittedBody.subject).toBeUndefined()
      expect(submittedBody.subjects).toEqual(expectedSubjects)
      expect(submittedBody.permissions).toEqual(['read', 'write'])
      await expect(page.getByText('Access shared.').last()).toBeVisible({ timeout: 15_000 })

      for (const subject of expectedSubjects) {
        await expect
          .poll(
            () =>
              getGfsGrantSummary({
                resourceId: fixture.resourceId,
                subjectType: subject.type,
                subjectId: subject.id,
              }),
            { timeout: 15_000, intervals: [250, 500, 1_000] }
          )
          .toMatchObject({
            permissions: ['read', 'write'],
            inherit: true,
            grantedBy: 'operator:',
          })
      }
      expect(
        getGfsGrantSummary({
          resourceId: fixture.resourceId,
          subjectType: 'host',
          subjectId: '1st:mcp-host/standalone',
        })
      ).toBeNull()
    })

    await test.step('closing and reopening the modal rehydrates persisted access and allows revocation', async () => {
      const panel = grantPanel()
      await panel.getByRole('button', { name: 'Close share dialog' }).click()
      await expect(panel).toHaveCount(0)

      await page.reload()
      await expect(page).toHaveURL(/\/global-file-system(?:$|\?)/, { timeout: 15_000 })
      await expect(page.getByRole('region', { name: 'EvenDrive browser' })).toBeVisible()
      const row = folderRow(fixture.name)
      await expect(row).toBeVisible({ timeout: 20_000 })
      await row.getByRole('button', { name: `Actions for ${fixture.name}` }).click()
      await page.getByRole('menuitem', { name: 'Share' }).hover()
      await page
        .getByRole('menu', { name: `Share options for ${fixture.name}` })
        .getByRole('menuitem', { name: 'Share' })
        .click()
      const reopenedPanel = grantPanel()
      await expect(reopenedPanel).toBeVisible()
      const existingAccess = reopenedPanel.getByRole('region', { name: 'People with access' })
      await expect(existingAccess.getByText(E2E_TEST_NAME, { exact: true })).toBeVisible()
      await expect(existingAccess.getByText(targetTeam.name, { exact: true })).toBeVisible()
      await expect(existingAccess.getByText('chatllm (Stateful)', { exact: true })).toBeVisible()
      await expect(
        existingAccess.getByText('chatllm-stateless (Stateless)', { exact: true })
      ).toBeVisible()
      await expect(existingAccess.getByText(workflowRecipe.name, { exact: true })).toBeVisible()
      await expect(existingAccess.getByText('Direct grant · user')).toHaveCount(1)
      await expect(existingAccess.getByText('Direct grant · team')).toHaveCount(1)
      await expect(existingAccess.getByText('Direct grant · host')).toHaveCount(3)

      const revokeResponsePromise = page.waitForResponse(
        response =>
          response.request().method() === 'DELETE' &&
          response.url().includes('/control-api/api/v1/gfs/grants/')
      )
      await existingAccess
        .getByRole('button', { name: `Actions for direct grant to ${E2E_TEST_NAME}` })
        .click()
      await page.getByRole('menuitem', { name: 'Remove access' }).click()
      const confirmation = page.getByRole('alertdialog')
      await expect(confirmation).toContainText('Remove access?')
      await confirmation.getByRole('button', { name: 'Remove access' }).click()
      const revokeResponse = await revokeResponsePromise
      expect(
        revokeResponse.status(),
        `${revokeResponse.url()} ${await revokeResponse.text()}`
      ).toBe(200)
      await expect(page.getByText('Access removed.').last()).toBeVisible({ timeout: 15_000 })
      await expect(existingAccess.getByText(E2E_TEST_NAME, { exact: true })).toHaveCount(0)
      await expect
        .poll(
          () =>
            getGfsGrantSummary({
              resourceId: fixture.resourceId,
              subjectType: 'user',
              subjectId: targetUserId,
            }),
          { timeout: 15_000, intervals: [250, 500, 1_000] }
        )
        .toBeNull()
    })

    await exerciseGfsPerHostIsolationJourney({
      fixture,
      page,
      unchangedHostSubjectIds: ['1st:mcp-host/chatllm-stateless', workflowRecipe.subjectId],
    })
    await test.step('operator remains a distinct singular grant target', async () => {
      const panel = grantPanel()
      await chooseGrantSubject(panel, 'Operator', 'Operator')
      await expect(panel.getByRole('button', { name: 'Remove Operator' })).toBeVisible()
      await chooseRole(panel, 'Read')
      await panel.getByRole('button', { name: 'Share', exact: true }).click()
      await expect(page.getByText('Access shared.').last()).toBeVisible({ timeout: 15_000 })
      await expect
        .poll(
          () =>
            getGfsGrantSummary({
              resourceId: fixture.resourceId,
              subjectType: 'operator',
            }),
          { timeout: 15_000, intervals: [250, 500, 1_000] }
        )
        .toMatchObject({ permissions: ['read', 'share'], inherit: true, grantedBy: 'operator:' })
    })

    await test.step('operator cannot submit without visible subject and permissions', async () => {
      const panel = grantPanel()
      await expect(panel.getByLabel('Subject ID')).toHaveCount(0)
      await expect(panel.getByRole('button', { name: 'Share', exact: true })).toHaveCount(0)
      await panel.getByRole('combobox', { name: SUBJECT_PICKER_LABEL }).fill('not-a-uuid')
      await expect(panel.getByText('No subjects found.')).toBeVisible()
      await expect(panel.getByRole('button', { name: 'Share', exact: true })).toHaveCount(0)
    })
  } finally {
    try {
      cleanupGfsWorkflowRecipeFixture(workflowName)
      expect(
        kubectlOut([
          '-n',
          'sandbox-recipes',
          'get',
          'workflowrecipe',
          workflowName,
          '--ignore-not-found=true',
          '-o',
          'name',
        ]).trim()
      ).toBe('')
    } finally {
      try {
        cleanupGfsFixture(fixtureName)
        assertGfsFixtureCleaned(fixtureName)
      } finally {
        cleanupE2EUserTeamByName(teamName)
        expect(
          firstDataLine(
            runControlPostgresSql(
              `SELECT COUNT(*)::text FROM teams WHERE name = ${sqlLiteral(teamName)};`
            )
          )
        ).toBe('0')
      }
    }
  }
}
