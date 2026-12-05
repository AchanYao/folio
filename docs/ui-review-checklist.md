# UI Review Checklist

Use this checklist after AI-generated frontend changes.

- The implementation follows `docs/DESIGN.md`.
- The screen matches the selected product form; it does not drift into an unrelated landing-page or dashboard style.
- Text does not overflow buttons, cards, tables, sidebars, or navigation.
- In Tasks → List, each first-column status stays on one line in both languages; labels under the task title can move to another line, and long labels can wrap without widening the table.
- Legacy task owner/reviewer names are absent from task views, search, and the inbox. Editing other properties leaves both stored values unchanged; human acceptance and real activity attribution remain visible.
- No incoherent overlaps at 375px, 768px, and desktop widths.
- With global search open, the language, theme, GitHub, and action controls remain tappable, and search results still open the selected task. Run `scripts/check-topbar-search-popover.mjs` against an isolated production demo to check both Chromium and WebKit.
- Primary, secondary, destructive, disabled, loading, empty, and error states are visually distinct when relevant.
- Cards are not nested inside cards unless there is a real repeated item or modal/tool frame.
- Colors use semantic tokens or the project design system rather than one-off hard-coded values.
- Interactions are obvious: hover, focus, active, selected, and keyboard states are present where needed.
- The interface is usable before it is decorative.
