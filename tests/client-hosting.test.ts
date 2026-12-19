import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createApp } from "../server/app.js";
import { createAttachmentStorage } from "../server/storage/attachments.js";
import { allowedRequestHosts } from "../server/url.js";
import { boot, cleanup } from "./helpers.js";

it("serves the SPA and root-relative assets without swallowing API and health responses", async () => {
  const desk = await boot();
  try {
    const clientDir = path.join(desk.root, "client");
    await mkdir(path.join(clientDir, "assets"), { recursive: true });
    const index = '<script type="module" src="/assets/app.js"></script>';
    const manifest = JSON.stringify({ name: "Folio", display: "standalone" });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await writeFile(path.join(clientDir, "index.html"), index);
    await writeFile(path.join(clientDir, "assets/app.js"), "export {};");
    await writeFile(path.join(clientDir, "manifest.webmanifest"), manifest);
    await writeFile(path.join(clientDir, "pwa-icon-192.png"), png);
    const app = createApp({
      ...desk, dataDirName: "desk", sdkVersion: "test", sdkPin: "test", allowedHosts: allowedRequestHosts(undefined),
      paseoWebBaseUrl: "http://localhost", storage: createAttachmentStorage({}, desk.dataDir), serveClient: true, clientDir,
    });

    for (const pathname of ["/", "/tasks", "/tasks/tsk_example", "/templates", "/events", "/schedules", "/hosts", "/apiculture"]) {
      const page = await app.request(`http://localhost${pathname}`);
      expect(page.status, pathname).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(await page.text()).toBe(index);
    }
    const asset = await app.request("http://localhost/assets/app.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("javascript");
    expect(await asset.text()).toBe("export {};");
    const webmanifest = await app.request("http://localhost/manifest.webmanifest");
    expect(webmanifest.status).toBe(200);
    expect(webmanifest.headers.get("content-type")).toContain("application/manifest+json");
    expect(webmanifest.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await webmanifest.text()).toBe(manifest);
    const icon = await app.request("http://localhost/pwa-icon-192.png");
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toBe("image/png");
    expect(icon.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await icon.arrayBuffer()).equals(png)).toBe(true);
    for (const pathname of ["/api", "/api/nonexistent"]) {
      const missing = await app.request(`http://localhost${pathname}`);
      expect(missing.status).toBe(404);
      expect(await missing.text()).not.toContain(index);
    }
    const health = await app.request("http://localhost/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true });
  } finally {
    await desk.close();
    await cleanup(desk.root);
  }
});
