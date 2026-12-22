## Summary

- What changed and why:

## Verification

- [ ] `npm run check`
- [ ] `npm run typecheck:build` (when server/shared/CLI code changed)
- [ ] Desktop light/dark & narrow viewport verification (when `client/` changed; see `docs/ui-review-checklist.md`)

## Security & Hygiene Checklist

- [ ] No secrets, tokens, passphrases, pairing links, or local private paths included
- [ ] `package-lock.json` tarballs use `https://registry.npmjs.org/...` (if dependencies changed)
- [ ] Pinned `@getpaseo/client` / `@getpaseo/protocol` versions and `scripts/arch-baseline.json` ceilings respected
