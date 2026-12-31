import fs from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { readAppearancePalette, transformAppearanceHtml } from "./client/appearance-html.js";

const KATEX_FONTS_PREFIX = "/assets/katex-fonts/";
const KATEX_FONTS_DIR = path.resolve("node_modules/katex/dist/fonts");
const KATEX_FONT_SRC_RE = /src:url\(fonts\/([^)]+\.woff2)\) format\("woff2"\)(?:,url\(fonts\/[^)]+\) format\("[^"]+"\))*/g;

function katexFontsPlugin(): Plugin {
  return {
    name: "folio-katex-fonts",
    enforce: "pre",
    transform(code, id) {
      // Rewrite KaTeX font URLs to root-absolute woff2 assets before Vite's CSS URL resolver,
      // which truncates relative asset paths containing `#` (e.g. install dirs like `app #1`).
      if (!id.replace(/\\/g, "/").includes("/katex/dist/katex.min.css")) return null;
      return {
        code: code.replace(KATEX_FONT_SRC_RE, `src:url(${KATEX_FONTS_PREFIX}$1) format("woff2")`),
        map: null,
      };
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const urlPath = (req.url ?? "").split("?")[0] ?? "";
        if (!urlPath.startsWith(KATEX_FONTS_PREFIX)) return next();
        const filename = path.basename(urlPath.slice(KATEX_FONTS_PREFIX.length));
        if (!filename.endsWith(".woff2")) return next();
        const filePath = path.join(KATEX_FONTS_DIR, filename);
        if (!fs.existsSync(filePath)) return next();
        res.setHeader("Content-Type", "font/woff2");
        fs.createReadStream(filePath).pipe(res);
      });
    },
    generateBundle() {
      if (!fs.existsSync(KATEX_FONTS_DIR)) return;
      for (const file of fs.readdirSync(KATEX_FONTS_DIR)) {
        if (!file.endsWith(".woff2")) continue;
        this.emitFile({
          type: "asset",
          fileName: `assets/katex-fonts/${file}`,
          source: fs.readFileSync(path.join(KATEX_FONTS_DIR, file)),
        });
      }
    },
  };
}

export default defineConfig({
  root: path.resolve("client"),
  plugins: [
    katexFontsPlugin(),
    react(),
    tailwindcss(),
    { name: "folio-appearance", transformIndexHtml: (html) => transformAppearanceHtml(html) },
  ],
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
