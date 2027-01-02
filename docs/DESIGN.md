# DESIGN.md

## Selected Style

Style: `classic` (Classic Indigo) by default; Atelier Paper (`atelier`), Instrument (`instrument`), Forest Ink (`forest`), and Monochrome (`mono`) are built-in alternatives.

Fit: SaaS apps, dashboards, admin tools, workflow products, CRM-like tools

Summary: Quiet, dense, work-focused, with restrained accents and precise layout.

This design direction is durable project context. Do not change it unless the product form changes materially.

## Core Rules

- Use dense, work-focused screens with a compact horizon, toolbars, tables, lists, detail sheets, and command search.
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

- The horizon uses 32px on desktop and 44px at narrow widths. It holds the site-wide session quick-switcher trigger (`PanelLeft`, `⌘B`/`Ctrl+B`, replacing the duplicate icon-only `.hz-brand` at `<= 640px` for 0px net width increase on 375px viewports), the Folio home link (`> 640px`), Deck and Tasks, live device/driver status, the decision count, global search (dual-track free chats + Folio tasks), appearance, and Manage. Keep the primary create action in the Deck composer or in its owning view. Manage contains the existing management pages, the one language selector, keyboard help, GitHub and sign-out.
- The Deck leads with decisions, recent free chats (first-class single-session direct entry with multi-host filter pills when `>= 2` live Paseo hosts are online, 8-row default with expand-all, optional resumable toggle, and an on-demand Workspaces view toggle replacing the former 4-workspace truncation), active work, recent projects, and a quiet schedule summary when available. The bottom composer routes to the selected project; show worktree only when its execution driver supports it.
- Every board card shows at most 3 layers of information and at most 2 status badges, and contains no multi-line "next action" text wall.
- Every inbox item is readable within 2–3 lines; no stacked summaries inside one row.
- Adding a control to a high-frequency area must state what it replaces or where the hidden entry moves. Keep the horizon within the budget above.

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

- `--canvas` backs the page, `--horizon` separates navigation, `--muted` recesses trays, and `--background` is the paper/card surface. Use `--accent` for quiet focus or interaction, and `--dialog-surface` for overlays. Do not create ad-hoc surface steps.
- All five styles have independent light and dark palettes with the same semantic token roles. The user may lock either polarity or choose Automatic night (23:00–07:00 local time). With no valid stored mode, follow the system; do not persist that default. Apply the saved appearance before first paint and keep the browser theme color and HTML attachment preview aligned with the CSS palettes.
- Borders use `1px solid hsl(var(--border))` and read as hairlines in all palettes. Use 4px/8px spacing for controls and 6px tray insets with concentric card radii. No heavy shadows for separation.
- All colors, icons, and theme assets come from `client/src/styles/tokens.css`. Business CSS must not hard-code `#hex`, `rgb(`, or `rgba(` values.

### 4. Four-Step Type Scale

| Step | Size | Usage |
|---|---|---|
| Meta | 12px | metadata, badges, table headers, hints |
| Body | 13–14px | body copy, controls, table primary text |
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

- Every task detail entry (standalone, Deck inbox split, review queue, active review brief, or non-agent task) stays on the unified `.sheet-paper` shell with a fixed header, one scrolling area and one permanent composer on desktop. At narrow widths (`<= 960px`), task and free workspace sheets switch to a single vertical scroll container so the compact header scrolls away with content while the sticky bottom composer collapses to a single-row bar when unfocused and empty. The left-aligned timeline combines live conversation and Folio facts with no left/right bubbles, and both task and free workspace sheets fold contiguous tool/reasoning steps into one expandable process summary.
- The 3-state task view lens (`Chat only` default | `Chat + Flow` | `Workflow`) lives exclusively in the task paper header alongside Side Chat and Task Dossier (compact `28px` segmented switch on standalone desktop `> 960px` and wide split inbox `>= 1180px`, converging to a compact dropdown capsule in narrow inbox overlays `961px..1179px` and mobile `<= 960px`, never in the global `.horizon` bar), while persisting the user's preferred mode globally across tasks via `localStorage["folio.sheet-lens"]` and hot-switching without unmounting the timeline, closing SSE, or dropping drafts. In `Chat only`, active briefs or workflow gates appear as a lightweight top strip that expands in place; the header stage rail switches stage views directly, and metadata (description, checklist, cost, files, links, properties, pipeline) lives in the 380px right-side Task Dossier drawer (mutually exclusive with Side Chat; docked at `>= 1180px` standalone, slide-over overlay in inbox split and `< 1180px`).
- The unified bottom composer defaults to sending directly to the active interactive Paseo agent (without writing a Folio comment) in `Chat only` and `Chat + Flow` lenses, keeping the single-row control bar mounted even during initial stream connection (`connecting`, send disabled until ready) to prevent first-paint flash. A lightweight binary target capsule (`To Agent` ⇄ `Task note`) anchors the far left of the single-row bar with identical height across both targets (no cross-stage dual-write checkboxes or separate routing rows): `To Agent` shows `[Target capsule] [Model/thinking read-only] [Workspace chip] [CTX] [Attach] | [Dictation] [Stop] [Send / Queue·Steer]`, while `Task note` shows `[Target capsule] [Type Select] [Media] [Reference] | [Hint] [Post note]`. Switching to `Workflow` lens or viewing a delivered historical stage defaults to `Task note` (still 1-click switchable to the active agent when available); non-interactive stages (`human_only`, `delay`, `webhook`, `autoRejectParked`, unavailable) and thread follow-up replies lock the capsule to `Task note only` with a visible reason and no dead controls. Switching targets or lenses never drops text drafts, preserves Folio-only attachments/references with a visible compatibility strip, and at `<= 640px` converges the workspace chip into header/model popover while wrapping the expanded running-agent and task-note bars cleanly into two balanced rows so every touch target stays `>= 44px` with zero horizontal overflow or overlap. Unconfirmed sends offer a read-only delivery check, never an automatic retry.
- Do not create nested independent scroll containers, including when the detail is opened from the Deck. Keep narrow-screen stage labels single-line inside their own horizontal step strip, not page overflow.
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