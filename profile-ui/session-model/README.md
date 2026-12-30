# Session model

A fake browser and a fake server run the real session coordinator
(`lib/sessionCoordinator`) through random orders of clicks, answers and failures.

| File                                                                            | What it is                                                            |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `world.ts`, `fifo.ts`, `fakeServer.ts`                                          | Pages, cookie, lock, clocks and server                                |
| `commands.ts`, `bench.ts`                                                       | What a person or a failure does, and how a test drives it             |
| `oracle.ts`                                                                     | The rules every run must keep, checked when nothing is left to happen |
| `session.model.test.ts`                                                         | Random orders                                                         |
| `session.scenarios.test.ts`, `session.guards.test.ts`, `session.limits.test.ts` | One fixed order each                                                  |

`control-api/test/profileSessionFakeServer.realPostgres.integration.test.ts` checks the
fake server against the real services.

## What can go wrong, and is accepted

Some orders of events lose something, and avoiding them would cost more than they do.
The tests name each one `accepted <name>: <rule it breaks>, <detail>`. The headings
below are those names, so a name found in a test can be looked up here. An order that
breaks a rule for any other reason fails.

### `lost renewal`

- **What happens:** the session ends, and every page of the browser has to sign in again.
- **When:** the server renews the session but the browser never gets the answer, so it
  keeps the old token. Asking again within 10 seconds recovers it. After that, the next
  renewal looks like a stolen token, and the server ends the session. The answer is lost if:
  - the page that renews is closed, reloaded or left for another site. If other pages are
    open, the first one that does something later pays for it;
  - the network drops, also while the computer sleeps;
  - the server fails with a 503 right after renewing;
  - the server is only slow. If it takes more than 4 seconds to answer twice in a row, the
    page says that it couldn't confirm the session. By then about 8 seconds have gone, so
    trying again usually comes after the 10 seconds and ends the session.
- **Way out:** sign in again.

### `no exclusion (no Web Locks)`, `no exclusion (stopped owner)`, `no exclusion (queue of slow turns)`

- **What happens:** pages do not wait for each other. Any of these can follow: the session
  ends, the cookie of the previous account comes back, a click runs in the account that has
  just signed in, or the form of an invitation whose session is over closes a session that
  another page has just opened.
- **When:** the browser has no Web Locks or refuses them (an old browser, or plain HTTP). Or
  a page waited its 15 seconds, because the page with the lock is stopped or because several
  slow ones were ahead, and went on without it: not being able to work would be worse.
- **Way out:** sign in, or sign out and sign in with the right account.

### `sign-out without the lock`

- **What happens:** signing out in one page deletes the cookie of a sign-in, or of an
  invitation just accepted, in another page. That session stays open on the server, with no
  browser using it, for up to 14 days.
- **When:** both happen at once and the lock was taken, or the page that signed out was
  closed. A sign-out never waits, because waiting could lose it.
- **Way out:** the next click shows the sign-in form. An invitation is already used by then
  and has no password yet, so that person asks for a recovery link.

### `external sign-in`

- **What happens:** somebody signs in with an external provider, and the browser is left with
  the previous account, or with no session.
- **When:** at that moment another page renews the session of the other account, signs out,
  resets a password or saves the password of an invitation. A sign-in with a provider is a
  navigation, and a navigation cannot wait for the lock. If a page renews then, it may also
  say that its session is over while the new one is alive. The form of an invitation whose
  session is over may close the new session.
- **Way out:** sign in again. If the other account is showing, sign out first.

### `external sign-in before the replay`

- **What happens:** a click made as one person runs in the account of another, and nobody is
  told.
- **When:** two accounts share the browser, the click needed a renewal, and the other person
  came back from an external provider in the milliseconds between the last check and sending
  the click again.
- **Way out:** the change is visible in the other account and has to be undone by hand.

### `first send`

- **What happens:** the first click in a page runs in the account that signed in from another
  page. If the page reloads later, its notice does not mention that click.
- **When:** the page still shows the previous person and the server accepts the cookie, so
  nothing makes the page ask who it belongs to. The profile form is safe: it says whose it is.
- **Way out:** reload the page to see the current account, and undo the change there.

### `signed out elsewhere`

- **What happens:** a click made before signing out in another page still runs, up to a minute
  later, in the account of the person who made it.
- **When:** the click was waiting for a renewal, and the same person signed in again before its
  turn. Also where the browser blocks `localStorage`, because then a page cannot see that
  another one is signing out.
- **Way out:** it is the person's own action. Undo it if it is no longer wanted.

### `refused on the way`

- **What happens:** the page says that the current password is wrong, and it was right. The
  password is not changed.
- **When:** the session stops being accepted between the check and the change, because the
  token expires, the session is closed in another page or device, or the clock of the edge is
  fast. And in that instant another turn renews the session or the same person signs in
  again, so when the page asks, all looks well.
- **Way out:** send the form again.

### `dead-cookie`

- **What happens:** the session of an invited person is over, and its cookie is not deleted.
  Saving the password shows an error, and the form stays.
- **When:** the page could not find out that the session was over: a request failed, was
  refused for going too fast or took too long; the turn had no time left; or the session ended
  just before the password was sent for the second time.
- **Way out:** try again. The next attempt that can find out deletes the cookie and shows the
  last screen, with the sign-in and recovery links.

### `server setup`

- **What happens:** depends on what is wrong with the server.
  - Sessions that can renew are turned off: a page whose token expires shows the sign-in form
    although the session is alive, accepting an invitation says that it is not pending when it
    is, and the form of an invitation may close the expired session of another account.
  - The clock of the edge is more than 5 seconds slow: every action renews the session and ends
    in an error.
  - The clock of the edge is more than 5 seconds fast: tokens are renewed before they expire.
- **When:** only while the server is configured that way.
- **Way out:** operations corrects the setting or the clock. Then sign in again if needed.

### Accepted, and not named by the tests

- **A sign-out that the server did not confirm.** The session may stay open for up to 14 days.
  The page says so and offers to try again, but not after a reload. Changing the password
  closes every session.
- **A sign-in or an acceptance that worked, but was not answered within 10 seconds.** After a
  sign-in, a session that nobody uses is left on the server: sign in again. After an
  acceptance, trying again gives no session, so the password cannot be set there: ask for a
  recovery link.
- **A page closed before its click is sent again.** The change was not made and nobody is
  told, as with any request that is cut. Do it again.
- **A page loaded before a release that stops accepting its kind of sign-in.** Signing in shows
  the error as the server gives it, until the page is reloaded.
