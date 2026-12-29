import { expect, test } from '@playwright/test'
import {
  ensureUserCanAccessAgent,
  workflowApprovalMediumAccountCount,
} from '../telegramApprovalMediumVerification'
import {
  TELEGRAM_PROVIDER_USER_ID,
  applyTelegramCommunicationChannel,
  configureChannelReaderTelegramApiRoot,
  expectChannelReaderLoadedTelegram,
  fakeTelegramPollingCount,
  fakeTelegramSentMessages,
  installFakeTelegramProvider,
  removeFakeTelegramProvider,
  removeTelegramCommunicationChannel,
  restoreChannelReaderTelegramApiRoot,
  waitForChannelReader,
} from '../third-party-authn-first-party-mcphost/fakeTelegramProvider'
import { HOST_REF } from '../third-party-authn-first-party-mcphost/telegramE2eClient'
import {
  type TelegramMediumBinding,
  cleanupTelegramMediumBinding,
  enrollTelegramMedium,
} from '../third-party-authn-first-party-mcphost/workflowApprovalJourney'
import { E2E_EMAIL, clearSession, launchAndLogin, loginAs } from '../workflowUi'
import { expectDesktopSdkNotificationInBell } from './desktopSdkClientNotification'
import {
  applySdkWorkloadRecipe,
  cleanupSdkWorkloadRecipe,
  createSdkWorkloadGrants,
  enableChannelFallback,
  expireNotificationGraceWindow,
  fetchNotificationDeliveryRow,
  makeScopedSdkRecipeName,
  notificationGraceSecondsRemaining,
  purgeStaleSdkNotifications,
  resetUserNotificationPreferences,
  restartSdkCallerWorkload,
  storedChannelFallback,
  waitForChannelReaderTerminalDelivery,
  waitForDesktopNotificationAck,
  waitForSdkCallerNotification,
  waitForSdkPromptBridgeInvocation,
} from './sdkWorkloadFixture'

// Body emitted by tests/e2e/fixtures/workflow-plugin-sdk-e2e/src/index.js. The
// fake Telegram channel and the desktop bell both surface this exact text, so
// it doubles as the business signal that proves the SDK notification — not some
// other delivery — reached the medium under test.
const SDK_NOTIFICATION_BODY = 'Sent by the plugin workload SDK E2E fixture.'

// Private Telegram /verify enrollment requires chatId === senderId. Keep one
// stable id so the CommunicationChannel allowlist, verified medium account,
// and fakeTelegramSentMessages fallback signal all align.
const TELEGRAM_BINDING: TelegramMediumBinding = {
  providerUserId: TELEGRAM_PROVIDER_USER_ID,
  providerChannelId: TELEGRAM_PROVIDER_USER_ID,
}

// Second seeded E2E user, resolved the same way as the cross-user delivery
// suite (evenfireSandboxUiCrossUserDelivery.test.ts) so both suites address
// the same account.
const SECOND_EMAIL = process.env.E2E_SECOND_USER_EMAIL || 'test2@clerum.io'

// Private binding of the second user. Its id differs from
// TELEGRAM_PROVIDER_USER_ID and TELEGRAM_CHAT_ID, so each user's Telegram
// account and fake chat stay separate inside the one CommunicationChannel.
const CONTROL_BINDING: TelegramMediumBinding = {
  providerUserId: '654321',
  providerChannelId: '654321',
}

test.describe('Plugin Workload SDK notifications', () => {
  test('positive: SDK workload calls the LLM and the user reads the notification in the Desktop bell', async () => {
    test.setTimeout(360_000)
    const marker = `desktop-${Date.now().toString(36)}`
    const recipeName = makeScopedSdkRecipeName(marker)
    let userId = ''
    let notificationId = ''

    try {
      await test.step('Precondition: authorized SDK workload targets the logged-in desktop user', async () => {
        await clearSession()
        cleanupSdkWorkloadRecipe(recipeName)
        const login = await loginAs(E2E_EMAIL)
        userId = login.userId
        expect(userId).toMatch(/^[0-9a-f-]{36}$/)
        // The desktop app only renders the authenticated shell (and the
        // notification bell) when the user is associated with an agent, so seed
        // the user→agent access the same way the offline-fallback test does.
        ensureUserCanAccessAgent(userId, HOST_REF)
        // Isolation: drop any non-terminal SDK deliveries a prior run left
        // queued so per-notification assertions only see this test's delivery.
        purgeStaleSdkNotifications(userId)
        applySdkWorkloadRecipe(recipeName, userId)
        await createSdkWorkloadGrants(recipeName, userId)
      })

      await test.step('SDK workload performs an LLM (promptBridge) round-trip', async () => {
        restartSdkCallerWorkload(recipeName)
        // Business signal: the workload only logs an invocationId after the SDK
        // proxied the prompt to the LLM and returned a response.
        const invocationId = await waitForSdkPromptBridgeInvocation(recipeName)
        expect(invocationId.length).toBeGreaterThan(0)
      })

      await test.step('SDK workload enqueues a clientNotification for the granted user', async () => {
        notificationId = await waitForSdkCallerNotification(recipeName)
        const queued = fetchNotificationDeliveryRow(notificationId)
        expect(queued).toMatchObject({
          eventType: 'plugin_workload_sdk.notification',
          status: 'queued',
          userId,
          deliveredMedium: null,
        })
      })

      await test.step('Open Desktop, read the SDK notification from the bell, and ACK on display', async () => {
        const { app, page } = await launchAndLogin(E2E_EMAIL)
        try {
          // Visible UI signal: the SDK notification renders in the bell panel.
          await expectDesktopSdkNotificationInBell(page, recipeName, SDK_NOTIFICATION_BODY)
          // Business signal: desktop display drives the terminal ACK to the
          // desktop medium (never Telegram while the user is connected).
          await waitForDesktopNotificationAck(notificationId, userId)
          const delivered = fetchNotificationDeliveryRow(notificationId)
          expect(delivered).toMatchObject({
            status: 'sent',
            deliveredMedium: 'desktop',
            userId,
          })
        } finally {
          await app.close().catch(() => undefined)
        }
      })
    } finally {
      cleanupSdkWorkloadRecipe(recipeName)
    }
  })

  test('negative: offline user falls back to Telegram after the desktop grace window', async () => {
    test.setTimeout(420_000)
    const marker = `telegram-${Date.now().toString(36)}`
    const recipeName = makeScopedSdkRecipeName(marker)
    let userId = ''
    let notificationId = ''

    try {
      await test.step('Precondition: fake Telegram channel reachable and SDK workload authorized', async () => {
        await clearSession()
        cleanupSdkWorkloadRecipe(recipeName)
        cleanupTelegramMediumBinding(TELEGRAM_BINDING)
        removeTelegramCommunicationChannel()

        installFakeTelegramProvider()
        configureChannelReaderTelegramApiRoot()
        applyTelegramCommunicationChannel(HOST_REF, [
          {
            providerChannelId: TELEGRAM_BINDING.providerChannelId,
            providerUserId: TELEGRAM_BINDING.providerUserId,
          },
        ])
        waitForChannelReader(HOST_REF)
        expectChannelReaderLoadedTelegram(HOST_REF)
        await expect
          .poll(() => fakeTelegramPollingCount(), {
            timeout: 30_000,
            intervals: [500, 1_000, 2_000],
            message: 'channel-reader should be polling fake Telegram before fallback',
          })
          .toBeGreaterThan(0)

        const login = await loginAs(E2E_EMAIL)
        userId = login.userId
        expect(userId).toMatch(/^[0-9a-f-]{36}$/)
        ensureUserCanAccessAgent(userId, HOST_REF)
        // Precondition: channel fallback must be enabled for this user. Clear any
        // stale preferences row, then opt in through the product PUT (the
        // fallback is off without a row). The user has one verified Telegram
        // account and no stored preference, so the delivery goes to it.
        resetUserNotificationPreferences(userId)
        await enableChannelFallback(login.userToken, userId)
        // Isolation: drop any non-terminal SDK deliveries a prior run left
        // queued; once fallback is enabled the channel-reader would otherwise
        // claim and send them to the fresh fake Telegram inbox.
        purgeStaleSdkNotifications(userId)

        // Realistic precondition: the user connected Telegram through the
        // challenge/confirm flow (not a direct DB insert), so the verified
        // medium account exists.
        await enrollTelegramMedium(login.userToken, userId, TELEGRAM_BINDING)
        expect(workflowApprovalMediumAccountCount(TELEGRAM_BINDING)).toBe(1)

        applySdkWorkloadRecipe(recipeName, userId)
        await createSdkWorkloadGrants(recipeName, userId)
      })

      await test.step('SDK workload enqueues a clientNotification while the user is offline', async () => {
        restartSdkCallerWorkload(recipeName)
        notificationId = await waitForSdkCallerNotification(recipeName)
        const queued = fetchNotificationDeliveryRow(notificationId)
        expect(queued).toMatchObject({
          eventType: 'plugin_workload_sdk.notification',
          status: 'queued',
          userId,
          deliveredMedium: null,
        })
      })

      await test.step('Route guard: no Telegram delivery while the desktop grace window is active', async () => {
        const graceSeconds = notificationGraceSecondsRemaining(notificationId)
        if (graceSeconds > 0) {
          // The desktop-first window is still open: the channel-reader must NOT
          // have fallen back to Telegram yet. We never open the Desktop app, so
          // the only way out is the grace-gated fallback we exercise next.
          // Filter to the SDK notification body: the enrollment challenge/confirm
          // flow (precondition) also messages this fake chat, and that unrelated
          // chatter must not be conflated with an SDK delivery.
          const duringGrace = fetchNotificationDeliveryRow(notificationId)
          expect(duringGrace?.deliveredMedium).not.toBe('telegram')
          expect(
            fakeTelegramSentMessages(TELEGRAM_PROVIDER_USER_ID).filter(message =>
              message.text.includes(SDK_NOTIFICATION_BODY)
            )
          ).toHaveLength(0)
        }
      })

      await test.step('Grace window elapses and the notification is delivered through Telegram', async () => {
        // Fast-forward only the grace clock; the real channel-reader still has
        // to claim the delivery and send it through the fake Telegram provider.
        expireNotificationGraceWindow(notificationId)

        // Authoritative business signal at the external boundary: the bot
        // actually emitted the SDK notification body to the verified chat. The
        // desktop app was never opened, so this can only be the messaging
        // fallback, not a desktop delivery.
        await expect
          .poll(
            () =>
              fakeTelegramSentMessages(TELEGRAM_PROVIDER_USER_ID).some(message =>
                message.text.includes(SDK_NOTIFICATION_BODY)
              ),
            {
              timeout: 90_000,
              intervals: [1_000, 2_000, 5_000],
              message: 'fake Telegram should receive the SDK notification body on fallback',
            }
          )
          .toBe(true)

        // The delivery row settles as terminal for this user and is not a
        // desktop ACK (delivered_medium never becomes 'desktop' here).
        await waitForChannelReaderTerminalDelivery(notificationId, userId)
        const delivered = fetchNotificationDeliveryRow(notificationId)
        expect(delivered?.status).toBe('sent')
        expect(delivered?.userId).toBe(userId)
        // S4: the channel terminal ACK now records the delivering medium, so
        // this is the verified-Telegram fallback (never a desktop delivery).
        expect(delivered?.deliveredMedium).toBe('telegram')
      })
    } finally {
      // Leave no opted-in preferences row for the next spec of this user. Soft
      // assertions record a failure without throwing, so they never replace an
      // error of the test body and the cleanups below still run.
      if (userId) {
        expect
          .soft(() => resetUserNotificationPreferences(userId), 'reset notification preferences')
          .not.toThrow()
        expect
          .soft(
            () => expect(storedChannelFallback(userId)).toBe(''),
            'the spec leaves no opted-in row'
          )
          .not.toThrow()
      }
      cleanupSdkWorkloadRecipe(recipeName)
      cleanupTelegramMediumBinding(TELEGRAM_BINDING)
      removeTelegramCommunicationChannel()
      restoreChannelReaderTelegramApiRoot()
      removeFakeTelegramProvider()
    }
  })

  test('negative: a user who has not opted in gets no Telegram delivery after the desktop grace window', async () => {
    // Twice the single-recipe fallback test: this test logs in, enrolls, applies
    // a recipe and waits for a notification once per user.
    test.setTimeout(840_000)
    const runId = Date.now().toString(36)
    const recipeNameA = makeScopedSdkRecipeName(`optout-a-${runId}`)
    const recipeNameB = makeScopedSdkRecipeName(`optout-b-${runId}`)
    let userIdA = ''
    let userTokenA = ''
    let userIdB = ''
    let notificationIdA = ''
    let notificationIdB = ''

    try {
      await test.step('Precondition: one Telegram channel, user A not opted in, user B opted in', async () => {
        await clearSession()
        cleanupSdkWorkloadRecipe(recipeNameA)
        cleanupSdkWorkloadRecipe(recipeNameB)
        cleanupTelegramMediumBinding(TELEGRAM_BINDING)
        cleanupTelegramMediumBinding(CONTROL_BINDING)
        removeTelegramCommunicationChannel()

        installFakeTelegramProvider()
        configureChannelReaderTelegramApiRoot()
        // One CommunicationChannel with both bindings: channel-reader claims for
        // both chats in the same claim statement.
        applyTelegramCommunicationChannel(HOST_REF, [
          {
            providerChannelId: TELEGRAM_BINDING.providerChannelId,
            providerUserId: TELEGRAM_BINDING.providerUserId,
          },
          {
            providerChannelId: CONTROL_BINDING.providerChannelId,
            providerUserId: CONTROL_BINDING.providerUserId,
          },
        ])
        waitForChannelReader(HOST_REF)
        expectChannelReaderLoadedTelegram(HOST_REF)
        await expect
          .poll(() => fakeTelegramPollingCount(), {
            timeout: 30_000,
            intervals: [500, 1_000, 2_000],
            message: 'channel-reader should be polling fake Telegram before fallback',
          })
          .toBeGreaterThan(0)

        // User A, the user under test: no preferences row, so the SDK claim
        // (unp.channel_fallback_enabled IS TRUE) excludes their deliveries.
        const loginA = await loginAs(E2E_EMAIL)
        userIdA = loginA.userId
        userTokenA = loginA.userToken
        expect(userIdA).toMatch(/^[0-9a-f-]{36}$/)
        ensureUserCanAccessAgent(userIdA, HOST_REF)
        resetUserNotificationPreferences(userIdA)
        expect(storedChannelFallback(userIdA), 'user A has not opted in').toBe('')
        purgeStaleSdkNotifications(userIdA)
        // User A needs an active Telegram account in the channel allowlist:
        // without it the claim's account join excludes the delivery and the
        // negative assertions below would hold for the wrong reason.
        await enrollTelegramMedium(userTokenA, userIdA, TELEGRAM_BINDING)
        expect(workflowApprovalMediumAccountCount(TELEGRAM_BINDING)).toBe(1)

        // User B, the control: opted in through the product PUT.
        const loginB = await loginAs(SECOND_EMAIL)
        userIdB = loginB.userId
        expect(userIdB).toMatch(/^[0-9a-f-]{36}$/)
        expect(userIdB).not.toBe(userIdA)
        ensureUserCanAccessAgent(userIdB, HOST_REF)
        resetUserNotificationPreferences(userIdB)
        await enableChannelFallback(loginB.userToken, userIdB)
        purgeStaleSdkNotifications(userIdB)
        await enrollTelegramMedium(loginB.userToken, userIdB, CONTROL_BINDING)
        expect(workflowApprovalMediumAccountCount(CONTROL_BINDING)).toBe(1)

        applySdkWorkloadRecipe(recipeNameA, userIdA)
        await createSdkWorkloadGrants(recipeNameA, userIdA)
        applySdkWorkloadRecipe(recipeNameB, userIdB)
        await createSdkWorkloadGrants(recipeNameB, userIdB)
      })

      await test.step('SDK workloads enqueue a notification for user A, then one for user B', async () => {
        restartSdkCallerWorkload(recipeNameA)
        notificationIdA = await waitForSdkCallerNotification(recipeNameA)
        expect(fetchNotificationDeliveryRow(notificationIdA)).toMatchObject({
          eventType: 'plugin_workload_sdk.notification',
          status: 'queued',
          userId: userIdA,
          deliveredMedium: null,
        })

        // Restarted only after user A's notification is queued.
        restartSdkCallerWorkload(recipeNameB)
        notificationIdB = await waitForSdkCallerNotification(recipeNameB)
        expect(fetchNotificationDeliveryRow(notificationIdB)).toMatchObject({
          eventType: 'plugin_workload_sdk.notification',
          status: 'queued',
          userId: userIdB,
          deliveredMedium: null,
        })
      })

      await test.step('Grace windows elapse: the opted-in user B is delivered through Telegram', async () => {
        expireNotificationGraceWindow(notificationIdA)
        expireNotificationGraceWindow(notificationIdB)

        // Liveness witness: channel-reader ran a claim statement after both
        // grace windows had elapsed and delivered user B's notification to
        // user B's chat.
        await expect
          .poll(
            () =>
              fakeTelegramSentMessages(CONTROL_BINDING.providerChannelId).some(message =>
                message.text.includes(SDK_NOTIFICATION_BODY)
              ),
            {
              timeout: 90_000,
              intervals: [1_000, 2_000, 5_000],
              message: "fake Telegram should receive the SDK notification body in user B's chat",
            }
          )
          .toBe(true)
        await waitForChannelReaderTerminalDelivery(notificationIdB, userIdB)
        expect(fetchNotificationDeliveryRow(notificationIdB)).toMatchObject({
          status: 'sent',
          userId: userIdB,
          deliveredMedium: 'telegram',
        })
      })

      await test.step('The user who has not opted in gets no Telegram delivery', async () => {
        // Both chats belong to one CommunicationChannel, so the claim statement
        // that delivered user B's notification also evaluated user A's, whose
        // grace window had already elapsed. It stays queued because the
        // opt-in predicate excludes it.
        expect(fetchNotificationDeliveryRow(notificationIdA)).toMatchObject({
          status: 'queued',
          userId: userIdA,
          deliveredMedium: null,
        })
        expect(
          fakeTelegramSentMessages(TELEGRAM_BINDING.providerChannelId).filter(message =>
            message.text.includes(SDK_NOTIFICATION_BODY)
          )
        ).toHaveLength(0)
      })

      await test.step('After user A opts in, the same notification is delivered through Telegram', async () => {
        // Only the opt-in changes: the account, the elapsed grace window and the
        // unexpired delivery already held, so the opt-in predicate is what
        // excluded the notification before.
        await enableChannelFallback(userTokenA, userIdA)

        await expect
          .poll(
            () =>
              fakeTelegramSentMessages(TELEGRAM_BINDING.providerChannelId).some(message =>
                message.text.includes(SDK_NOTIFICATION_BODY)
              ),
            {
              timeout: 90_000,
              intervals: [1_000, 2_000, 5_000],
              message: "fake Telegram should receive the SDK notification body in user A's chat",
            }
          )
          .toBe(true)
        await waitForChannelReaderTerminalDelivery(notificationIdA, userIdA)
        expect(fetchNotificationDeliveryRow(notificationIdA)).toMatchObject({
          status: 'sent',
          userId: userIdA,
          deliveredMedium: 'telegram',
        })
      })
    } finally {
      // A failed run must leave no queued delivery for either user: once a user
      // opts in, channel-reader would claim it and send it to the next run's
      // fake inbox. Soft assertions record a failure without throwing, so they
      // never replace an error of the test body and the cleanups below still
      // run.
      for (const userId of [userIdA, userIdB]) {
        if (userId) {
          expect
            .soft(() => purgeStaleSdkNotifications(userId), 'purge queued SDK notifications')
            .not.toThrow()
          expect
            .soft(() => resetUserNotificationPreferences(userId), 'reset notification preferences')
            .not.toThrow()
          expect
            .soft(
              () => expect(storedChannelFallback(userId)).toBe(''),
              'the spec leaves no opted-in row'
            )
            .not.toThrow()
        }
      }
      cleanupSdkWorkloadRecipe(recipeNameA)
      cleanupSdkWorkloadRecipe(recipeNameB)
      cleanupTelegramMediumBinding(TELEGRAM_BINDING)
      cleanupTelegramMediumBinding(CONTROL_BINDING)
      removeTelegramCommunicationChannel()
      restoreChannelReaderTelegramApiRoot()
      removeFakeTelegramProvider()
    }
  })
})
