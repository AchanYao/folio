import type { AppearancePalette } from "@shared/appearance";

// Vite extracts these values from tokens.css for first-paint meta and the isolated HTML preview.
declare const __FOLIO_APPEARANCE_PALETTE__: AppearancePalette;
export const appearancePalette = __FOLIO_APPEARANCE_PALETTE__;
