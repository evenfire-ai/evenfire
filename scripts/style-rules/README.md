# style-rules

Lightweight, repo-local enforcement for `no-text-decision`, which covers every
service, and for the frontend style conventions documented in the
[shared](../../docs/agents/frontend-style-rules.md) and
[Desktop renderer](../../docs/agents/desktop-ui-rules.md) guidance plus
[`desktop-app/ui/docs/STYLE_STANDARDIZATION.md`](../../desktop-app/ui/docs/STYLE_STANDARDIZATION.md).

This is **not** Stylelint or ESLint. It is a small Node script — same shape
as `scripts/prettier/run-on-staged.mjs` — chosen because:

- The rules are narrow and project-specific (e.g. "block new component-level
  CSS files except this allowlist").
- Its only dependency is `typescript`, which `no-text-decision` uses to parse
  source files. The other rules match lines of text.
- The rule set is plain, readable JS, so any agent or human can audit and
  extend it without learning a plugin ecosystem.

## What's enforced today

Scope: `desktop-app/ui/**`, the shared table-system boundary for production
source under `control-ui/**` and `profile-ui/**`, and `no-text-decision` for
production source in every service.

| Rule ID                           | Severity  | What it catches                                                                                     |
| --------------------------------- | --------- | --------------------------------------------------------------------------------------------------- |
| `da-no-hex-in-css`                | error     | `color: #abc` / `border: 1px solid #fff` outside `tokens.css` and the 3 legacy files.               |
| `da-no-raw-font-size`             | error\*   | `font-size: 14px` / `font-size: 1rem` outside `tokens.css`. Use `var(--font-size-*)`.               |
| `da-no-new-component-css`         | error     | New `.css` files under `desktop-app/ui/src/` other than the 5 allowlisted ones.                     |
| `da-no-hover-motion`              | error     | Hover states that move, scale, or filter controls. Use background/border/text/shadow token changes. |
| `da-no-hex-in-tsx`                | warn      | Hex literals in TS/TSX strings. Reviewer judgment for genuinely dynamic cases.                      |
| `da-no-static-inline-style`       | warn      | JSX `style={{...}}` not containing `--da-grid-cols` or whitelisted runtime values.                  |
| `web-no-app-local-table`          | error     | Raw production `<table>` shells in Control UI or Profile UI instead of the shared table system.     |
| `web-no-app-local-table-viewport` | error     | Direct application authorship of `eft-table-viewport` instead of shared `TableViewport`.            |
| `web-no-retired-table-pattern`    | error     | Production references to retired app-local table, row-action, tab, or expansion families.           |
| `no-text-decision`                | error\*\* | Code that decides by the wording of an error. See below.                                            |

\*`da-no-raw-font-size` is downgraded to `warn` for the 3 legacy CSS files
to allow boy-scout migration without forcing one big-bang cleanup.

The allowed-CSS allowlist (`ALLOWED_DESKTOP_CSS` in `rules.mjs`):

- `desktop-app/ui/src/styles.css`
- `desktop-app/ui/src/styles/tokens.css`
- `desktop-app/ui/src/components/ChatListPanel.css` (legacy)
- `desktop-app/ui/src/components/ProgressStepper.css` (legacy)
- `desktop-app/ui/src/components/ArtifactsBadge.css` (legacy)

\*\*`no-text-decision` depends on the service. The modes are declared in
`SERVICE_MODES`, in `no-text-decision.mjs`:

| Services                                                                 | What is reported                            | Severity                                                |
| ------------------------------------------------------------------------ | ------------------------------------------- | ------------------------------------------------------- |
| `control-ui`                                                             | Every case, also one that was already there | error                                                   |
| `channel-reader`, `workflow-recipes`, `workflow-approval-request-reader` | Only the cases that a change adds           | error                                                   |
| Every other service                                                      | Only the cases that a change adds           | note, which never fails a run, not even with `--strict` |

### `no-text-decision`

Code that reads the wording of an error to decide what to do breaks, with no
failing test, when that wording is corrected or translated.

| Flagged                                                      | Not flagged                                      |
| ------------------------------------------------------------ | ------------------------------------------------ |
| `err.message.includes('404')`, `startsWith`, `match`...      | `err.status === 404`                             |
| `/already exists/i.test(message)`                            | `err.code === 'already_exists'`                  |
| `message === 'expired'`, `message === RETRY_MESSAGE`         | `error === 'not_found'` (a code sent in `error`) |
| `switch (err.message)`                                       | `message === ''`                                 |
| `error.includes('expired')`, `error === 'Too Many Requests'` |                                                  |

It goes by names (`message`, `msg`, `errorText`, `statusText`, names ending in
`Message`, `ErrorText` or `StatusText`, and `String(err)`) and follows one local
variable. Tests, e2e, fixtures, scripts and docs are out of scope.

It does not see:

- text that arrives through a parameter with another name, through several
  variables, or through a variable assigned after its declaration;
- a renamed destructuring, such as `const { message: text } = err`;
- a lookup of the text in a list, set or map, such as
  `['expired', 'gone'].includes(err.message)`;
- `err['message']`, `err.toString()` or `` `${err}` ``;
- text passed through a method other than `toLowerCase`, `toUpperCase`, `trim`,
  `toString`, `slice` or `replace`, such as `split` or `substring`;
- a comparison with anything but a literal or an identifier in capitals, such as
  `err.message === ERRORS.notFound`.

It can also flag code that does not decide by the wording of an error. These
cases take an [exception](#exceptions):

- a search for something else in the text, such as `message.includes('\n')`;
- a name the rule goes by, such as `message`, that holds no error text, even if
  it is a parameter or a local variable;
- any other name that hides an outer variable with error text, unless it is a
  simple parameter or a variable declared directly in a `{ }` block.

To fix it, decide by `status` or `code`. If the error comes from a third party
that returns no code, add an [exception](#exceptions).

**Except in `control-ui`, only what a change adds is reported.** Each case is
identified by its expression, regardless of layout. The cases in the changed
files are counted before and after, summed over the whole change, and a case is
new when it appears more times after than before. Moving, renaming or splitting a
file adds nothing; editing the expression of an existing case makes it new. In a
`switch`, each `case` counts on its own. There is no baseline file:

- CI compares with the first parent of the commit under test. Without that
  commit or without `typescript`, the step fails. It runs on every pull request
  except those into `main`, where everything `dev` has accumulated would count
  as new, and in the merge queue.
- The pre-commit hook compares with `HEAD`. During a merge it does not look for
  new cases, because what the incoming branch brings would look new, and leaves
  them to CI. `control-ui` is still checked, because it needs no comparison.
  Without `typescript` it skips the whole rule; run `npm ci` in the repository
  root to install it. In both cases it says so and runs the other rules.
  `git merge --squash` and a cherry-pick with conflicts do not count as a merge:
  there the hook can report cases that come from the other branch.
- A `git revert` that brings a case back counts as adding it, and CI reports it.

## Exceptions

```ts
// style-rules-ignore-next-line no-text-decision -- Telegram returns no error code for oversized files
if (/too big/i.test(msg)) {
```

An exception covers one rule on the next line. It can be a `//`, `/* */` or
`{/* */}` comment, and in CSS only `/* */`. Exceptions for several rules can be
stacked. There are no per-file exceptions, so `da-no-new-component-css`, which
rejects the whole file, does not accept one: add the file to
`ALLOWED_DESKTOP_CSS` in `rules.mjs` instead.

- The comment starts its line. Only the `?`, `:` or `) :` of a ternary may come
  before it, because Prettier puts them there. After anything else it is taken as
  a mention and covers nothing.
- The comment ends on that same line. With code after it, it is an error and
  covers nothing.
- The reason is required, with at least 10 characters. An exception without one,
  or for a rule that does not exist, is an error.
- In a `switch`, the exception goes above each `case`, not above the `switch`.
- An exception that prevents nothing is a warning.
- Where only new cases are reported, an exception on a case that already existed
  leaves room for one identical copy in the same change, which is not reported.

## Commands

```sh
# Pre-commit (called from .githooks/pre-commit)
npm run style-rules:staged

# Full repo. Outside control-ui, no-text-decision only looks at uncommitted changes
npm run style-rules

# Full repo, with everything the branch adds
npm run style-rules -- --base "$(git merge-base origin/dev HEAD)"

# Full repo, treat warnings as errors
npm run style-rules -- --strict

# What CI runs, in the required "Repo hygiene" job
node scripts/tests/run-node-test-files.mjs scripts/style-rules/*.test.mjs
node scripts/style-rules/run-all.mjs --base HEAD^1 --format github
```

## Extending

To add a rule, edit `rules.mjs` and append to the `rules` array. Each rule
has the shape:

```js
{
  id: 'unique-id',
  severity: 'error' | 'warn' | 'note',
  description: 'one-line summary',
  applies(file) { /* return true if the rule applies to this path */ },
  check({ file, content, lines }) {
    return [{ line, message, severityOverride? }]
  },
}
```

A rule can define `onlyNew(file)`. Where it returns true, the rule reports only
what a change adds. Its `check` also returns a `key` that identifies each problem
wherever it moves.

Control/Profile checks deliberately exclude tests, E2E fixtures, mocks, and
the shared package implementation itself. They enforce the documented
application boundary without banning semantic table markup inside the shared
system or legitimate non-table disclosure controls.

Rule-unit tests use synthetic source fixtures. Repository-wide conformance is
covered separately by `npm run style-rules` and its strict variant, so deleting
or renaming valid production screens cannot stale a manually maintained test
manifest.

## Why not Stylelint?

Considered and skipped intentionally. Notes:

- Stylelint covers CSS rules but not the TSX-side checks (inline styles,
  hex literals in strings, blocking new sibling `.css` files). We'd still
  need a second tool — easier to keep it in one place.
- The repo's existing convention is custom Node scripts in `scripts/`.
  Adding a Stylelint dependency + plugin config + ignore file would diverge
  from that convention without enough payoff for a handful of rules.
- If the rule count grows past ~15 or auto-fix becomes a hard requirement,
  reconsider.
