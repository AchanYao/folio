import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { readAppearancePalette, transformAppearanceHtml } from "./client/appearance-html.js";

export default defineConfig({
  root: path.resolve("client"),
  plugins: [react(), tailwindcss(), { name: "folio-appearance", transformIndexHtml: (html) => transformAppearanceHtml(html) }],
  define: { __FOLIO_APPEARANCE_PALETTE__: JSON.stringify(readAppearancePalette()) },
  resolve: {
    alias: {
      "@": path.resolve("client/src"),
      "@shared": path.resolve("shared"),
    },
  },
  build: {
    outDir: path.resolve("dist/client"),
    emptyOutDir: true,
  },
  server: {
    host: "127.0.0.1",
    strictPort: true,
  },
});
