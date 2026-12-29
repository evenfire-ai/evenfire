# Shared frontend rules

These provider-neutral rules apply only to:

- `control-ui/**`
- `profile-ui/**`
- `desktop-app/ui/**`

They do not apply to `desktop-app/**` outside `ui/**` or to other repository
services. The applicable provider adapter also selects the provider-neutral
application guidance that must be combined with this shared document.

## Preserve behavior

- Preserve established interaction behavior before simplifying structure or
  styling.
- Keep disabled, loading, hover, focus, validation, error, and empty states
  working.
- Consolidate variants that are semantically equivalent, but do not flatten
  intentional application differences.

## Markdown rendering and editing

- For Markdown surfaces in Control UI, Profile UI, and the Desktop renderer,
  use `@uiw/react-md-editor` as the standard rendering and editing library.
  Reuse an existing application adapter where one exists; otherwise add a
  small app-local adapter around the library rather than duplicating a parser,
  renderer, or editor integration. Keep the library as a direct dependency of
  each application that imports it.
- Choose the library API by intent. For display-only content, render with
  `MDEditor.Markdown`; do not mount the editor in a disabled, read-only, or
  `preview="preview"` state just to display a document. For editing, use
  `MDEditor` through the app's editor adapter and select the intended editing
  experience (`preview="edit"` for source-only editing or `preview="live"`
  when an editable live preview is part of the design). A rendered document
  must not become editable merely because it is focused or clicked.
- Load the library in the way supported by the target runtime. For example,
  Next.js surfaces that cannot server-render the editor/renderer must use the
  established client-only dynamic import pattern. Do not copy framework
  loading behavior into another application without checking its runtime.
- Preserve Markdown semantics and the content's security boundary. Treat
  Markdown as untrusted input: if the selected library pipeline parses raw HTML,
  sanitize the resulting syntax tree after raw-HTML parsing and before rendering.
  A `skipHtml` prop is not sufficient unless the exact selected renderer is
  verified to honor it. Apply the owning app's safe URL policy to links and
  other URL-bearing nodes, and do not cause untrusted Markdown to fetch remote
  images or embed active content by default. Do not bypass these protections
  through custom renderers or URL transforms.
- Display-only output must retain semantic headings, lists, links, and other
  supported document structure. Links and controls inside Markdown remain
  independently operable; they must not be swallowed by a clickable/fake
  button wrapper. If blank preview space also opens an editor, ignore
  interactive descendants and provide a separately named, keyboard-operable
  Edit button.
- Test both the chosen mode and its observable contract: semantic output and
  link behavior for rendering; value changes, keyboard operation, focus,
  cancel/save, and validation for editing; plus unsafe HTML/URL/image behavior
  where content can be untrusted.
- A different renderer/parser is an exception, not a parallel default. Keep an
  existing specialized pipeline only for a documented application reason, such
  as required streaming semantics or a stable preview integration whose
  replacement needs a separate migration. Record the reason and the
  security/accessibility guarantees in the relevant app guidance or design
  context, and cover that behavior with tests. Do not extend an exception to
  other preview or editing surfaces without a separate documented reason.

Recorded exception — GFS file previews. `GfsMarkdownPreview` in Control UI
(`control-ui/components/GfsMarkdownPreview`) and the Desktop renderer
(`desktop-app/ui/src/components/GfsMarkdownPreview/Body.tsx`) renders read-only
GFS Markdown/text file previews with ReactMarkdown + remark-gfm instead of
`@uiw/react-md-editor`. This retains the established, tested read-only preview
pipeline in both applications, including GFM tables inside a labelled,
keyboard-focusable scrollable region. `MDEditor.Markdown` supports custom table
components; replacing this pipeline would require a separate migration that
revalidates rendering, keyboard operation, and untrusted-content handling.
Guarantees: no rehype-raw, so raw HTML stays inert; `urlTransform` restricts
image `src` to inline `data:image` URIs and link hrefs to
`http(s):`/`mailto:`/`#` fragments; code blocks render as plain `pre` > `code`,
except that the Desktop preview shows a `mermaid` fence as an inert
`<img src="data:image/svg+xml;charset=utf-8,…">` diagram. Mermaid is loaded
lazily, only for documents that contain such a fence, and draws each diagram in
a temporary `document.body` node that it removes afterwards. Requests made
during that live render are bounded by the renderer CSP and, for `file:` URLs
that name a host (UNC/SMB on Windows), by the Desktop main-process file-host
request guard, which is the control. A locked Mermaid configuration
(`securityLevel: 'strict'`, `htmlLabels: false`, theme/CSS/font keys in
`secure`) and a conservative gate for `%%{`, `}%%`, or front matter are defence
in depth; marker text in a label can also be refused. A gated fence, or one
that cannot render, stays the `pre` > `code` source with a note. The Desktop
preview has one viewer per accepted Markdown document: a named, programmatically
focusable nonmodal region portaled inside its preview pane. While open, only the
covered `.da-gfs-preview-content` subtree is inert; normal Tab order continues
across the application, viewer keys are handled only inside the region, and
explicit close restores focus to its opener when it remains usable and focus
stayed with the viewer. Other application controls and dialog semantics are
unchanged. The Control UI preview is unchanged. The behavior is covered by the
GfsMarkdownPreview test suites in both applications. This exception is scoped
to these preview components only.

Recorded exception — Desktop chat diagrams. The Desktop chat renders agent
replies through its own semantic Markdown pipeline (`chatMessageSemantics`,
which also feeds the in-chat search), and `ChatMarkdownContent` shows a fenced
`mermaid` block of an agent reply as a diagram instead of as code. Mermaid
never runs in the app's renderer: the main process draws each diagram in a
hidden, sandboxed window with no preload, its own in-memory session that
refuses every request outside the app's files, and a page policy that allows
only the app's scripts, inline styles and inline images (`diagram.html`). It
sends one
diagram at a time and ends that window's process when a drawing takes more
than 10 seconds, so code that keeps Mermaid busy cannot freeze the app.
Mermaid runs at its `strict` security level; the diagram's own `%%{init}%%`
or front matter cannot set the security, stylesheet, base font, theme or
sanitizer keys; labels lose images, embeds, form controls and SVG filters; code over
20,000 characters, a flowchart over 500 connections, or a drawing over 4 MB
or 100,000 pixels on a side is not shown. The
result is shown as an `<img>` of its SVG, so it runs no script, loads nothing
and its stylesheet cannot reach the app; its links and `url()` references are
also dropped, as a second guard. The app's CSP is unchanged. Accessibility:
the image's text alternative is the diagram's own accessible title and
description, or else its kind and the words in it; a diagram still drawing is
marked busy; code Mermaid cannot draw stays a readable code block with
the reason, and while the chat search matches text inside the code, the code
shows with the match. This exception is scoped to agent replies in the
Desktop chat.

Recorded exception — Desktop chat formats. The same pipeline renders the other
formats agents write, since it feeds the in-chat search and already draws
diagrams. Replies keep single line breaks; Markdown files follow CommonMark.
Math uses `$$…$$`, `\(…\)` and `\[…\]`, never a single `$`, and only where the
content reads as a formula: price ranges, shell variables and escaped brackets
stay text, and anything in doubt stays as written. KaTeX runs with `trust` off,
without macro definitions, and with limits on source, expansion, size, nesting
and output per formula and per reply; what it cannot draw stays code with the
reason, and each formula is clipped to its own box. Code is highlighted by its
fence label only, for a fixed list of languages and within size limits. Raw HTML
stays text except a bare `<br>` and bare pairs of `sub`, `sup`, `u`, `ins`,
`del`, `s`, `mark` and `kbd`. Images are PNG, JPEG, GIF or WebP, from inline
`data:` URLs or from EvenDrive with the user's access, and their pixel size is
checked before decoding; web images are never fetched and become links. File
previews (the first three PNG or Markdown files a reply generates and the first
three EvenDrive files it links to) use the bytes of the message or the Files
preview download, within size limits checked before decoding. Markdown and JSON
are parsed in a worker and fall back to plain text when they are too long or too
costly to lay out; tables are cut at fixed limits. HTML shows only on request,
in the HTML preview's empty sandbox. The app's CSP is unchanged, and fonts are
never inlined as `data:` URLs. Accessibility: formulas carry MathML; scrolling
previews are labelled, focusable regions; each preview names its file; loading
content is marked busy; and while the chat search matches text inside a formula,
its source shows with the match. This exception is scoped to agent replies in
the Desktop chat and the files shown with them.

## Types, constants, and imports

- Do not declare exported or reusable `type` or `interface` definitions inside
  component implementation files. Put them in a sibling `types.ts` or
  `*.types.ts` file and import them.
- Keep reusable configuration constants in the application's constants area.
  Local rendered copy used by only one component may remain in that component.
- Keep each constants file scoped to one module, page, or domain.
- Prefer project aliases over deep relative imports when an alias exists. The
  shared examples configured across all three targets are `@/*`,
  `@components/*`, `@constants/*`, and `@lib/*`; use narrower app-defined
  aliases only where that application's TypeScript and bundler/test config
  define them.

## Tokens and shared CSS ownership

- Do not hardcode colors in component styles. Consume project tokens through
  `var(--token-name)`.
- Prefer existing tokens for spacing, radii, font sizes, shadows, and motion.
  Add a scoped token only when no existing token fits; promote it to the
  application's token file only when it is shared.
- Use the target application's established typography and font-size scale
  before adding a new value. Do not introduce a new font-size token outside the
  application's scale without an explicit design decision. Desktop's exact
  scale is owned by its renderer standard; Control UI and Profile UI continue
  to follow the values established in their own global stylesheets until their
  typography is consolidated.
- Use the application's spacing scale instead of introducing raw `rem` values.
- Put token declarations and shared CSS classes/layout in the files below.
  Token files declare values; shared-style files own reusable selectors.

| Application      | Token declarations      | Shared CSS classes and layout |
| ---------------- | ----------------------- | ----------------------------- |
| `control-ui`     | `app/globals.css`       | `app/globals.css`             |
| `profile-ui`     | `app/globals.css`       | `app/globals.css`             |
| `desktop-app/ui` | `src/styles/tokens.css` | `src/styles.css`              |

- Do not create a CSS module or component-level stylesheet for shared styles.
- Prefer a named CSS class over inline style. Inline style is reserved for
  values that are genuinely computed at runtime; an application's narrower
  guidance may restrict this further.
- Use CSS classes for table and column width or alignment when responsive
  styles need to override those values.

## Components and controls

- Prefer small, single-purpose primitives over repeated native form controls.
  Compose field wrappers, text inputs, textareas, selects, checkboxes, and
  variant-driven buttons from the target application's established primitives.
- Keep primitive APIs narrow and behavior-oriented. Consolidate cosmetic-only
  variants rather than building an oversized component.
- Express behaviorally distinct button styles through the application's
  established variants, such as `primary`, `secondary`, `ghost`, or `danger`,
  rather than duplicating button markup.
- Reusable components and route-section components should use the target
  application's established folder convention. Keep related `types.ts`,
  `constants.ts`, and other support files beside the component.
- Interactive hover states must not move, scale, translate, reposition, or
  brightness-filter controls. Use background, border, text color, and shadow
  tokens instead of `transform`, `translate`, `top`, `margin`, or `filter`.

## Edit dialogs and modal workflows

- From a read surface, edit one scalar value with `SingleValueEditDialog`;
  do not transform the displayed value inline into an editor. For an existing
  record with at most four simple controls, use `SimpleEditDialog`. The limit
  does not apply to tabs, tables, rich text, repeatable collections,
  verification, ordered policies, or long explanatory/review content.
- Edit a child scalar or write-only value directly inside an already-active
  parent editor. Its value participates in the parent's final Save; do not
  open a nested dialog just to edit that child value.
- Keep creation steppers only for actual sequence or dependency. Edit an
  existing long-form record on a full page, choosing long-form or tabs to fit
  the domain structure rather than reusing a creation stepper for grouping.
- Model relationships with structural selection/action patterns, not scalar
  form edits. Immediate toggles/actions and collection selection/actions are
  distinct workflows, not ordinary edit dialogs.
- Use the shared `@clerum/frontend-components` `DialogShell` as the modal
  boundary. Compose it with `ConfirmationDialog`, `SingleValueEditDialog`,
  `SimpleEditDialog`, `SecretEditField`, or `MultiSelectActionDialog` when that
  primitive matches the interaction; keep routes, permissions, API calls, and
  domain-specific validation in the owning application.
- Keep dialog titles at the established modal heading level (`h3`). Provide a
  useful accessible name and connect any explanatory copy and live feedback to
  the dialog. Use alert-dialog semantics for consequential confirmations only.
- A dialog opened from a keyboard-operable control must focus into the dialog,
  contain Tab and Shift+Tab navigation, support Escape and explicit close or
  cancel paths when safe, and return focus to its opener when dismissed. A
  backdrop click may dismiss only when that matches the workflow.
- Pending mutations must disable duplicate actions and prevent accidental
  dismissal when the operation cannot safely be interrupted. Show progress and
  actionable errors in the dialog; do not report success until the owning
  mutation has completed.
- Single-value editing must keep its draft atomic, distinguish unchanged,
  invalid, and pending states, and avoid enabling Save when no change is made.
  Multi-field dialogs must keep field ownership and validation in the app and
  enable Save only when the form is valid, changed, and not pending.
- Secret editing is write-only: never fetch or render an existing secret as an
  input value. Represent keep, replace, clear, and restore as explicit states;
  a blank untouched or restored input means preserve the existing value, not
  clear it. Save interprets replaced as write and cleared as remove.
- Multi-select action dialogs must expose labeled choices, preserve disabled
  item constraints, filter by explicit searchable text, and enable the action
  only when the selection is actionable and no load or mutation is pending.
- Keep dialogs centered at narrow and regular viewports, using the shared
  bounded width, viewport height, and padding conventions. Keep content
  scrollable within the viewport and action controls reachable without
  horizontal overflow; do not introduce an unapproved mobile sheet pattern.
- Staged editors preserve drafts after failure, expose explicit completion,
  and preserve the owning app's existing `resourceVersion`/CAS behavior.
- Keep these primitives composable and semantic; do not encode API requests,
  resource identities, access policy, or product-specific copy in the shared
  package. Add a specialized primitive only after the same bounded behavior is
  needed across applications. Shared presentation mechanics may live here;
  routes, APIs, auth, permissions, CAS, and domain logic remain app-owned.

## Tables and record lists

- `packages/frontend-components` is the shared semantic and visual boundary
  for Control UI and Profile UI tables and table-like record lists. Import its
  `DataViewHeader`, `TableSearch`, `TableViewport`, `DataTable`, `TableRow`,
  table cells/state rows, `RecordList`, `RecordListRow`, `RowActionMenu`, and
  sorting helpers instead of creating an application-local table system.
- Render standardized Control UI and Profile UI table viewports through the
  shared `TableViewport` component. Application production code must not
  author `eft-table-viewport` or its modifier classes directly; pass supported
  modifiers and domain layout hooks through the component instead.
- Use a semantic `DataTable` for comparable columns and `RecordList` for a
  repeated record layout that does not need column headers. Do not write raw
  production `<table>` markup in either web application. Choose the standard,
  navigable, selection/permission, hierarchy/file, or embedded/diagnostic
  behavior deliberately; do not encode variants as a growing set of unrelated
  boolean props.
- Keep the title, description, search, refresh, and primary CTA in one
  `DataViewHeader`-based toolbar. Loading, empty, and error states belong in the
  table/list content area and must not remove the toolbar. Use the established
  search input and at most the application's primary, secondary, and
  tertiary/ghost page-action variants. Place route-backed tabs below the page
  identity and toolbar, and flatten category-wrapper plus child-list double
  tabs into sibling destinations when no information-architecture decision is
  required. Do not keep an org, deploy, or category wrapper tab solely to hold
  another row of list tabs; put that scope in the active tab description
  instead.
- Fill the available content width. Keep fixed widths for genuinely compact
  numeric, status, selection, icon, and action cells; allow ordinary text
  columns to size flexibly. Put secondary metadata such as descriptions,
  emails, providers, aliases, or namespaces in accurately named columns rather
  than stacking it under a primary label. Truncate bounded, non-critical text
  only when its complete value remains accessibly available; use the shared
  bounded-text primitive for table descriptions unless a domain-specific
  control owns the full-value affordance.
- Let shared table empty states default to `No data`. Override that copy only
  when a search/filter, loading/error state, or domain-specific next action
  changes what the user needs to know.
- Make ordinary record rows navigate to their dedicated detail route. Do not
  use inline master/detail expansion for normal record tables; reserve
  expansion or hierarchy for a genuinely specialized tree, file, permission,
  or selection workflow. Child links, buttons, checkboxes, and menus keep their
  own destinations/actions and must not activate the row. Remove redundant
  same-destination inspect links and chevrons.
- Put every record-specific operation in the shared, accessible three-dot
  `RowActionMenu` at the far right. The menu includes the detail action when the
  row itself navigates and has other actions; put that detail action first and
  keep destructive actions clearly labelled.
- Use stable sorting with a deterministic default and `aria-sort` for every
  meaningful data column. Fully loaded collections sort locally without a
  refetch. Producer-backed paginated data must sort at the producer/API
  boundary before cursor slicing, bind cursor continuation to the selected
  order, and reset pagination when ordering changes; sorting only the loaded
  page is not authoritative.
- Require an explicit owner/product presentation decision when either the
  dataset is known or identified to be unusually long, including when the
  owner says its presentation needs reconsideration, or a meaningful candidate
  grouping column has at least three distinct values and every one of those
  values occurs at least four times. Formally, the repetition gate is met when
  at least three distinct values `v` satisfy `count(C = v) >= 4` for candidate
  column `C`; three repeated rows or one value occurring four times is not
  sufficient. The gate does not choose the presentation. The recorded decision
  may retain a flat sortable/filterable table, or choose grouped expansion,
  segmentation, pagination, virtualization, or another domain-appropriate
  presentation. Record the choice in the active specification or decision
  context when one exists. Expandable rows remain exceptional and must use an
  explicit shared primitive rather than changing ordinary `DataTable` rows.
  When a grouped summary exposes column-shaped values, use
  `GroupedTableBody.summaryCells` and mirror the visible header `colSpan`
  values. Native table cells own alignment for every valid column count; do
  not reproduce header lanes with app-specific flex/grid widths or positional
  selectors. When expanded rows expose a different column schema, use the
  grouped `DataTable` variant and `GroupedTableBody.nestedChildTable`; do not
  force summary and child schemas into one physical column grid. The grouped
  parent shares available width across its non-action columns and reserves a
  fixed, right-aligned final Actions lane. Domain-specific child widths belong
  to the nested table through `childTableClassName`.
- Keep standard rows compact and consistent. Use `TableViewport` for horizontal
  overflow and for long-list body scrolling so the page title, toolbar, tabs,
  and semantic sticky table header remain visible. Embedded/diagnostic views
  may use the less restrictive viewport mode when page-level scrolling is the
  appropriate contract.
- Inline record expansion is not a storage location for data. Promote small
  facts to columns, expose bounded text with an accessible full-value
  affordance, and move large structured content to the canonical detail route.
- Preserve specialized selection, permission, file, and tree semantics as
  explicit variants. Sharing the foundation does not make those workflows
  ordinary navigable record tables. Embedded diagnostic tables share the
  structure and typography but may retain product-defined chronological order
  or local toolbar placement.
- After migrating a family, prove the superseded component, selector, helper,
  expansion state, and tests have zero production consumers before deleting
  them. Do not create a parallel app-local table shell for convenience.

## Utilities

- Search the target application's `lib/` before adding string helpers such as
  `toKebabCase`, `joinClasses`, or `cn`.
- Create a missing reusable helper once in the appropriate library file. Do not
  define reusable utilities inline in a component.

## Feedback and accessibility

- Use the application's toast/notification stack for transient success after a
  completed action. Inline status banners are for persistent page state,
  warnings, errors, or information that must remain visible while the user
  acts.
- Use stable React keys for lists that can reorder or remove items. Never use
  an array index for those lists; use a UUID assigned at creation or a natural
  unique identifier from the data.
- Give every non-input interactive element a token-based `:focus-visible`
  treatment with an appropriate offset. Use `:focus-visible`, not `:focus`, so
  mouse clicks do not show a keyboard focus ring.
- Maintain a meaningful heading hierarchy and avoid multiple `<h1>` elements
  on one page. Follow the application's canonical page and modal heading
  levels.
