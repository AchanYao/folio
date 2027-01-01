# UI Review Checklist

Use this checklist after AI-generated frontend changes.

## Screenshot Coverage Baseline

Before approving a visual change, inspect the rendered screen in these states:

- Desktop: 1440×900; check layout at 1280×800 as well.
- Tablet: 960×800; check layout at 768px as well.
- Phone: 375×812.
- For shell changes, cross the three primary viewports with all five styles in light and dark. Check Automatic night against the 23:00 and 07:00 local boundaries, and verify the selected style, the browser theme color, and the sandbox preview after reload.

Capture evidence for the primary changed screen in each state; state the reason when a state cannot be captured.

## Existing Regression Guards

- The implementation follows `docs/DESIGN.md`.
- The screen matches the selected product form; it does not drift into an unrelated landing-page or dashboard style.
- Text does not overflow buttons, cards, tables, sidebars, or navigation.
- In Tasks → List, each first-column status stays on one line in both languages; labels under the task title can move to another line, and long labels can wrap without widening the table.
- Legacy task owner/reviewer names are absent from task views, search, and the inbox. Editing other properties leaves both stored values unchanged; human acceptance and real activity attribution remain visible.
- No incoherent overlaps at 375px, 768px, and desktop widths.
- Search opens from the horizon or `⌘K`/`Ctrl+K`, navigates to the selected task or management page, and returns focus on dismissal. Appearance is on the horizon; language, GitHub and sign-out are in Manage on every viewport. Run `scripts/check-topbar-search-popover.mjs` against an isolated production demo in Chromium and WebKit.
- Primary, secondary, destructive, disabled, loading, empty, and error states are visually distinct when relevant.
- Cards are not nested inside cards unless there is a real repeated item or modal/tool frame.
- Colors use semantic tokens or the project design system rather than one-off hard-coded values.
- Interactions are obvious: hover, focus, active, selected, and keyboard states are present where needed.
- The interface is usable before it is decorative.

## Visual Consistency Hard Checks

Each item maps to one hard rule in `docs/DESIGN.md`; a failure blocks approval.

1. **Space and control budget**: horizon is 32px (44px narrow), with no fixed rail and no repeated system controls. The Deck and task sheet each use one bottom composer. Each board card has ≤3 info layers and ≤2 status badges; each decision row is scannable.
2. **Four status color groups**: in-progress uses `primary`, needs-human uses `warning`, failed/blocked/error uses `danger`, normal wait/finished uses `neutral` or `success`. No fifth status color; no warning color on failures.
3. **Surfaces and borders**: ground, horizon, tray, paper and overlay use the corresponding shared tokens; borders are fine in all ten palettes; no hard-coded `#hex`, `rgb(`, or `rgba(` in view CSS.
4. **Type scale**: 12px metadata, 13–14px body, 15–16px sections, 20–24px page titles; numeric values use tabular numerals; code and paths use `var(--mono)`.
5. **Component whitelist**: no bare `<select>` outside `select.tsx`, no new bare `<details>` dashed frames, no scattered new `.chip` variants, no `outline` + underlined `quiet-action` mixed in one action row. `Select` / `Badge` / `Disclosure` keep focus-visible rings and 44px touch targets at ≤960px and coarse pointers.
6. **Detail collaboration flow and scrolling**: one left-aligned activity and conversation timeline, no nested vertical scrollbars. Active interactive Paseo stages default to `To Agent` with the single-row control bar (target capsule leftmost, read-only model/thinking, workspace chip, CTX, attach, dictation, stop/send) and zero dual-write checkboxes or separate routing rows; initial `connecting` holds the agent bar without flashing the comment box. Toggling the target capsule switches smoothly between `To Agent` (chat only) and `Task note` (Folio comment only) at identical bar height without losing drafts or silently dropping Folio attachments/references. `Workflow` lens and historical stages default to `Task note` (switchable to an active agent), while non-interactive stages (`human_only`, `delay`, `webhook`, parked, unavailable) and thread replies lock the capsule to `Task note only` with an explicit reason and zero dead controls. Verify direct chat, task note, cross-target draft preservation, and unconfirmed delivery separately; ordinary chat never writes a duplicate comment. At `<= 640px` (375×812), unfocused empty state collapses to a 44px single-row bar and expanded running-agent and task-note bars wrap cleanly into two balanced rows with `>= 44px` touch targets, zero control overlap, and zero horizontal overflow. Disclosure frames are 1px solid, not dashed.

Also confirm the change does not break `tests/styles-structure.test.ts` (style shard order stays locked) or introduce hard-coded CJK strings outside the message dictionary.