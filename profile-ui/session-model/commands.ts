import fc, { type AsyncCommand } from 'fast-check'
import { ANA, type Fault, INES, LUIS, type Tab, type World } from './world'

type Model = Record<string, never>
type Command = AsyncCommand<Model, World>

function command(name: string, run: (w: World) => Promise<void> | void): Command {
  return {
    check: () => true,
    run: async (_m, w) => {
      await run(w)
      await w.flush()
    },
    toString: () => name,
  }
}

const usable = (w: World, slot: number): Tab | null => {
  const tab = w.tabs[slot]
  return tab && tab.alive && !tab.frozen ? tab : null
}
const shown = (w: World, slot: number): Tab | null => {
  const tab = usable(w, slot)
  return tab?.view === 'in' && !tab.elsewhere ? tab : null
}
/** The page that shows the sign-in form. */
const atForm = (w: World, slot: number): Tab | null => {
  const tab = usable(w, slot)
  return tab?.view === 'signin' && !tab.elsewhere ? tab : null
}
/** The invitation page has no menu: nobody signs out there while one of its forms is busy. */
const INVITATION_FORMS = ['accept', 'invitation-password', 'reset']
/** What may change the session: a page sends one at a time, also after going elsewhere and back. */
const SESSION_FORMS = ['login', ...INVITATION_FORMS]
const free = (w: World, tab: Tab | null, forms = SESSION_FORMS): Tab | null =>
  tab && !forms.some(kind => w.pending(tab, kind)) ? tab : null
/** The password of Settings is not one of them: who signs out meanwhile can sign in again. */
const form = (w: World, tab: Tab | null): Tab | null => free(w, tab, ['password', ...SESSION_FORMS])
const mail = (id: string) => [ANA, LUIS, INES].find(u => u.id === id)!.email

/** A new link for each reset, except to try again one that ended without anybody knowing how. */
const resetLink = (w: World) => {
  const known = w.ops.filter(o => o.kind === 'reset' && [200, 409].includes(o.outcome?.status))
  return `reset ${known.length}`
}

export const act = {
  get: (slot: number, n: number, silent = false) =>
    command(`get(${slot}${silent ? ', silent' : ''})x${n}`, w => {
      const tab = shown(w, slot)
      if (!tab) return
      for (let i = 0; i < n; i += 1) {
        w.run(silent ? 'silent' : 'get', tab, op =>
          tab.coordinator.request('GET', '/api/v1/data', { op: op.id }, { silent })
        )
      }
    }),
  mutate: (slot: number) =>
    command(`mutate(${slot})`, w => {
      const tab = shown(w, slot)
      if (!tab) return
      w.run('mutate', tab, op => {
        const headers = { 'Idempotency-Key': `op ${op.id}` }
        return tab.coordinator.request('POST', '/api/v1/mutate', { op: op.id }, { headers })
      })
    }),
  /** The settings page reads `/me` by itself, when it opens and with its refresh button. */
  readMe: (slot: number) =>
    command(`readMe(${slot})`, w => {
      const tab = shown(w, slot)
      if (tab) w.run('me', tab, op => tab.coordinator.request('GET', '/api/v1/me', { op: op.id }))
    }),
  /** Saves the profile that the settings page read, for the person it was read for. */
  save: (slot: number) =>
    command(`save(${slot})`, w => {
      const tab = shown(w, slot)
      const profile = tab?.profile
      if (!tab || !profile || w.pending(tab, 'save')) return
      w.run('save', tab, async op => {
        const body = { op: op.id, userId: profile.id }
        const outcome = await tab.coordinator.request('PUT', '/api/v1/me/profile', body)
        if (outcome.kind === 'response' && outcome.status === 200 && tab.view === 'in') {
          w.run('check', tab, () => tab.coordinator.checkSession())
        }
        return outcome
      })
    }),
  check: (slot: number) =>
    command(`check(${slot})`, w => {
      const tab = usable(w, slot)
      // The pages do not ask while somebody signs in: the answer would be of the session before.
      if (!tab || w.pending(tab, 'login')) return
      w.run('check', tab, () => tab.coordinator.checkSession())
    }),
  login: (slot: number, user: string, password = 'right') =>
    command(`login(${slot}, ${user}, ${password})`, w => {
      const tab = free(w, atForm(w, slot))
      if (!tab) return
      w.run('login', tab, () => tab.coordinator.login(mail(user), password))
    }),
  oidc: (slot: number, user: string) =>
    command(`oidc(${slot}, ${user})`, w => {
      const tab = atForm(w, slot)
      if (tab && !w.pending(tab, 'login')) w.oidc(tab, user === 'ana' ? ANA : LUIS)
    }),
  /** From the sign-in form to «Forgot password», by a link of the app: nothing is unloaded. */
  leaveForm: (slot: number) =>
    command(`leaveForm(${slot})`, w => {
      const tab = atForm(w, slot)
      if (tab) tab.elsewhere = true
    }),
  backToForm: (slot: number) =>
    command(`backToForm(${slot})`, w => {
      const tab = usable(w, slot)
      if (!tab?.elsewhere) return
      tab.elsewhere = false
      if (tab.view === 'signin' && w.pending(tab, 'login')) {
        w.count('back to the sign-in form with its submit on its way')
      }
    }),
  accept: (slot: number) =>
    command(`accept(${slot})`, w => {
      const tab = form(w, usable(w, slot))
      if (tab) w.run('accept', tab, () => tab.coordinator.acceptInvitation('link', INES.email))
    }),
  invitationPassword: (slot: number) =>
    command(`invitationPassword(${slot})`, w => {
      const tab = form(w, usable(w, slot))
      if (!tab) return
      w.run('invitation-password', tab, op =>
        tab.coordinator.setInvitationPassword(INES.email, {
          invitationId: INES.id,
          password: 'x',
          token: 'link',
          email: INES.email,
          op: op.id,
        } as never)
      )
    }),
  reset: (slot: number, user: string) =>
    command(`reset(${slot}, ${user})`, w => {
      const tab = form(w, usable(w, slot))
      if (!tab) return
      w.run('reset', tab, () =>
        tab.coordinator.resetPassword({
          token: resetLink(w),
          email: mail(user),
          invitationId: 'i',
          password: 'x',
        })
      )
    }),
  password: (slot: number, right: boolean) =>
    command(`password(${slot}, ${right ? 'right' : 'wrong'})`, w => {
      const tab = form(w, shown(w, slot))
      if (!tab) return
      w.run(
        'password',
        tab,
        async op => {
          const outcome = await tab.coordinator.changePassword(
            JSON.stringify({ op: op.id, right, of: op.user!.id }),
            'new'
          )
          // Settings signs out after a successful change.
          if (outcome.kind === 'response' && outcome.status === 200 && tab.view === 'in') {
            w.run('logout', tab, () => tab.coordinator.logout())
          }
          return outcome
        },
        right
      )
    }),
  logout: (slot: number) =>
    command(`logout(${slot})`, w => {
      const tab = shown(w, slot)
      if (tab && INVITATION_FORMS.some(kind => w.pending(tab, kind))) return
      if (tab) w.run('logout', tab, () => tab.coordinator.logout())
    }),
  /** «Log out» in the screen of a page that could not know whether there is a session. */
  unavailableLogout: (slot: number) =>
    command(`unavailableLogout(${slot})`, w => {
      const tab = usable(w, slot)
      if (tab?.view !== 'unavailable') return
      if (INVITATION_FORMS.some(kind => w.pending(tab, kind))) return
      w.count('sign-out from the unavailable screen')
      w.run('logout', tab, () => tab.coordinator.logout())
    }),
  /** Next to the sign-in form after a sign-out nobody confirmed; not while somebody signs in. */
  retrySignOut: (slot: number) =>
    command(`retrySignOut(${slot})`, w => {
      const tab = atForm(w, slot)
      if (!tab) return
      if (['login', ...INVITATION_FORMS].some(kind => w.pending(tab, kind))) return
      const last = w.ops.filter(o => o.tab === tab && o.kind === 'logout').at(-1)
      if (!last?.outcome || last.outcome.confirmed || !tab.fencedInMemory) return
      w.count('sign-out tried again')
      w.run('logout', tab, () => tab.coordinator.logout())
    }),
  /** The button next to «this invitation is for somebody else». */
  invitationLogout: (slot: number) =>
    command(`invitationLogout(${slot})`, w => {
      const tab = form(w, usable(w, slot))
      const last = w.ops.filter(o => o.tab === tab && o.kind !== 'check').at(-1)
      if (tab && last?.outcome?.kind === 'other-account') {
        w.run('logout', tab, () => tab.coordinator.logout())
      }
    }),
  revoke: (user: string) =>
    command(`revokedElsewhere(${user})`, w =>
      w.server.revokeUser([ANA, LUIS, INES].find(u => u.id === user)!, 'elsewhere')
    ),
  v2Off: () => command('v2Off', w => void (w.server.issuesV2 = false)),
  v2On: () => command('v2On', w => void (w.server.issuesV2 = true)),
  advance: (ms: number) => command(`advance(${ms})`, w => w.advance(ms)),
  /** The token in the cookie expires with nothing on its way. */
  expire: () =>
    command('expire', async w => {
      const token = w.jar
      const s = token ? Math.max(0, token.exp + 6 - w.serverMs / 1_000) : 0
      if (s > 0) {
        w.serverMs += s * 1_000
      }
    }),
  almostExpire: () =>
    command('almostExpire', w => {
      const token = w.jar
      const s = token ? token.exp + 4 - w.serverMs / 1_000 : 0
      if (s > 0) w.serverMs += s * 1_000
    }),
  sleep: (ms: number, drops: boolean) =>
    command(`sleep(${ms}, ${drops ? 'drops' : 'keeps'} the network)`, w => w.sleep(ms, drops)),
  clockBack: (ms: number) => command(`clockBack(${ms})`, w => void (w.wallOffset -= ms)),
  freeze: (slot: number) =>
    command(`freeze(${slot})`, w => {
      const tab = usable(w, slot)
      if (tab) w.freeze(tab)
    }),
  thaw: (slot: number) =>
    command(`thaw(${slot})`, w => {
      const tab = w.tabs[slot]
      if (tab?.alive && tab.frozen) w.thaw(tab)
    }),
  close: (slot: number, queuedDie: boolean) =>
    command(`close(${slot}, queued ${queuedDie ? 'die' : 'go on'})`, w => {
      const tab = w.tabs[slot]
      if (tab?.alive) w.closeTab(tab, 'close', queuedDie)
    }),
  open: (slot: number) =>
    command(`open(${slot})`, w => {
      const tab = w.tabs[slot]
      if (tab && !tab.alive && !w.away.has(slot)) w.openTab(slot)
    }),
  reloadByUser: (slot: number) =>
    command(`userReload(${slot})`, w => {
      const tab = usable(w, slot)
      if (!tab) return
      w.closeTab(tab, 'reload', false)
      w.openTab(slot, true)
    }),
  fault: (path: string, fault: Fault) =>
    command(`fault(${path}, ${fault})`, w => void w.faults.push({ path, fault })),
  offline: (on: boolean) => command(`offline(${on})`, w => void (w.offline = on)),
  step: (n: number) => command(`step(${n})`, w => w.step(n)),
  rest: () => command('rest', w => w.settle()),
}

// The third page exists in a third of the worlds; without it, its commands do nothing.
const slot = fc.constantFrom(0, 1, 0, 1, 0, 1, 2)
const pages = fc.constantFrom([0, 1], [1, 0], [0, 1], [1, 0], [2, 0], [0, 2], [0, 0])
const user = fc.constantFrom('ana', 'luis')
const someSteps = fc.integer({ min: 1, max: 9 }).map(act.step)
const fault = fc
  .record({
    path: fc.constantFrom(
      '/auth/session/renew',
      '/auth/session/renew',
      '/me',
      '/auth/logout',
      '/auth/password-login',
      '/mutate',
      '/me/password',
      '/invitations/password',
      '/invitations/accept',
      '/invitations/password-reset',
      '/data'
    ),
    fault: fc.constantFrom<Fault>(
      '503',
      '503-applied',
      'lost-before',
      'lost-after',
      'hang-before',
      'hang-after',
      '429',
      'cut-body',
      'stall-body',
      'garbled',
      'api-down',
      'api-500',
      'api-429'
    ),
  })
  .map(f => act.fault(f.path, f.fault))
const anything = fc.oneof(
  { weight: 4, arbitrary: slot.map(s => act.get(s, 1)) },
  { weight: 4, arbitrary: slot.map(s => act.mutate(s)) },
  { weight: 1, arbitrary: slot.map(s => act.get(s, 1, true)) },
  { weight: 2, arbitrary: slot.map(s => act.check(s)) },
  { weight: 2, arbitrary: fc.tuple(slot, fc.boolean()).map(([s, r]) => act.password(s, r)) },
  { weight: 2, arbitrary: slot.map(s => act.logout(s)) },
  { weight: 2, arbitrary: slot.map(s => act.readMe(s)) },
  { weight: 1, arbitrary: slot.map(s => act.save(s)) },
  { weight: 1, arbitrary: slot.map(s => act.unavailableLogout(s)) },
  { weight: 1, arbitrary: slot.map(s => act.retrySignOut(s)) },
  { weight: 3, arbitrary: fc.tuple(slot, user).map(([s, u]) => act.login(s, u)) },
  { weight: 1, arbitrary: slot.map(s => act.invitationPassword(s)) }
)

/** Sequences that a uniform generator would hardly ever put together. */
const blocks = fc.oneof(
  // Settings, open in one page while somebody else enters in the other.
  fc
    .tuple(pages, fc.boolean(), fc.boolean(), someSteps, anything)
    .map(([[a, b], again, expired, st, x]) => [
      act.rest(),
      act.readMe(b),
      act.rest(),
      act.logout(a),
      act.rest(),
      act.login(a, 'luis'),
      act.rest(),
      ...(expired ? [act.expire()] : []),
      ...(again ? [act.readMe(b), st] : []),
      act.save(b),
      x,
    ]),
  // A page that opens without knowing, and the ways out of that screen.
  fc
    .tuple(
      pages,
      fc.constantFrom<Fault>('503', 'garbled', 'lost-before'),
      someSteps,
      user,
      someSteps,
      anything
    )
    .map(([[a, b], f, s1, u, s2, x]) => [
      act.rest(),
      act.expire(),
      act.fault('/me', f),
      act.reloadByUser(a),
      act.rest(),
      act.mutate(b),
      act.check(a),
      s1,
      act.unavailableLogout(a),
      s2,
      act.login(a, u),
      act.step(3),
      x,
    ]),
  // control-api down or over its limit just when somebody asks who it is: the edge says 404.
  fc
    .tuple(
      slot,
      fc.constantFrom('open', 'read', 'renewed', 'password', 'refused password'),
      fc.constantFrom<Fault>('api-down', 'api-429', 'api-500'),
      someSteps,
      anything
    )
    .map(([a, where, f, st, x]) => {
      const gone = act.fault('/me', f)
      const at = {
        open: [gone, act.reloadByUser(a)],
        read: [act.revoke('ana'), gone, act.get(a, 1)],
        // The edge refuses the expired token by itself: the 404 comes after renewing.
        renewed: [act.expire(), gone, gone, act.mutate(a)],
        password: [gone, act.password(a, true)],
        'refused password': [act.password(a, false), act.step(5), gone],
      }[where]!
      return [act.rest(), ...at, st, x]
    }),
  // The same with an invitation: its session over, to be renewed, or of somebody else.
  fc
    .tuple(
      slot,
      fc.constantFrom('over', 'expired', 'other'),
      fc.constantFrom<Fault>('api-down', 'api-429'),
      someSteps,
      anything
    )
    .map(([a, state, f, st, x]) => [
      act.rest(),
      ...(state === 'other' ? [] : [act.accept(a), act.rest()]),
      ...(state === 'over' ? [act.revoke('ines')] : []),
      ...(state === 'expired' ? [act.expire(), act.fault('/me', f)] : []),
      act.fault('/me', f),
      act.invitationPassword(a),
      st,
      x,
    ]),
  // An invitation whose acceptance fails, and is tried again.
  fc
    .tuple(
      slot,
      fc.constantFrom<Fault>('503', '429', 'lost-before', 'lost-after', 'api-down'),
      someSteps,
      anything
    )
    .map(([a, f, st, x]) => [
      act.rest(),
      act.fault('/invitations/accept', f),
      act.accept(a),
      st,
      x,
      act.rest(),
      act.accept(a),
    ]),
  // Away from the sign-in form with a submit on its way, and back before it is answered.
  fc
    .tuple(slot, user, fc.integer({ min: 1, max: 4 }), user, someSteps, anything)
    .map(([a, u, s1, v, s2, x]) => [
      act.rest(),
      act.logout(a),
      act.rest(),
      act.login(a, u),
      act.leaveForm(a),
      act.step(s1),
      act.backToForm(a),
      act.login(a, v),
      s2,
      x,
    ]),
  // Several pages queue behind a renew that nobody answers, and somebody signs in.
  {
    weight: 3,
    arbitrary: fc
      .tuple(pages, user, fc.integer({ min: 8, max: 15 }), someSteps, anything)
      .map(([[a, b], u, n, st, x]) => [
        act.rest(),
        act.expire(),
        ...Array.from({ length: 4 }, () => act.fault('/auth/session/renew', 'hang-after')),
        act.mutate(a),
        act.step(3),
        act.mutate(b),
        act.step(4),
        act.logout(2),
        act.step(3),
        act.login(2, u),
        ...Array.from({ length: n }, () => [act.advance(1_000), act.step(6)]).flat(),
        st,
        x,
      ]),
  },
  // The password of an invitation, renewed over a slow network or by a computer that slept.
  fc
    .tuple(
      slot,
      fc.integer({ min: 3, max: 9 }),
      fc.boolean(),
      fc.constantFrom(500, 1_500, 2_500),
      anything
    )
    .map(([a, n, sleeps, ms, x]) => [
      act.rest(),
      act.accept(a),
      act.rest(),
      act.expire(),
      act.invitationPassword(a),
      ...(sleeps
        ? [act.step(n), act.sleep(3_000_000, false)]
        : Array.from({ length: 6 }, () => [act.step(3), act.advance(ms)]).flat()),
      act.rest(),
      act.invitationPassword(a),
      x,
    ]),
  // The invited password saved without an answer, refused by an outage, or its session closed
  // elsewhere, and sent again while its token is still in force.
  fc
    .tuple(
      pages,
      fc.constantFrom<Fault | 'elsewhere'>(
        'lost-after',
        'hang-after',
        '503-applied',
        '503',
        'elsewhere'
      ),
      fc.constantFrom(0, 20_000, 1_200_000),
      someSteps,
      anything
    )
    .map(([[a, b], how, ms, st, x]) => [
      act.rest(),
      act.accept(a),
      act.rest(),
      ...(how === 'elsewhere'
        ? [act.revoke('ines')]
        : [act.fault('/invitations/password', how), act.invitationPassword(a), act.rest()]),
      act.sleep(ms, false),
      act.get(b, 1),
      act.invitationPassword(a),
      st,
      x,
    ]),
  // The session closed on another device with the password on its way, and the same person, or
  // another, back in the other page.
  fc
    .tuple(
      pages,
      fc.integer({ min: 4, max: 7 }),
      fc.integer({ min: 0, max: 3 }),
      fc.constantFrom('ana', 'ana', 'luis'),
      someSteps
    )
    .map(([[a, b], s1, s2, u, s3]) => [
      act.rest(),
      act.logout(b),
      act.rest(),
      act.check(a),
      act.rest(),
      act.login(a, 'ana'),
      act.rest(),
      act.password(a, true),
      act.step(s1),
      act.revoke('ana'),
      act.step(s2),
      act.login(b, u),
      s3,
    ]),
  // Somebody else back from an external provider, which waits for no turn, between the last check of
  // a page and what it sends after it: a click for the second time, or a password.
  {
    weight: 2,
    arbitrary: fc
      .tuple(
        pages,
        fc.constantFrom({ click: true, steps: 9 }, { click: false, steps: 2 }),
        fc.integer({ min: 0, max: 4 }),
        someSteps,
        anything
      )
      .map(([[a, b], { click, steps }, more, st, x]) => [
        act.rest(),
        act.logout(b),
        act.rest(),
        act.check(a),
        act.rest(),
        act.login(a, 'ana'),
        act.rest(),
        ...(click ? [act.expire(), act.mutate(a)] : [act.password(a, true)]),
        act.step(steps + more),
        act.oidc(b, 'luis'),
        st,
        x,
      ]),
  },
  // The invitation opened again with its session over, and sent while the page still checks.
  fc
    .tuple(slot, someSteps, anything)
    .map(([a, st, x]) => [
      act.rest(),
      act.accept(a),
      act.rest(),
      act.expire(),
      act.revoke('ines'),
      act.reloadByUser(a),
      st,
      act.invitationPassword(a),
      x,
    ]),
  // A password recovered by link in one page, answered badly, with the other page at work.
  fc
    .tuple(
      pages,
      user,
      fc.constantFrom<Fault>('503', '503-applied', 'lost-after', 'hang-after', 'garbled'),
      someSteps,
      anything
    )
    .map(([[a, b], u, f, st, x]) => [
      act.rest(),
      act.expire(),
      act.fault('/invitations/password-reset', f),
      act.mutate(b),
      act.reset(a, u),
      st,
      x,
    ]),
  // A sign-out nobody confirmed, tried again around a sign-in of the same page or of the other.
  fc
    .tuple(
      pages,
      fc.constantFrom<Fault>('503', 'lost-before', 'lost-after', 'garbled'),
      someSteps,
      fc.constantFrom('right', 'wrong'),
      user,
      someSteps
    )
    .map(([[a, b], f, s1, p, u, s2]) => [
      act.rest(),
      act.fault('/auth/logout', f),
      act.logout(a),
      act.step(6),
      act.login(b, u, p),
      s1,
      act.retrySignOut(a),
      s2,
      act.login(a, u),
    ]),
  // The invited password on its way while the same page asks and the session changes elsewhere.
  fc
    .tuple(
      pages,
      fc.constantFrom('expired', 'revoked', 'alive'),
      someSteps,
      fc.constantFrom('login', 'oidc', 'logout', 'accept', 'freeze'),
      user,
      someSteps,
      someSteps
    )
    .map(([[a, b], state, s1, how, u, s2, s3]) => [
      act.rest(),
      ...(how === 'login' || how === 'oidc' ? [act.logout(b), act.rest()] : []),
      act.accept(a),
      act.rest(),
      ...(how === 'login' || how === 'oidc' ? [] : [act.check(b)]),
      act.rest(),
      ...(state === 'alive' ? [] : [act.expire()]),
      ...(state === 'revoked' ? [act.revoke('ines')] : []),
      act.reloadByUser(a),
      ...(how === 'freeze' ? [act.get(b, 1), act.step(4), act.freeze(b)] : []),
      s1,
      act.invitationPassword(a),
      s2,
      how === 'login'
        ? act.login(b, u)
        : how === 'oidc'
          ? act.oidc(b, u)
          : how === 'logout'
            ? act.logout(b)
            : how === 'accept'
              ? act.accept(b)
              : act.advance(16_000),
      s3,
      act.check(a),
      act.step(6),
      act.thaw(b),
    ]),
  // A form that waits for its turn while the computer sleeps, with the other page busy or not.
  fc
    .tuple(
      pages,
      fc.constantFrom('login', 'accept', 'reset', 'invitation-password'),
      fc.boolean(),
      user,
      fc.integer({ min: 1, max: 4 }),
      fc.constantFrom(20_000, 70_000, 3_600_000),
      anything
    )
    .map(([[a, b], form, busy, u, n, ms, x]) => [
      act.rest(),
      ...(form === 'login' ? [act.check(b), act.logout(a), act.rest(), act.login(b, 'ana')] : []),
      ...(form === 'invitation-password' ? [act.accept(a)] : []),
      act.rest(),
      ...(busy ? [act.expire(), act.mutate(b), act.step(3)] : []),
      form === 'login'
        ? act.login(a, u)
        : form === 'accept'
          ? act.accept(a)
          : form === 'reset'
            ? act.reset(a, u)
            : act.invitationPassword(a),
      act.step(n),
      act.sleep(ms, false),
      x,
    ]),
  // The fence of a sign-out nobody confirmed, around a reset that fails.
  fc
    .tuple(
      pages,
      user,
      fc.constantFrom<Fault>('503', 'lost-before', '429', 'hang-after'),
      someSteps,
      anything
    )
    .map(([[a, b], u, f, st, x]) => [
      act.rest(),
      act.fault('/auth/logout', '503'),
      act.logout(a),
      act.step(6),
      act.fault('/invitations/password-reset', f),
      act.reset(a, u),
      st,
      act.mutate(b),
      x,
    ]),
  // The session ends elsewhere, and the first to notice may be a request nobody waits for.
  fc
    .tuple(slot, fc.constantFrom('ana', 'luis'), fc.integer({ min: 1, max: 6 }), anything)
    .map(([a, u, n, x]) => [
      act.rest(),
      act.revoke(u),
      act.get(a, 1, true),
      act.step(n),
      act.get(a, 1),
      x,
    ]),
  // The answer of a password change that lands when somebody else is already inside.
  fc
    .tuple(slot, fc.boolean(), fc.integer({ min: 2, max: 7 }), someSteps, user, someSteps)
    .map(([a, right, s1, s2, u, s3]) => [
      act.rest(),
      act.password(a, right),
      act.step(s1),
      act.logout(a),
      s2,
      act.login(a, u),
      s3,
    ]),
  // Several 401 of one page, others joining halfway.
  fc
    .tuple(slot, fc.integer({ min: 2, max: 4 }), someSteps, anything)
    .map(([s, n, st, a]) => [act.rest(), act.expire(), act.get(s, n), st, a]),
  // Two pages with the expired token.
  fc
    .tuple(anything, anything, someSteps, someSteps, anything)
    .map(([a, b, s1, s2, c]) => [act.rest(), act.expire(), a, s1, b, s2, c]),
  // One page signs out, and somebody signs in, while another renews.
  fc
    .tuple(pages, user, someSteps, someSteps, someSteps, fc.boolean())
    .map(([[a, b], u, s1, s2, s3, oidc]) => [
      act.rest(),
      act.expire(),
      act.mutate(a),
      s1,
      act.logout(b),
      s2,
      oidc ? act.oidc(b, u) : act.login(b, u),
      s3,
      act.mutate(a),
    ]),
  // Somebody else entered yesterday in another page, and the token expired since.
  fc
    .tuple(pages, anything)
    .map(([[a, b], x]) => [
      act.rest(),
      act.logout(a),
      act.rest(),
      act.login(a, 'luis'),
      act.rest(),
      act.expire(),
      act.mutate(b),
      x,
    ]),
  // The renew loses its answer, and somebody tries again at once or later.
  fc
    .tuple(
      slot,
      fc.constantFrom<Fault>(
        'lost-after',
        'hang-after',
        '503-applied',
        'hang-before',
        '429',
        'cut-body'
      ),
      fc.constantFrom(0, 4_000, 11_000),
      anything
    )
    .map(([s, f, ms, a]) => [
      act.rest(),
      act.expire(),
      act.fault('/auth/session/renew', f),
      act.get(s, 1),
      act.step(8),
      act.advance(ms),
      a,
    ]),
  // The owner of the lock stops: closed, reloaded, frozen or asleep.
  fc
    .tuple(
      pages,
      someSteps,
      fc.constantFrom('close', 'queue', 'reload', 'freeze', 'sleep'),
      fc.constantFrom(0, 6_000, 16_000),
      anything
    )
    .map(([[a, b], st, how, ms, x]) => [
      act.rest(),
      act.expire(),
      act.mutate(a),
      act.step(3),
      st,
      how === 'close'
        ? act.close(a, false)
        : how === 'queue'
          ? act.close(a, true)
          : how === 'reload'
            ? act.reloadByUser(a)
            : how === 'freeze'
              ? act.freeze(a)
              : act.sleep(3_600_000, false),
      act.mutate(b),
      act.step(4),
      act.advance(ms),
      x,
      act.step(12),
      act.thaw(a),
    ]),
  // Somebody signs in while the other page renews for the account that is leaving.
  fc
    .tuple(pages, fc.integer({ min: 2, max: 10 }), fc.boolean(), someSteps, anything)
    .map(([[a, b], s1, closed, s2, x]) => [
      act.rest(),
      act.logout(b),
      act.rest(),
      act.check(a),
      act.rest(),
      act.login(a, 'ana'),
      act.rest(),
      act.expire(),
      act.mutate(a),
      act.step(s1),
      // Its renew may still be on its way when the page that sent it is gone.
      ...(closed ? [act.close(a, false)] : []),
      act.login(b, 'luis'),
      s2,
      x,
    ]),
  // The owner of the lock freezes and the wait runs out.
  fc
    .tuple(pages, fc.integer({ min: 4, max: 12 }), fc.constantFrom(0, 11_000), anything)
    .map(([[a, b], st, ms, x]) => [
      act.rest(),
      act.expire(),
      act.mutate(a),
      act.step(st),
      act.freeze(a),
      x,
      act.mutate(b),
      act.step(5),
      act.advance(16_000),
      act.step(8),
      act.advance(ms),
      act.thaw(a),
    ]),
  // A sign-out that found the lock taken, and a sign-in right behind it in the other page.
  fc
    .tuple(pages, fc.integer({ min: 3, max: 9 }), someSteps, user, someSteps)
    .map(([[a, b], s1, s2, u, s3]) => [
      act.rest(),
      act.expire(),
      act.mutate(a),
      act.step(s1),
      act.logout(b),
      s2,
      act.login(a, u),
      s3,
      act.login(b, u),
    ]),
  // A click that gets its turn hours later.
  fc
    .tuple(slot, someSteps, fc.constantFrom(20_000, 3_600_000), anything)
    .map(([a, st, ms, x]) => [
      act.rest(),
      act.expire(),
      act.mutate(a),
      st,
      act.sleep(ms, false),
      x,
    ]),
  // The invitation: accept, come back an hour later, set the password.
  fc
    .tuple(pages, fc.boolean(), someSteps, anything)
    .map(([[a, b], dead, st, x]) => [
      act.rest(),
      act.accept(a),
      act.rest(),
      act.expire(),
      ...(dead ? [act.revoke('ines')] : []),
      act.invitationPassword(a),
      st,
      x,
      act.get(b, 1),
    ]),
  // The invitation opened with somebody else's session, alive or to be renewed, and the way out.
  fc
    .tuple(pages, fc.boolean(), fc.boolean(), someSteps, anything, someSteps, user)
    .map(([[a, b], expired, elsewhere, s1, x, s2, u]) => [
      act.rest(),
      ...(expired ? [act.expire()] : []),
      act.invitationPassword(a),
      s1,
      x,
      act.step(12),
      ...(elsewhere ? [act.get(b, 1)] : []),
      act.invitationLogout(a),
      s2,
      act.login(b, u),
    ]),
  // V2 switched off for a while, with somebody inside and somebody at the sign-in form.
  fc
    .tuple(pages, user, someSteps, anything, fc.boolean())
    .map(([[a, b], u, st, x, invited]) => [
      act.rest(),
      act.logout(a),
      act.rest(),
      act.v2Off(),
      act.login(a, u),
      st,
      x,
      act.rest(),
      act.v2On(),
      act.login(a, u),
      act.rest(),
      act.expire(),
      act.v2Off(),
      invited ? act.invitationPassword(b) : act.get(b, 1),
      act.get(a, 1),
      act.rest(),
      act.v2On(),
    ]),
  // The password, with the token about to expire or just expired.
  fc
    .tuple(slot, fc.boolean(), fc.boolean(), someSteps, anything)
    .map(([s, right, expired, st, x]) => [
      act.rest(),
      expired ? act.expire() : act.almostExpire(),
      act.password(s, right),
      st,
      x,
      act.advance(2_000),
    ])
)

/** `long`: more steps and fewer prepared blocks, for what only shows after a good while. */
export const session = (long: boolean) =>
  fc.array(
    fc.oneof(
      { weight: long ? 3 : 5, arbitrary: blocks },
      {
        weight: 5,
        arbitrary: fc
          .oneof(
            { weight: 6, arbitrary: anything },
            { weight: 6, arbitrary: someSteps },
            { weight: 2, arbitrary: fc.constant(act.expire()) },
            { weight: 1, arbitrary: fc.constant(act.almostExpire()) },
            { weight: 2, arbitrary: fault },
            {
              weight: 2,
              arbitrary: fc.constantFrom(1_000, 4_000, 6_000, 11_000, 16_000).map(act.advance),
            },
            { weight: 1, arbitrary: fc.tuple(slot, user).map(([s, u]) => act.oidc(s, u)) },
            { weight: 1, arbitrary: slot.map(act.accept) },
            { weight: 1, arbitrary: fc.tuple(slot, user).map(([s, u]) => act.reset(s, u)) },
            { weight: 1, arbitrary: fc.constantFrom('ana', 'luis', 'ines').map(act.revoke) },
            {
              weight: 1,
              arbitrary: fc
                .tuple(fc.constantFrom(20_000, 3_600_000), fc.boolean())
                .map(([ms, d]) => act.sleep(ms, d)),
            },
            { weight: 1, arbitrary: fc.constantFrom(1_000, 7_200_000).map(act.clockBack) },
            { weight: 1, arbitrary: slot.map(act.freeze) },
            { weight: 2, arbitrary: slot.map(act.thaw) },
            { weight: 1, arbitrary: fc.tuple(slot, fc.boolean()).map(([s, q]) => act.close(s, q)) },
            { weight: 2, arbitrary: slot.map(act.open) },
            { weight: 1, arbitrary: slot.map(act.reloadByUser) },
            { weight: 1, arbitrary: fc.boolean().map(act.offline) },
            { weight: 1, arbitrary: fc.constant(act.rest()) }
          )
          .map(c => [c]),
      }
    ),
    long ? { minLength: 4, maxLength: 16 } : { minLength: 1, maxLength: 7 }
  )
