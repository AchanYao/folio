# DESIGN.md

## Selected Style

Style: `linear` - Linear-like Work OS

Fit: SaaS apps, dashboards, admin tools, workflow products, CRM-like tools

Summary: Quiet, dense, work-focused, with restrained accents and precise layout.

This design direction is durable project context. Do not change it unless the product form changes materially.

## Core Rules

- Use dense, work-focused screens with side navigation, toolbars, tables, lists, detail panes, and command menus.
- Keep color restrained; use one clear accent for primary actions, focus, selection, and active navigation.
- Prefer fine borders and subtle hover states over heavy shadows.
- Use cards only for repeated items or genuinely framed tools; avoid card-in-card layouts.
- Use compact typography and clear hierarchy; make scanning more important than visual drama.

## Avoid

- Oversized marketing heroes in app screens
- Decorative gradients, blobs, glassmorphism, and large empty panels
- Over-rounded components or heavy drop shadows

## Hard Rules (Agent-Executable)

### 1. Space and Control Budget

- Top bar keeps only the global search and the primary action (new task). Low-frequency system entries (language, theme, GitHub, settings) live at the sidebar bottom or in settings, never as extra top-bar controls.
- Every board card shows at most 3 layers of information and at most 2 status badges, and contains no multi-line "next action" text wall.
- Every inbox item is readable within 2–3 lines; no stacked summaries inside one row.
- Adding a control to a high-frequency area must state what it replaces or where the hidden entry moves. Additions without a declared removal are rejected.
- Changes to pages, panels, or lists must not raise the control count of the top bar, board card, or inbox row.

### 2. Semantic Status Color Table

Status meaning is carried by semantic tone, never by ad-hoc color classes. The four groups are fixed:

| Group | Tone | Tokens | Statuses |
|---|---|---|---|
| In progress | `primary` | `--accent` / `--primary` | `running`, `in_progress`, `active`, `agent` |
| Needs human | `warning` | `--warning-soft` / `--warning` | `awaiting_review`, `waiting_human`, `human_only`, `awaiting_delivery`, `stage_timeout`, `soft_limit` |
| Failed / blocked / error | `danger` | `--destructive-soft` / `--destructive` | `failed`, `workflow_failed`, `rejected`, `blocked`, `error`, `execution_error`, `runtime_interrupted`, `permission`, `paseo_unreachable`, `needs_check`, `stale`, `hard_limit` |
| Normal wait / finished | `neutral` / `success` | `--muted` / `--muted-foreground` + `--border`; `--success-soft` / `--success` | neutral: `waiting_timer`, `waiting_dependencies`, `waiting_slot`, `stage_wait_blocked`, `paused`, `closed`, `backlog`, `idle`; success: `done`, `completed`, `delivered`, `live` |

- One status renders one tone. Do not introduce a fifth status color or reuse `warning` for failures.
- `neutral` and `success` share the same "not requiring attention" group but keep distinct tones.

### 3. Light / Dark Surfaces and Borders

- Three surface steps only: `canvas` (page/column backing, `--muted`) → `surface` (panels, cards, inputs, `--background`) → `elevated` (hover, menus, popovers, dialogs, `--accent` / `--dialog-surface`). Never invent an intermediate surface.
- Light: canvas `220 14% 96%`, surface `0 0% 100%`, elevated `220 14% 96%`, border `220 13% 88%`. Dark: canvas `225 10% 14%`, surface `225 10% 10%`, elevated `232 18% 21%` / dialog `225 10% 13%`.
- Dark-theme borders stay low contrast: brightness 18%–20%, e.g. `225 9% 19%`, on top of `--background` at 10%. Borders use `1px solid hsl(var(--border))`; no heavy shadows for separation.
- All colors, icons, and theme assets come from `client/src/styles/tokens.css`. Business CSS must not hard-code `#hex`, `rgb(`, or `rgba(` values.

### 4. Four-Step Type Scale

| Step | Size | Usage |
|---|---|---|
| Meta | 11–12px | metadata, badges, table headers, hints |
| Body | 13px | body copy, controls, table primary text |
| Section | 15–16px | section headings, detail secondary headings |
| Page | 20–24px | page titles |

- Numbers and durations use `font-variant-numeric: tabular-nums`.
- Code, paths, and identifiers use `var(--mono)`.
- Do not introduce sizes outside these four steps.

### 5. Component Whitelist

- Base controls come from `client/src/components/ui/`: `Button`, `Dialog`, `Field` / `ConstraintField`, `Feedback`, `Select`, `Badge`, `Disclosure`.
- Do not add a bare `<select>` outside `client/src/components/ui/select.tsx`; do not write new bare `<details>` dashed-border disclosures; use `Disclosure`.
- Status chips and pills use `Badge` tones; do not add scattered new `.chip` variants.
- Do not mix `variant="outline"` buttons with underlined `quiet-action` styling in the same action row.
- Native `<select>` inside `Select` is kept for the mobile WebKit native picker; do not replace it with a custom listbox.
- Component CSS lives in `client/src/styles/primitives.css` with `ui-*` class names; tokens stay in `client/src/styles/tokens.css`.

### 6. Detail Collaboration Flow and Scrolling

- Task activity and comments use one left-aligned ticket timeline. No WeChat-style left/right bubbles and no narrowed `max-width` body columns.
- No nested independent scroll containers: a split view plus detail panel plus fixed-height comment area must not create three stacked scrollbars.
- Disclosure/collapse panels use `Disclosure` with a 1px solid border, not `.stage-advanced` dashed frames.

## Implementation Rules

- Prefer shadcn/ui, Radix primitives, Tailwind semantic tokens, and lucide icons when available.
- Design tokens and light/dark theme variables have a single source: `client/src/styles/tokens.css`.
- Use semantic colors such as `background`, `foreground`, `primary`, `muted`, `border`, `accent`, and `destructive`.
- Use stable dimensions for boards, grids, toolbars, icon buttons, counters, and tiles to prevent layout shift.
- Keep page structure appropriate to the product: app screens should start with the usable workflow, not a marketing hero.
- Do not copy logos, trademarks, proprietary fonts, or brand-specific copy from the inspiration source.
- Verify important UI at mobile and desktop widths before considering the work complete.
- Touch targets are at least 44px on narrow screens (`max-width: 960px`) and coarse pointers, including native `<select>` heights.