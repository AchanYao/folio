import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readAppearancePalette, transformAppearanceHtml } from "../client/appearance-html.js";
import { appearanceColor } from "../shared/appearance.js";

const clientDir = path.resolve(import.meta.dirname, "../client");
const publicDir = path.join(clientDir, "public");
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngHeader(filePath: string) {
  const buf = readFileSync(filePath);
  expect(buf.subarray(0, 8).equals(pngSignature), `${path.basename(filePath)} PNG signature`).toBe(true);
  expect(buf.toString("ascii", 12, 16), `${path.basename(filePath)} IHDR chunk`).toBe("IHDR");
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf.readUInt8(24),
    colorType: buf.readUInt8(25),
    bytes: buf,
  };
}

describe("PWA manifest and icon assets", () => {
  it("declares a valid standalone web app manifest without orientation lock or mixed icon purposes", () => {
    const raw = readFileSync(path.join(publicDir, "manifest.webmanifest"), "utf8");
    const manifest = JSON.parse(raw) as {
      id: string;
      name: string;
      short_name: string;
      description: string;
      start_url: string;
      scope: string;
      display: string;
      orientation?: string;
      theme_color: string;
      background_color: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
    };

    expect(manifest.id).toBe("/");
    expect(manifest.name).toBe("Folio");
    expect(manifest.short_name).toBe("Folio");
    expect(manifest.description.length).toBeGreaterThan(0);
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.orientation).toBeUndefined();
    expect(manifest.theme_color).toBe("#ffffff");
    expect(manifest.background_color).toBe("#ffffff");

    expect(manifest.icons).toEqual([
      { src: "/pwa-icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/pwa-icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/pwa-icon-maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
      { src: "/pwa-icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ]);
  });

  it("ships real PNG icons with exact dimensions and opaque square backgrounds for maskable and Apple touch icons", () => {
    const specs = [
      { file: "pwa-icon-192.png", size: 192, opaqueRgb: false },
      { file: "pwa-icon-512.png", size: 512, opaqueRgb: false },
      { file: "pwa-icon-maskable-192.png", size: 192, opaqueRgb: true },
      { file: "pwa-icon-maskable-512.png", size: 512, opaqueRgb: true },
      { file: "apple-touch-icon.png", size: 180, opaqueRgb: true },
    ];

    for (const spec of specs) {
      const info = readPngHeader(path.join(publicDir, spec.file));
      expect(info.width, `${spec.file} width`).toBe(spec.size);
      expect(info.height, `${spec.file} height`).toBe(spec.size);
      expect(info.bitDepth, `${spec.file} bitDepth`).toBe(8);
      if (spec.opaqueRgb) {
        // Color type 2 is truecolor RGB without an alpha channel, guaranteeing no transparent corners.
        expect(info.colorType, `${spec.file} should be opaque RGB`).toBe(2);
      } else {
        expect(info.colorType, `${spec.file} should be RGBA`).toBe(6);
      }
    }
  });

  it("wires manifest, icons, safe-area viewport, theme-color, and safe status-bar metadata in client/index.html", () => {
    const palette = readAppearancePalette();
    const html = transformAppearanceHtml(readFileSync(path.join(clientDir, "index.html"), "utf8"), palette);
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />');
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(html).not.toMatch(/rel="manifest"[^>]*crossorigin="use-credentials"/);
    expect(html).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />');
    expect(html).toContain(`<meta name="theme-color" content="${appearanceColor(palette, "classic", "light", "--canvas")}" />`);
    expect(html).toContain('<meta name="mobile-web-app-capable" content="yes" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Folio" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="default" />');
    expect(html).not.toContain("black-translucent");
  });
});
