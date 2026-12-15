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

## Implementation Rules

- Prefer shadcn/ui, Radix primitives, Tailwind semantic tokens, and lucide icons when available.
- Design tokens and light/dark theme variables have a single source: `client/src/styles/tokens.css`.
- Use semantic colors such as `background`, `foreground`, `primary`, `muted`, `border`, `accent`, and `destructive`.
- Use stable dimensions for boards, grids, toolbars, icon buttons, counters, and tiles to prevent layout shift.
- Keep page structure appropriate to the product: app screens should start with the usable workflow, not a marketing hero.
- Do not copy logos, trademarks, proprietary fonts, or brand-specific copy from the inspiration source.
- Verify important UI at mobile and desktop widths before considering the work complete.
