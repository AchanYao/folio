# UI Review Checklist

Use this checklist after AI-generated frontend changes.

## Screenshot Coverage Baseline

Before approving a visual change, inspect the rendered screen in all four states:

- Desktop light: ≥1280px viewport (check at 1280×800 and 1440×900).
- Desktop dark: ≥1280px viewport, `data-theme="dark"`.
- Narrow: 768px and 375px widths.

Capture evidence for the primary changed screen in each state; state the reason when a state cannot be captured.

## Existing Regression Guards

- The implementation follows `docs/DESIGN.md`.
- The screen matches the selected product form; it does not drift into an unrelated landing-page or dashboard style.
- Text does not overflow buttons, cards, tables, sidebars, or navigation.
- In Tasks → List, each first-column status stays on one line in both languages; labels under the task title can move to another line, and long labels can wrap without widening the table.
- Legacy task owner/reviewer names are absent from task views, search, and the inbox. Editing other properties leaves both stored values unchanged; human acceptance and real activity attribution remain visible.
- No incoherent overlaps at 375px, 768px, and desktop widths.
- With global search open, the search input and primary action remain tappable, and search results still open the selected task; language, theme, GitHub, and sign-out stay reachable from the desktop rail footer or the mobile Manage dialog. Run `scripts/check-topbar-search-popover.mjs` against an isolated production demo to check both Chromium and WebKit.
- Primary, secondary, destructive, disabled, loading, empty, and error states are visually distinct when relevant.
- Cards are not nested inside cards unless there is a real repeated item or modal/tool frame.
- Colors use semantic tokens or the project design system rather than one-off hard-coded values.
- Interactions are obvious: hover, focus, active, selected, and keyboard states are present where needed.
- The interface is usable before it is decorative.

## Visual Consistency Hard Checks

Each item maps to one hard rule in `docs/DESIGN.md`; a failure blocks approval.

1. **Space and control budget**: top bar shows only global search + primary action; each board card has ≤3 info layers and ≤2 status badges; each inbox row is ≤2–3 lines; any new high-frequency control declares what it replaces or hides.
2. **Four status color groups**: in-progress uses `primary`, needs-human uses `warning`, failed/blocked/error uses `danger`, normal wait/finished uses `neutral` or `success`. No fifth status color; no warning color on failures.
3. **Light/dark surfaces and borders**: only `canvas` → `surface` → `elevated` steps; dark borders stay low contrast (brightness 18%–20%) and read as fine lines, not heavy frames; no hard-coded `#hex`, `rgb(`, or `rgba(` in view CSS.
4. **Type scale**: sizes fall in 11–12px / 13px / 15–16px / 20–24px; numeric values use tabular numerals; code and paths use `var(--mono)`; no oversized badges or shrunken body copy.
5. **Component whitelist**: no bare `<select>` outside `select.tsx`, no new bare `<details>` dashed frames, no scattered new `.chip` variants, no `outline` + underlined `quiet-action` mixed in one action row. `Select` / `Badge` / `Disclosure` keep focus-visible rings and 44px touch targets at ≤960px and coarse pointers.
6. **Detail collaboration flow and scrolling**: activity/comments form a left-aligned timeline without bubble layout or narrowed body columns; no nested vertical scrollbars; disclosure frames are 1px solid, not dashed.

Also confirm the change does not break `tests/styles-structure.test.ts` (style shard order stays locked) or introduce hard-coded CJK strings outside the message dictionary.