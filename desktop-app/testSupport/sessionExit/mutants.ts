/**
 * The product, broken on purpose in one place: each has to be found by the test it names, and for the
 * reason it gives. `find` is the text of the product, so a change there may ask for one here:
 * `mutants.config.ts` says which mutant no longer applies.
 */
export type Mutant = {
  file: string
  find: string
  replace: string
  cause: RegExp
  /** Without it, the model finds the mutant. */
  by?: 'scenarios' | `src/${string}.test.ts` | `ui/src/${string}.test.tsx`
}
const exits = 'src/sessionExit.ts'
const window = 'src/mainWindowDocument.ts'
const service = 'src/appService.ts'
const main = 'src/main.ts'
const replay = 'ui/src/hooks/useSessionInvalidationReplay.ts'
const lateMessage = /went to a document while a session was ending/
const appOfAna =
  /the document shows shell with null|is alive with|goes on in another|took the place of another/
const stays = (reason: string): Mutant => ({
  file: exits,
  find: '        exit.done()\n',
  replace: `        if (details.reason === '${reason}') exit.calledOff()\n        else exit.done()\n`,
  cause: appOfAna,
})
const forgetsMarks = 'for (const key of envKeys) this.exitedEnvKeys.add(key)'

export const mutants: Record<string, Mutant> = {
  // Every exit replaces the window.
  'exitWithoutReload:menu': stays('logout'),
  'exitWithoutReload:link': stays('password_updated'),
  'exitWithoutReload:server': stays('expired'),
  'exitWithoutReload:environment': stays('environment_switch'),
  environmentChangeSilent: {
    file: service,
    find: '        if (hadAuthenticatedScope)\n          this.finishSessionExit(',
    replace: '        if (false)\n          this.finishSessionExit(',
    cause: appOfAna,
  },
  'environmentChangeSilent:unsaved': {
    file: service,
    find: '          await leaveOldEnvironment().catch(() => undefined)\n',
    replace: '',
    cause: /goes on in another environment/,
  },
  failedLoginReloads: {
    file: service,
    find: '  private async settleInteractiveLoginAttempt(): Promise<void> {\n',
    replace:
      '  private async settleInteractiveLoginAttempt(): Promise<void> {\n    if (!this.sessionToken) await this.endCommittedSession(this.beginSessionExit())\n',
    cause: /exits by|reloads for/,
  },
  noVerdictReloads: {
    file: 'src/session/sessionCore.ts',
    find: '    if (this.refusal === refusal) this.refusal = null\n    return verdict\n',
    replace:
      "    if (this.refusal === refusal) this.refusal = null\n    if (verdict === 'inconclusive') void this.deps.runInCommit(() => this.deps.endSession(this.current!))\n    return verdict\n",
    cause: /exits by|reloads for/,
  },
  // One at a time, and never over a load.
  reloadOverLoading: {
    file: window,
    find: "if (this.window.isLoading()) this.replacement = 'waiting'\n    else this.reload()",
    replace: 'this.reload()',
    cause: /the window is gone/,
  },
  twoReloadsPending: {
    file: window,
    find: "    if (!this.window || this.replacement !== 'idle') return\n",
    replace: '    if (!this.window) return\n',
    cause: /reloads for|a reload over one/,
  },
  // What arrives from the moment the exit is asked for is for the next window.
  linkToDyingDocument: {
    file: window,
    find: 'return this.announced && !this.isBeingReplaced()',
    replace: 'return this.announced',
    cause: lateMessage,
  },
  logoutAnnouncedInQueue: {
    file: service,
    find: '    const exit = this.beginSessionExit()\n    return this.withNativeAuthEnvironmentCommit(async () => {\n',
    replace:
      '    let exit = NOBODY_WAITS_FOR_THE_EXIT\n    return this.withNativeAuthEnvironmentCommit(async () => {\n      exit = this.beginSessionExit()\n',
    cause: lateMessage,
  },
  'logoutAnnouncedLate:server': {
    file: service,
    find: '  private async endRejectedSession(): Promise<void> {\n    const exit = this.beginSessionExit()\n',
    replace:
      '  private async endRejectedSession(): Promise<void> {\n    const exit = { ended: (...it: any) => this.beginSessionExit().ended(...it), calledOff() {} }\n',
    cause: lateMessage,
  },
  'logoutAnnouncedLate:environment': {
    file: service,
    find: 'const exit = hadAuthenticatedScope ? this.beginSessionExit() : NOBODY_WAITS_FOR_THE_EXIT',
    replace:
      'const exit = { ended: (...it: any) => this.beginSessionExit().ended(...it), calledOff() {} }',
    cause: lateMessage,
  },
  failedChangeDropsLogoutMark: {
    file: window,
    find: 'calledOff: () => this.exits.delete(exit) && !this.isBeingReplaced(),',
    replace: 'calledOff: () => {\n        this.exits.clear()\n        return true\n      },',
    cause: /while a logout waits behind the change that failed/,
    by: 'scenarios',
  },
  exitCalledOffKeepsPhase: {
    file: service,
    find: '      releaseWake()\n      exit.calledOff()\n',
    replace: '      releaseWake()\n',
    cause: /the setup link .* arrived 0/,
  },
  calledOffKeepsLinks: {
    file: main,
    find: '    if (mainWindow && !mainWindow.isDestroyed()) tellWhetherItStays(mainWindow)\n',
    replace:
      "    mainWindow?.webContents.send('auth:signingOut', mainWindowDocument.isLeaving())\n",
    cause: /an environment that does not change after all/,
    by: 'scenarios',
  },
  signingOutUnsaid: {
    file: main,
    find: '    if (mainWindow && !mainWindow.isDestroyed()) tellWhetherItStays(mainWindow)\n',
    replace: '',
    cause: /the window does not say/,
  },
  signingOutTakenBack: {
    file: 'ui/src/hooks/domain/useAuthController.ts',
    find: 'setSigningOut(await window.clerum.auth.isSigningOut().catch(() => false))',
    replace: 'setSigningOut(false)',
    cause: /with another exit under way/,
    by: 'ui/src/hooks/domain/__tests__/useAuthController.sessionExit.test.tsx',
  },
  boundariesFight: {
    file: 'ui/src/components/DialogFocus/useDialogFocusBoundary.ts',
    find: 'actingBoundary() === boundary',
    replace: 'true',
    cause: /hangs from the body/,
    by: 'ui/src/components/SigningOutOverlay/__tests__/SigningOutOverlay.test.tsx',
  },
  laterDialogTakesFocus: {
    file: 'ui/src/components/SigningOutOverlay/index.tsx',
    find: '    aboveOthers: true,\n',
    replace: '',
    cause: /a dialog that opens later/,
    by: 'ui/src/components/SigningOutOverlay/__tests__/SigningOutOverlay.test.tsx',
  },
  closedDialogTakesAnother: {
    file: 'ui/src/components/DialogFocus/useDialogFocusBoundary.ts',
    find: 'openBoundaries.splice(openBoundaries.indexOf(boundary), 1)',
    replace: 'openBoundaries.pop()',
    cause: /the dialog under it closes first/,
    by: 'ui/src/components/SigningOutOverlay/__tests__/SigningOutOverlay.test.tsx',
  },
  signingOutForEver: {
    file: 'ui/src/hooks/domain/useAuthController.ts',
    find: 'isSigningOut().catch(() => false)',
    replace: 'isSigningOut()',
    cause: /does not even say/,
    by: 'ui/src/hooks/domain/__tests__/useAuthController.sessionExit.test.tsx',
  },
  signingOutUnsaidToTheNext: {
    file: main,
    find: '  return mainWindowDocument.isLeaving()\n',
    replace: '  return false\n',
    cause: /the window does not say/,
  },
  vetoStopsReload: {
    file: window,
    find: "return this.isLeaving() || (this.replacement !== 'idle' && !this.mayStay)",
    replace: 'return false',
    cause: /unsaved text kept/,
  },
  vetoKeepsLeavingWindowOpen: {
    file: window,
    find: "return this.isLeaving() || (this.replacement !== 'idle' && !this.mayStay)",
    replace: "return this.replacement !== 'idle' && !this.mayStay",
    cause: /a window with unsaved text closes/,
    by: 'scenarios',
  },
  // The links of the session go with it, and only those.
  exitKeepsLinks: {
    file: main,
    find: 'const appDeepLinkMinimumId = sandboxUiDeepLinkQueue.clear(later?.app)',
    replace: 'const appDeepLinkMinimumId = 1',
    cause: /^(ns\/app|offered)/,
  },
  exitKeepsDriveLinks: {
    file: main,
    find: 'const gfsDeepLinkMinimumId = gfsResourceDeepLinkQueue.clear(later?.gfs)',
    replace: 'const gfsDeepLinkMinimumId = 1',
    cause: /^(offered )?gfs:\/\//,
  },
  exitKeepsMcpOauth: {
    file: main,
    find: '    mcpOauthCompletionQueue.clear()\n',
    replace: '',
    cause: /^mcp-\d+ of a session/,
  },
  exitClearsLateLinks: {
    file: main,
    find: '  onLeaving: () => {\n',
    replace: '  onLeaving: () => {\n    setTimeout(() => sandboxUiDeepLinkQueue.clear())\n',
    cause: /^offered/,
  },
  emptyExitClearsLinks: {
    file: service,
    find: 'if (!keepLinks) this.onSandboxUiSessionInvalidated',
    replace: 'this.onSandboxUiSessionInvalidated',
    cause: /^(offered|mcp-\d+ arrived 0)/,
  },
  linkCrossesEnvironment: {
    file: service,
    find: 'keepLinks: keepUnclaimedLinks && !hadSession',
    replace: 'keepLinks: !hadSession',
    cause: /^(offered|ns\/app|gfs:\/\/)/,
  },
  handoffLost: {
    file: main,
    find: '  evenfireDeepLinkRouter.enqueuePending(link)\n',
    replace: '',
    cause: /the environment link .* arrived 0/,
  },
  handoffBehindLaterLinks: {
    file: main,
    find: '  evenfireDeepLinkRouter.enqueuePending(link)\n  await leaving\n',
    replace: '  await leaving\n  evenfireDeepLinkRouter.enqueuePending(link)\n',
    cause: /went ahead of the accepted/,
  },
  'handoffLost:preload': {
    file: 'src/preload.ts',
    find: "ipcRenderer.invoke('auth:logout', { nextEnvironment })",
    replace: "ipcRenderer.invoke('auth:logout')",
    cause: /all the way to main/,
    by: 'src/__tests__/preload.sessionState.test.ts',
  },
  // The next window does not bring back who left.
  newWindowRestores: {
    file: service,
    find: forgetsMarks,
    replace: 'void envKeys',
    cause: /came back after it ended|the next start finds/,
  },
  onlyLastEnvironmentMarked: {
    file: service,
    find: forgetsMarks,
    replace: `this.exitedEnvKeys.clear(); ${forgetsMarks}`,
    cause: /came back after it ended|the next start finds/,
  },
  olderNameUnmarked: {
    file: service,
    find: 'return [getActiveEnvKey(), ...getActiveLegacyEnvKeys()]',
    replace: 'return [getActiveEnvKey()]',
    cause: /older name/,
    by: 'src/__tests__/appService.sessionExit.test.ts',
  },
  repeatedStartRestores: {
    file: service,
    find: forgetsMarks,
    replace: 'void envKeys',
    cause: /starts again/,
    by: 'src/__tests__/appService.sessionExit.test.ts',
  },
  loginKeepsMark: {
    file: service,
    find: '      for (const key of this.activeEnvKeys()) this.exitedEnvKeys.delete(key)\n',
    replace: '',
    cause: /lifts the mark/,
    by: 'src/__tests__/appService.sessionExit.test.ts',
  },
  restoreOvertakesMark: {
    file: service,
    find: '      if (this.isRestoreBarred()) return null\n',
    replace: '',
    cause: /a restore that waits its turn/,
    by: 'scenarios',
  },
  denialInherited: {
    file: service,
    find: '        this.restoreSavedSessionInFlight = null\n        return null',
    replace: '        return null',
    cause: /denies to a window that fell does not serve/,
    by: 'scenarios',
  },
  restoresOverlap: {
    file: service,
    find: '    if (this.restoreSavedSessionInFlight) {\n      return await this.restoreSavedSessionInFlight\n    }\n',
    replace: '',
    cause: /leaves that question to the next one/,
    by: 'scenarios',
  },
  // Nothing begins for a document that is about to go.
  restoreFromReplaced: {
    file: service,
    find: '      if (this.isWindowBeingReplaced()) {\n',
    replace: '      if (false) {\n',
    cause: /brings nobody into the window that goes/,
    by: 'scenarios',
  },
  loginFromReplaced: {
    file: service,
    find: '    this.assertWindowStays()\n    let registered = false',
    replace: '    let registered = false',
    cause: /refuses at once/,
    by: 'src/__tests__/appService.sessionExit.test.ts',
  },
  turnFromReplaced: {
    file: service,
    find: '        this.assertWindowStays()\n        const generation',
    replace: '        const generation',
    cause: /a password login whose turn comes/,
    by: 'scenarios',
  },
  browserFromReplaced: {
    file: service,
    find: '    this.assertWindowStays()\n    const dispatch',
    replace: '    const dispatch',
    cause: /refuses at once/,
    by: 'src/__tests__/appService.sessionExit.test.ts',
  },
  browserTurnFromReplaced: {
    file: service,
    find: '      this.assertWindowStays()\n      hydrateDesktopRuntimeConfig()',
    replace: '      hydrateDesktopRuntimeConfig()',
    cause: /a browser sign-in whose turn comes/,
    by: 'scenarios',
  },
  // What the next window tells.
  staleBrowserOutcome: {
    file: service,
    find: "if (signIn.phase === 'ended') this",
    replace: 'if (false) this',
    cause: /it says Signed in\./,
  },
  reasonLost: {
    file: exits,
    find: 'return signedInUserId === null ? this.last : null',
    replace: 'return null',
    cause: /the reason is/,
  },
  reasonShownSignedIn: {
    file: exits,
    find: 'return signedInUserId === null ? this.last : null',
    replace: 'return this.last',
    cause: /is told with someone inside/,
  },
  addressLost: {
    file: exits,
    find: 'exit.email ?? before?.email ?? null',
    replace: 'exit.email',
    cause: /^the address is/,
  },
  environmentLost: {
    file: service,
    find: 'exit.ended({ reason, email, environment, savedTokenLeft }, envKeys)',
    replace:
      'exit.ended({ reason, email, environment: describeDesktopEnvironment(config.externalRestApiBaseUrl), savedTokenLeft }, envKeys)',
    cause: /the environment is/,
  },
  'removalFailureSilent:logout': {
    file: service,
    find: '{ ...left, envKeys }, { reason, savedTokenLeft }',
    replace: '{ ...left, envKeys }, { reason, savedTokenLeft: false }',
    cause: /a token remains: true/,
  },
  'removalFailureSilent:server': {
    file: service,
    find: "{ reason: 'expired', savedTokenLeft }",
    replace: "{ reason: 'expired', savedTokenLeft: false }",
    cause: /a token remains: true/,
  },
  'removalFailureSilent:environment': {
    file: service,
    find: "{ reason: 'environment_switch', savedTokenLeft }",
    replace: "{ reason: 'environment_switch', savedTokenLeft: false }",
    cause: /a token remains: true/,
  },
  'removalFailureSilent:renderer': {
    file: 'ui/src/lib/sessionExitStatuses.ts',
    find: '  if (exit.savedTokenLeft)\n',
    replace: '  if (false)\n',
    cause: /a token remains: true/,
  },
  tokenLeftForgotten: {
    file: exits,
    find: '      ...(tokenStays && { savedTokenLeft: true, environment: before.environment }),\n',
    replace: '',
    cause: /a token remains: true/,
  },
  tokenLeftSaidOnceGone: {
    file: exits,
    find: 'before?.savedTokenLeft && !this.tokenKeys.every(envKey => envKeys.includes(envKey))',
    replace: 'before?.savedTokenLeft',
    cause: /a token remains: false/,
  },
  'rejectedRemovalSilent:server': {
    file: service,
    find: '[string, ...string[]]\n    let savedTokenLeft = true',
    replace: '[string, ...string[]]\n    let savedTokenLeft = false',
    cause: /when the keychain rejects/,
    by: 'src/__tests__/appService.sessionExit.test.ts',
  },
  'rejectedRemovalSilent:environment': {
    file: service,
    find: 'const leaveOldEnvironment = async () => {\n      let savedTokenLeft = true',
    replace: 'const leaveOldEnvironment = async () => {\n      let savedTokenLeft = false',
    cause: /when the keychain rejects/,
    by: 'src/__tests__/appService.sessionExit.test.ts',
  },
  environmentTextAsItCame: {
    file: 'src/config.ts',
    find: "'Localhost' : quotable(appName)",
    replace: "'Localhost' : appName.trim()",
    cause: /names an environment/,
    by: 'src/__tests__/config.runtimeConfig.test.ts',
  },
  startedEnvironmentTextAsItCame: {
    file: 'src/config.ts',
    find: "quotable(currentConfig.appName ?? '')",
    replace: 'currentConfig.appName?.trim()',
    cause: /that the app was started with/,
    by: 'src/__tests__/config.runtimeConfig.test.ts',
  },
  curlyQuotesEndTheQuote: {
    file: 'src/config.ts',
    find: '/["“”„‟]/g',
    replace: '/"/g',
    cause: /names an environment/,
    by: 'src/__tests__/config.runtimeConfig.test.ts',
  },
  addressCutAtTheEnd: {
    file: 'src/config.ts',
    find: 'quotable(restBaseUrl, 29)',
    replace: 'quotable(restBaseUrl)',
    cause: /names an environment/,
    by: 'src/__tests__/config.runtimeConfig.test.ts',
  },
  tokenLeftUnderOneKey: {
    file: exits,
    find: 'this.tokenKeys.every(',
    replace: 'this.tokenKeys.some(',
    cause: /a key that the next exit did not try/,
    by: 'src/__tests__/sessionExit.test.ts',
  },
  // The barrier over the links, and the environment that they are for.
  barrierRestores: {
    file: service,
    find: '      if (!restore) {\n',
    replace: '      if (false) {\n',
    cause: /the document shows login with/,
  },
  barrierDropsLaterLinks: {
    file: replay,
    find: '          offerApps(finalQueues.apps)\n          return\n',
    replace: '          return\n',
    cause: /^offered/,
  },
  setupCrossesLinks: {
    file: service,
    find: '            this.invalidateSandboxUiSession({ cause: { setupToken: authorizationToken } })\n',
    replace: '            void 0\n',
    cause: /^(offered|ns\/app|gfs:\/\/)/,
  },
  // What main shows of the user who left.
  exitKeepsNotifications: {
    file: main,
    find: '  retire: () => shownNotifications.closeAll(),\n',
    replace: '  retire: () => undefined,\n',
    cause: /^a notification of/,
  },
  lateNotification: {
    file: 'src/ipc.ts',
    find: '    if (!service.getCachedUserId()) return { supported: true, id }\n',
    replace: '',
    cause: /^a notification of/,
  },
  pluginNotificationKept: {
    file: 'src/pluginSdkRuntime.ts',
    find: 'const sessionGoesOn = shownNotifications.add(notification)',
    replace: 'const sessionGoesOn = () => true',
    cause: /^a notification of/,
  },
  latePluginNotification: {
    file: 'src/pluginSdkRuntime.ts',
    find: "    if (!this.currentUserId()) return { delivered: false, reason: 'failed' }\n",
    replace: '',
    cause: /shows nothing once/,
    by: 'src/__tests__/pluginSdkRuntime.notificationDelivery.test.ts',
  },
  clickOutlivesSession: {
    file: 'src/shownNotifications.ts',
    find: 'return () => this.exits === exits',
    replace: 'return () => true',
    cause: /^a click/,
  },
  'dialogOutlivesSession:user': {
    file: service,
    find: 'if (this.getCachedUserId() !== askedBy || getActiveEnvKey() !== askedIn)',
    replace: 'if (getActiveEnvKey() !== askedIn)',
    cause: /connects nothing with/,
    by: 'src/__tests__/appService.mcpConnectorDisconnect.test.ts',
  },
  'dialogOutlivesSession:environment': {
    file: service,
    find: 'if (this.getCachedUserId() !== askedBy || getActiveEnvKey() !== askedIn)',
    replace: 'if (this.getCachedUserId() !== askedBy)',
    cause: /the same user in another environment/,
    by: 'src/__tests__/appService.mcpConnectorDisconnect.test.ts',
  },
  authorizeUrlOutlivesSession: {
    file: service,
    find: '    // The authorize URL binds the grant to the session that fetched it.\n    this.assertSandboxUiSessionEpoch(sessionEpoch)\n',
    replace: '',
    cause: /is not opened with somebody else/,
    by: 'src/__tests__/appService.mcpConnectorDisconnect.test.ts',
  },
  downloadOpensDialogForTheNext: {
    file: 'src/ipc.ts',
    find: '      if (!stays()) return { saved: false, filePath: null }\n',
    replace: '',
    cause: /opens no dialog/,
    by: 'scenarios',
  },
  saveDialogOutlivesSession: {
    file: 'src/ipc.ts',
    find: 'if (!stays() || saveResult.canceled',
    replace: 'if (saveResult.canceled',
    cause: /a save dialog accepted when .* writes no file/,
    by: 'scenarios',
  },
  'downloadOutlivesSession:user': {
    file: service,
    find: 'this.getCachedUserId() === askedBy && ',
    replace: '',
    cause: /when Ana has left and her window is about to go/,
    by: 'scenarios',
  },
  'downloadOutlivesSession:nobody': {
    file: service,
    find: 'askedBy !== null && ',
    replace: '',
    cause: /asked for once Ana has left/,
    by: 'scenarios',
  },
  'downloadOutlivesSession:environment': {
    file: service,
    find: ' && getActiveEnvKey() === askedIn',
    replace: '',
    cause: /Ana herself is inside, in another environment/,
    by: 'scenarios',
  },
  'downloadOutlivesSession:document': {
    file: 'src/ipc.ts',
    find: 'return () => isCurrent() && stays()',
    replace: 'return stays',
    cause: /when the window of Ana has fallen/,
    by: 'scenarios',
  },
  downloadEndsWithTheToken: {
    file: service,
    find: 'watchSession(): () => boolean {\n',
    replace:
      'watchSession(): () => boolean {\n    const token = this.sessionToken\n    if (token) return () => this.sessionToken === token\n',
    cause: /a token renewed meanwhile/,
    by: 'scenarios',
  },
  workflowResultEndsWithItsWindow: {
    file: 'src/ipc.ts',
    find: 'const stays = service.watchSession()\n      const bytes',
    replace: 'const stays = askerStays(event, service, getMainWindow)\n      const bytes',
    cause: /arrives although the window of Ana/,
    by: 'scenarios',
  },
  exportOpensDialogForTheNext: {
    file: 'src/gfs/zipStream.ts',
    find: 'if (job.destroyed || !stays())',
    replace: 'if (job.destroyed)',
    cause: /an export that is ready when .* opens no dialog/,
    by: 'scenarios',
  },
  exportDialogOutlivesSession: {
    file: 'src/gfs/zipStream.ts',
    find: "    if (!stays()) throw new Error('The ZIP job was destroyed')\n",
    replace: '',
    cause: /the dialog of an export accepted when .* leaves no file/,
    by: 'scenarios',
  },
  workflowResultOutlivesSession: {
    file: 'src/ipc.ts',
    find: "      if (!stays()) throw new Error('The session changed during the download')\n",
    replace: '',
    cause: /the result of a workflow that arrives when .* is not saved/,
    by: 'scenarios',
  },
  pluginFileOutlivesSession: {
    file: 'src/pluginSdkRuntime.ts',
    find: "    if (this.currentUserId() !== userId || getActiveEnvKey() !== envKey)\n      return { opened: false, reason: 'unavailable' }\n",
    replace: '',
    cause: /shows what ana opened with (bea|null)/,
    by: 'src/__tests__/pluginSdkRuntime.gfsPreview.test.ts',
  },
  auditBlamesTheNext: {
    file: 'src/pluginSdkBroker.ts',
    find: "{ code: 'unauthenticated' }, asker)",
    replace: "{ code: 'unauthenticated' })",
    cause: /gives nothing to a request whose user left/,
    by: 'src/__tests__/pluginSdkBroker.test.ts',
  },
  earlierNotificationsStay: {
    file: 'src/shownNotifications.ts',
    find: '      Notification.removeAll?.()\n',
    replace: '',
    cause: /those of an earlier run/,
    by: 'src/__tests__/shownNotifications.test.ts',
  },
  bannerTakenForClosed: {
    file: 'src/shownNotifications.ts',
    find: "if (details?.reason !== 'timedOut') this",
    replace: 'this',
    cause: /closes what is still there/,
    by: 'src/__tests__/shownNotifications.test.ts',
  },
  ...Object.fromEntries(
    (
      [
        [
          'pluginCacheCrossesUsers',
          '[grantKey.envKey, userId, capability, params]',
          '[capability, params]',
          /the cached answer of another/,
        ],
        [
          'pluginCacheKeepsWhatCrossed',
          ' && this.invalidations === invalidations',
          '',
          /an answer that an invalidation crossed/,
        ],
        [
          'pluginAsksAsTheNext',
          '    if (!isStillTheirs()) return this.refuseWhoLeft(surface, capability, grantKey)\n\n    const cacheKey',
          '    const cacheKey',
          /asks nothing in the name of/,
        ],
        [
          'pluginAnswersWhoLeft',
          '    if (!isStillTheirs()) return this.refuseWhoLeft(surface, capability, grantKey)\n\n    const serialized',
          '    const serialized',
          /gives nothing to a request whose user left/,
        ],
      ] as const
    ).map(([name, find, replace, cause]): [string, Mutant] => [
      name,
      {
        file: 'src/pluginSdkBroker.ts',
        find,
        replace,
        cause,
        by: 'src/__tests__/pluginSdkBroker.test.ts',
      },
    ])
  ),
  // What outlives the document that asked for it.
  orphanLogin: {
    file: 'src/ipc.ts',
    find: '      signedIn()\n',
    replace: '',
    cause: /the renderer falls during a login/,
    by: 'scenarios',
  },
  'orphanEnvironmentChange:setup': {
    file: service,
    find: '        return this.sessionGeneration\n      }).finally(() => begun && onSettled?.())',
    replace: '        return this.sessionGeneration\n      })',
    cause: /a setup that outlives its window/,
    by: 'scenarios',
  },
  ...Object.fromEntries(
    (
      [
        ['selected', '.selectRuntimeConfig(sanitizeString(payload?.optionId))\n      '],
        ['cleared', 'service.clearRuntimeConfigSelection()'],
        ['deleted', '.deleteRuntimeConfig(sanitizeString(payload?.optionId))\n      '],
      ] as const
    ).map(([how, call]): [string, Mutant] => [
      `orphanEnvironmentChange:${how}`,
      {
        file: 'src/ipc.ts',
        find: `${call}.finally(refreshIfGone(event))`,
        replace: call,
        cause: new RegExp(`an environment ${how} by a window that falls`),
        by: 'scenarios',
      },
    ])
  ),
  'orphanEnvironmentChange:selected from a link': {
    file: service,
    find: '        sessionGeneration: this.sessionGeneration,\n      }\n    }).finally(() => begun && onSettled?.())',
    replace: '        sessionGeneration: this.sessionGeneration,\n      }\n    })',
    cause: /an environment selected from a link by a window that falls/,
    by: 'scenarios',
  },
  refusedSetupReloads: {
    file: service,
    find: '        return this.sessionGeneration\n      }).finally(() => begun && onSettled?.())',
    replace: '        return this.sessionGeneration\n      }).finally(() => onSettled?.())',
    cause: /just before a logout is dropped/,
    by: 'scenarios',
  },
  'orphanEnvironmentChange:saved': {
    file: service,
    find: '      this.refreshActiveProfileOrigin()\n    }).finally(() => begun && onSettled?.())',
    replace: '      this.refreshActiveProfileOrigin()\n    })',
    cause: /an environment saved by a window that falls/,
    by: 'scenarios',
  },
  refreshLosesUnsavedText: {
    file: window,
    find: "    if (this.replacement === 'idle') this.mayStay = true\n",
    replace: '',
    cause: /a window with unsaved text stays/,
    by: 'scenarios',
  },
  exitMayBeRefused: {
    file: window,
    find: '    this.mayStay = false\n    this.begin()\n',
    replace: '    this.begin()\n',
    cause: /an exit that comes while a window may still stay/,
    by: 'scenarios',
  },
  vetoLeavesItUnready: {
    file: window,
    find: "    if (this.replacement !== 'reloading') return 'close'\n    this.replacement = 'idle'\n",
    replace: "    return 'refresh'\n",
    cause: /a window with unsaved text stays/,
    by: 'scenarios',
  },
  vetoKeepsLinks: {
    file: main,
    find: '  if (!mainWindowDocument.isBeingReplaced()) deliverHeldLinks(window)\n',
    replace: '',
    cause: /a window with unsaved text stays/,
    by: 'scenarios',
  },
  refreshAsksTheUser: {
    file: main,
    find: "      if (wanted === 'refresh') return tellWhetherItStays(window)\n",
    replace: "      if (wanted === 'refresh') tellWhetherItStays(window)\n",
    cause: /a window with unsaved text stays/,
    by: 'scenarios',
  },
  signingOutStays: {
    file: main,
    find: "  window.webContents.send('auth:signingOut', mainWindowDocument.isLeaving())\n",
    replace: '',
    cause: /stays after an exit was called off/,
    by: 'scenarios',
  },
  // What a document left open.
  streamsOutliveDocument: {
    file: 'src/ipc.ts',
    find: '    service.stopStreamsForOwner(sender.id)\n',
    replace: '',
    cause: /\d+ streams of dead/,
  },
  zipOutlivesDocument: {
    file: 'src/ipc.ts',
    find: '    closeZipJobsOf(documentId)\n',
    replace: '',
    cause: /\d+ files and \d+ exports|^no room/,
  },
}
