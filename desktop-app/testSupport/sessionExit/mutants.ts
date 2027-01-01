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
const lateMessage = /I6 .* went to a document while a session was ending/
const appOfAna = /I4 the document shows shell with null|I1/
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
    cause: /I1 .* goes on in another environment/,
  },
  failedLoginReloads: {
    file: service,
    find: '  private async settleInteractiveLoginAttempt(): Promise<void> {\n',
    replace:
      '  private async settleInteractiveLoginAttempt(): Promise<void> {\n    if (!this.sessionToken) await this.endCommittedSession(this.beginSessionExit())\n',
    cause: /I5/,
  },
  noVerdictReloads: {
    file: 'src/session/sessionCore.ts',
    find: '    if (this.refusal === refusal) this.refusal = null\n    return verdict\n',
    replace:
      "    if (this.refusal === refusal) this.refusal = null\n    if (verdict === 'inconclusive') void this.deps.runInCommit(() => this.deps.endSession(this.current!))\n    return verdict\n",
    cause: /I5/,
  },
  // One at a time, and never over a load.
  reloadOverLoading: {
    file: window,
    find: "if (this.window.isLoading()) this.replacement = 'waiting'\n    else this.reload()",
    replace: 'this.reload()',
    cause: /I4 the window is gone/,
  },
  twoReloadsPending: {
    file: window,
    find: "    if (this.replacement !== 'idle') return\n",
    replace: '',
    cause: /I7/,
  },
  // What arrives from the moment the exit is asked for is for the next window.
  linkToDyingDocument: {
    file: window,
    find: 'return this.ready && this.exits.size === 0',
    replace: 'return this.ready',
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
    cause: /I6 the setup link .* arrived 0/,
  },
  calledOffKeepsLinks: {
    file: main,
    find: '    if (!leaving) deliverHeldLinks(mainWindow)\n',
    replace: '',
    cause: /an environment that does not change after all/,
    by: 'scenarios',
  },
  signingOutUnsaid: {
    file: main,
    find: "    mainWindow.webContents.send('auth:signingOut', leaving)\n",
    replace: '',
    cause: /I4 the window does not say/,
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
    cause: /I4 the window does not say/,
  },
  vetoStopsReload: {
    file: window,
    find: 'ignoresUnloadVeto(): boolean {\n    return this.isBeingReplaced()',
    replace: 'ignoresUnloadVeto(): boolean {\n    return false',
    cause: appOfAna,
  },
  vetoKeepsLeavingWindowOpen: {
    file: window,
    find: 'ignoresUnloadVeto(): boolean {\n    return this.isBeingReplaced()',
    replace: "ignoresUnloadVeto(): boolean {\n    return this.replacement !== 'idle'",
    cause: /a window with unsaved text closes/,
    by: 'scenarios',
  },
  // The links of the session go with it, and only those.
  exitKeepsLinks: {
    file: main,
    find: 'const appDeepLinkMinimumId = sandboxUiDeepLinkQueue.clear(later?.app)',
    replace: 'const appDeepLinkMinimumId = 1',
    cause: /I2 ns\/app|I6 offered/,
  },
  exitKeepsDriveLinks: {
    file: main,
    find: 'const gfsDeepLinkMinimumId = gfsResourceDeepLinkQueue.clear(later?.gfs)',
    replace: 'const gfsDeepLinkMinimumId = 1',
    cause: /I2 gfs:|I6 offered gfs:/,
  },
  exitKeepsMcpOauth: {
    file: main,
    find: '    mcpOauthCompletionQueue.clear()\n',
    replace: '',
    cause: /I2 mcp-/,
  },
  exitClearsLateLinks: {
    file: main,
    find: '  onLeaving: leaving => {\n',
    replace: '  onLeaving: leaving => {\n    setTimeout(() => sandboxUiDeepLinkQueue.clear())\n',
    cause: /I6 offered/,
  },
  emptyExitClearsLinks: {
    file: service,
    find: 'if (!keepLinks) this.onSandboxUiSessionInvalidated',
    replace: 'this.onSandboxUiSessionInvalidated',
    cause: /I6 (offered|mcp-\d+ arrived 0)/,
  },
  linkCrossesEnvironment: {
    file: service,
    find: 'keepLinks: keepUnclaimedLinks && !hadSession',
    replace: 'keepLinks: !hadSession',
    cause: /I6 offered|I2 (ns|gfs)/,
  },
  handoffLost: {
    file: main,
    find: '  evenfireDeepLinkRouter.enqueuePending(link)\n',
    replace: '',
    cause: /I6 the environment link .* arrived 0/,
  },
  handoffBehindLaterLinks: {
    file: main,
    find: '  evenfireDeepLinkRouter.enqueuePending(link)\n  await leaving\n',
    replace: '  await leaving\n  evenfireDeepLinkRouter.enqueuePending(link)\n',
    cause: /I6 .* went ahead of the accepted/,
  },
  'handoffLost:preload': {
    file: 'src/preload.ts',
    find: "ipcRenderer.invoke('auth:logout', { nextEnvironment })",
    replace: "ipcRenderer.invoke('auth:logout')",
    cause: /all the way to main/,
    by: 'src/__tests__/preload.sessionState.test.ts',
  },
  // The next window does not bring back who left.
  newWindowRestores: { file: service, find: forgetsMarks, replace: 'void envKeys', cause: /I3/ },
  onlyLastEnvironmentMarked: {
    file: service,
    find: forgetsMarks,
    replace: `this.exitedEnvKeys.clear(); ${forgetsMarks}`,
    cause: /I3/,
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
    cause: /I4 it says Signed in\./,
  },
  reasonLost: {
    file: exits,
    find: 'return signedInUserId === null ? this.last : null',
    replace: 'return null',
    cause: /I4 the reason is/,
  },
  reasonShownSignedIn: {
    file: exits,
    find: 'return signedInUserId === null ? this.last : null',
    replace: 'return this.last',
    cause: /C3/,
  },
  addressLost: {
    file: exits,
    find: 'exit.email ?? before?.email ?? null',
    replace: 'exit.email',
    cause: /CA-68/,
  },
  environmentLost: {
    file: service,
    find: 'exit.ended({ reason, email, environment, savedTokenLeft }, envKeys)',
    replace:
      'exit.ended({ reason, email, environment: describeDesktopEnvironment(config.externalRestApiBaseUrl), savedTokenLeft }, envKeys)',
    cause: /I4 the environment is/,
  },
  'removalFailureSilent:logout': {
    file: service,
    find: '{ ...left, envKeys }, { reason, savedTokenLeft }',
    replace: '{ ...left, envKeys }, { reason, savedTokenLeft: false }',
    cause: /I4 a token remains: true/,
  },
  'removalFailureSilent:server': {
    file: service,
    find: "{ reason: 'expired', savedTokenLeft }",
    replace: "{ reason: 'expired', savedTokenLeft: false }",
    cause: /I4 a token remains: true/,
  },
  'removalFailureSilent:environment': {
    file: service,
    find: "{ reason: 'environment_switch', savedTokenLeft }",
    replace: "{ reason: 'environment_switch', savedTokenLeft: false }",
    cause: /I4 a token remains: true/,
  },
  'removalFailureSilent:renderer': {
    file: 'ui/src/lib/sessionExitStatuses.ts',
    find: '  if (exit.savedTokenLeft)\n',
    replace: '  if (false)\n',
    cause: /I4 a token remains: true/,
  },
  tokenLeftForgotten: {
    file: exits,
    find: '      ...(tokenStays && { savedTokenLeft: true, environment: before.environment }),\n',
    replace: '',
    cause: /I4 a token remains: true/,
  },
  tokenLeftSaidOnceGone: {
    file: exits,
    find: 'before?.savedTokenLeft && !this.tokenKeys.every(envKey => envKeys.includes(envKey))',
    replace: 'before?.savedTokenLeft',
    cause: /I4 a token remains: false/,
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
    cause: /I4 the document shows login with/,
  },
  barrierDropsLaterLinks: {
    file: replay,
    find: '          offerApps(finalQueues.apps)\n          return\n',
    replace: '          return\n',
    cause: /I6 offered/,
  },
  setupCrossesLinks: {
    file: service,
    find: '            this.invalidateSandboxUiSession({ cause: { setupToken: authorizationToken } })\n',
    replace: '            void 0\n',
    cause: /I6 offered|I2 (ns|gfs)/,
  },
  // What a document left open.
  streamsOutliveDocument: {
    file: 'src/ipc.ts',
    find: '    service.stopStreamsForOwner(sender.id)\n',
    replace: '',
    cause: /I9 \d+ streams of dead/,
  },
  zipOutlivesDocument: {
    file: 'src/ipc.ts',
    find: '    closeZipJobsOf(documentId)\n',
    replace: '',
    cause: /I9 \d+ files and \d+ exports|I9 no room/,
  },
}
