import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../server/app.js";
import { attachmentContentHeaders, createAttachmentStorage } from "../server/storage/attachments.js";
import { allowedRequestHosts } from "../server/url.js";
import { authed, boot, cleanup, fixturePassphrase, login } from "./helpers.js";

describe("HTML attachment preview security boundaries", () => {
  it("keeps HTML and SVG attachments forced to download even with ?inline=1", async () => {
    for (const mime of ["text/html", "text/html; charset=utf-8", "application/xhtml+xml", "image/svg+xml"]) {
      const headers = attachmentContentHeaders(mime, true, "sample.html");
      expect(headers.contentDisposition, mime).toMatch(/^attachment;/);
    }

    const desk = await boot();
    try {
      const session = await login(desk.app, fixturePassphrase(desk.store));
      const projectRes = await desk.app.request("http://localhost/api/projects", authed(session, {
        method: "POST",
        body: JSON.stringify({ name: "HTML preview project", rootPath: desk.root }),
      }));
      expect(projectRes.status).toBe(201);
      const { project } = await projectRes.json();
      const created = await desk.app.request("http://localhost/api/tasks", authed(session, {
        method: "POST",
        body: JSON.stringify({ projectId: project.id, title: "HTML attachment boundary" }),
      }));
      expect(created.status).toBe(201);
      const { task } = await created.json();

      for (const sample of [
        { name: "proto.html", type: "text/html", body: "<!doctype html><html><body><script>window.x=1</script></body></html>" },
        { name: "mark.svg", type: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>' },
      ]) {
        const form = new FormData();
        form.set("file", new File([sample.body], sample.name, { type: sample.type }));
        const upload = await desk.app.request(`http://localhost/api/tasks/${task.id}/attachments`, authed(session, {
          method: "POST",
          body: form,
        }));
        expect(upload.status, sample.name).toBe(201);
        const { attachment } = await upload.json();

        for (const query of ["", "?inline=1"]) {
          const res = await desk.app.request(`http://localhost/api/tasks/${task.id}/attachments/${attachment.id}${query}`, authed(session));
          expect(res.status, `${sample.name}${query}`).toBe(200);
          expect(res.headers.get("content-disposition"), `${sample.name}${query}`).toMatch(/^attachment;/);
          expect(res.headers.get("x-content-type-options")).toBe("nosniff");
          expect(res.headers.get("cache-control")).toBe("no-store");
          expect(res.headers.get("referrer-policy")).toBe("no-referrer");
          expect(res.headers.get("x-frame-options")).toBe("DENY");
        }
      }

      const shareCreated = await desk.app.request(`http://localhost/api/tasks/${task.id}/shares`, authed(session, {
        method: "POST",
        body: JSON.stringify({ preset: "1d", includeComments: true, includeWorkflow: true }),
      }));
      expect(shareCreated.status).toBe(201);
      const { token } = await shareCreated.json();
      const shareRes = await desk.app.request("http://localhost/api/share", {
        headers: { "x-folio-share-token": token },
      });
      expect(shareRes.status).toBe(200);
      const shareBody = await shareRes.text();
      expect(shareBody).not.toContain("proto.html");
      expect(shareBody).not.toContain("attachments");
    } finally {
      await desk.close();
      await cleanup(desk.root);
    }
  });

  it("sends Content-Security-Policy: frame-src 'none' on SPA HTML responses and client/index.html", async () => {
    const indexSource = readFileSync(path.resolve("client/index.html"), "utf8");
    expect(indexSource).toContain('<meta http-equiv="Content-Security-Policy" content="frame-src \'none\'" />');

    const desk = await boot();
    try {
      const clientDir = path.join(desk.root, "client");
      await mkdir(path.join(clientDir, "assets"), { recursive: true });
      await writeFile(path.join(clientDir, "index.html"), "<!doctype html><html><body>ok</body></html>");
      await writeFile(path.join(clientDir, "assets/app.js"), "export {};");

      const app = createApp({
        ...desk,
        dataDirName: "desk",
        sdkVersion: "test",
        sdkPin: "test",
        allowedHosts: allowedRequestHosts(undefined),
        paseoWebBaseUrl: "http://localhost",
        storage: createAttachmentStorage({}, desk.dataDir),
        serveClient: true,
        clientDir,
      });

      for (const pathname of ["/", "/index.html", "/tasks/tsk_example", "/share"]) {
        const res = await app.request(`http://localhost${pathname}`);
        expect(res.status, pathname).toBe(200);
        expect(res.headers.get("content-security-policy"), pathname).toBe("frame-src 'none'");
      }

      const asset = await app.request("http://localhost/assets/app.js");
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-security-policy")).toBeNull();
    } finally {
      await desk.close();
      await cleanup(desk.root);
    }
  });
});
