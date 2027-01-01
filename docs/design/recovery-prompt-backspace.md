# Recovery password prompt erase — Mini-spec

> **Status:** Pre-implementation design record for the administrator recovery
> password prompt on `feat/unified-accounts` at `7ba10091f`.
>
> **Scope:** `readTypedLine` in `control-api/src/recoverAdministratorInput.ts`
> and `control-api/test/recoverAdministratorInput.test.ts`. The piped
> (non-TTY) password path, recovery command arguments, hashing, and database
> writes stay as they are.

## Problem

When no administrator can sign in, whoever runs the installation can make a
member an administrator again and, with `--reset-password`, set a new
password. If that command's standard input is a terminal, `readNewPassword`
asks for the password through `readTypedLine`. The prompt must accept real
terminal keys, keep the password hidden, and never write it to a log.

On `7ba10091f`, this test fails:

```bash
cd control-api
npx vitest run --no-file-parallelism test/recoverAdministratorInput.test.ts
```

The case `is asked for at a terminal, which does not show it` types
`fixture-placeholder`, then `x`, then DEL (`U+007F`), then Enter. The
expected password is `fixture-placeholder`. The received value is
`fixture-placeholderx` followed by DEL.

## Root cause

`readTypedLine` hands the terminal to Node `readline`:

```ts
const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() })
const lines = createInterface({ input, output: nowhere, terminal: true })
```

Readline edits a line only when it treats the session as a capable terminal.
In Node 24 that editor is skipped when `process.env.TERM === 'dumb'`. In that
mode readline still turns raw mode on, still emits a `line` on Enter, and
still hides output by writing to the dummy stream, but it inserts every other
byte into the line. DEL (`0x7f`) and Backspace (`0x08`) therefore become
password characters instead of erase.

That is the failing test: this environment sets `TERM=dumb`, the mock TTY is
a `PassThrough` with `isTTY: true`, and the typed DEL stays in the result.
The same insertion happens on a real PTY while `TERM=dumb`. With
`TERM=xterm-256color`, readline does erase DEL on both the mock and a PTY,
so the prompt's erase behaviour currently depends on `TERM`. An operator
fallback must not depend on that.

Readline is also a poor fit for a hidden password: its editor refreshes the
line on the output stream, and this prompt must never echo the password.

## Expected behaviour

### Masking

At a terminal the prompt stays:

`New password (8 to 256 characters, not shown while you type): `

Keys are not written back. The only extra output is the newline after the
line ends or the read is aborted. The password is not logged. Raw mode is
turned on before keys are read and restored afterwards, including abort, so
the terminal itself does not echo.

### Real TTY erase and editing

While standard input is a TTY, `readTypedLine` reads keys itself. It does
not use readline, and it does not consult `TERM`.

| Input | Behaviour |
| --- | --- |
| DEL (`0x7f`) | Erase the last Unicode code point of the buffer. On an empty buffer, ignore. |
| Backspace (`0x08`) | Same erase as DEL. On an empty buffer, ignore. |
| Ctrl+U (`0x15`) | Clear the whole buffer. The prompt stays. |
| Ctrl+C (`0x03`) | Abort with `no password was given`. |
| Ctrl+D (`0x04`) | Abort with `no password was given`, matching the current close path. |
| Enter: CR (`0x0d`), LF (`0x0a`), or CR LF | Finish the line. CR LF counts as one ending. |
| Printable text, including pasted text in one chunk | Append in order. |
| UTF-8 multibyte characters, including a character split across chunks | Decode as UTF-8. Erase removes one code point, not one byte. Invalid UTF-8 is refused as `the password must be UTF-8 text`. |
| Other C0 controls and DEL-like unused controls | Ignore. They are not password characters. |
| CSI / SS3 escape sequences (arrows, Home, Delete) | Ignore the whole sequence. They do not move a cursor and do not enter the password. |

The cursor stays at the end of the buffer. There is no visible line to edit.

After Enter, the same length limits apply as today: 8 to 256 characters.
Leading and trailing spaces stay. A line longer than the existing
`MAX_INPUT_BYTES` cap is refused as too long.

### Non-TTY and piped input

If `input.isTTY` is not true, the existing `readOneLine` path stays in
charge. It reads one UTF-8 line from the pipe, does not treat DEL or
Backspace as erase, and still refuses a second line, invalid UTF-8, and
input that is too long. Scripts and
`deploy/scripts/run-control-api-owner-command.sh` keep sending the password
on standard input that way. The owner-command wrapper already asks for the
password with `read -rs` when its own terminal is present, then pipes that
line to `recoverAdministrator.js`.

### Direct TTY use of `recoverAdministrator.js`

If an operator runs `node dist/recoverAdministrator.js --reset-password`
with a terminal on standard input, the control-api prompt is the one that
must handle Backspace, including when `TERM=dumb`.

## Test plan

Keep the existing `recoverAdministratorInput.test.ts` cases. The terminal
case that types DEL must pass with `TERM=dumb` and with a normal `TERM`.

Add terminal cases for:

- Backspace (`0x08`) erase
- DEL and Backspace on an empty buffer
- Ctrl+U clears, then a new password can be typed
- Ctrl+C and Ctrl+D still abort (already covered; keep)
- CR, LF, and CR LF finish the line
- paste of the whole password in one write
- UTF-8 password, including a split multibyte character, then erase of one
  code point
- messages still contain only the prompt and a trailing newline
- raw mode still goes on, then off
- the password does not appear in the refusal text

Add a non-TTY case that a piped line is unchanged when it is a normal
password, so the pipe path is not given terminal erase.

Run:

```bash
cd control-api
npx vitest run --no-file-parallelism test/recoverAdministratorInput.test.ts
npx vitest run --no-file-parallelism test/identity.recovery.realPostgres.integration.test.ts test/identity.passwordReset.realPostgres.integration.test.ts
npx tsc --noEmit
```

Real PostgreSQL suites run only when their DSN is present; they must not be
reported green by skipping. Related identity unit tests that do not need
PostgreSQL run with the recovery input file.

## Non-goals

- Changing the owner-command wrapper, `read -rs`, or how the password is
  piped into the pod.
- Showing `*` or any other echo of the password.
- Implementing a full readline, history, or visible cursor.
- Changing password length, hashing, or recovery database rules.
- Bumping the control-api package version.
