import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { openFolio } from "../server/open.js";
import {
  createAttachmentStorage,
  drainPendingAttachmentDeletes,
  LocalAttachmentStorage,
  MAX_ATTACHMENT_BYTES,
  S3AttachmentStorage,
  type AttachmentStorage,
} from "../server/storage/attachments.js";
import {
  MAX_UPLOAD_BODY_BYTES,
  MAX_UPLOAD_FIELD_BYTES,
  MAX_UPLOAD_FIELDS,
  MAX_UPLOAD_PARTS,
  parseStreamingUpload,
  setStreamingUploadTempRoot,
} from "../server/storage/multipart.js";
import { fixturePassphrase, authed, boot, cleanup, FakeSession, login } from "./helpers.js";

const SECRET = "super-secret-value-xyz";
const systemTempDir = tmpdir();
// uploadTemps() lists every folio-upload-* under os.tmpdir(). Other files create
// those names too, so this file points TMPDIR at a private parent. Node follows
// the current TMPDIR; setStreamingUploadTempRoot still replaces one directory
// and must stay unset for the missing-directory case.
const uploadTempParent = mkdtempSync(path.join(systemTempDir, "folio-upload-suite-"));
const previousTmpdir = process.env.TMPDIR;
process.env.TMPDIR = uploadTempParent;
const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];
const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  setStreamingUploadTempRoot(null);
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

afterAll(() => {
  if (previousTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmpdir;
  rmSync(uploadTempParent, { recursive: true, force: true });
});

describe("streaming upload temp directories", () => {
  it("does not create folio-upload directories directly in the process temp directory", async () => {
    const parsed = await parseStreamingUpload(rawFileUpload(
      "http://localhost/upload",
      { cookie: "folio-test", csrf: "folio-test" },
      "note.txt",
      Buffer.from("hello"),
    ));
    try {
      expect(path.dirname(parsed.dir)).toBe(uploadTempParent);
      expect(uploadTempParent).not.toBe(systemTempDir);
    } finally {
      rmSync(parsed.dir, { recursive: true, force: true });
    }
  });
});

describe("attachment storage", () => {
  it("stores the same bytes locally and on an in-process S3 service without using the file name as a key", async () => {
    const body = Buffer.from("same-bytes-附件");
    const localDir = scratch();
    const local = new LocalAttachmentStorage(localDir);
    const remote = await openFakeS3("folio/team");
    const filename = "季度报告 final.pdf";
    for (const storage of [local, remote.storage]) {
      const source = writeTemp(scratch(), body);
      const key = storage.objectKey("tsk_1", "att_1");
      const saved = await storage.put(key, source, body.length, "application/pdf");
      expect(saved.sha256).toBe(createHash("sha256").update(body).digest("hex"));
      expect(saved.size).toBe(body.length);
      expect(key).not.toContain("pdf");
      expect(key).not.toContain("报告");
      const loaded = await storage.get(key);
      expect(loaded).not.toBeNull();
      expect(await readAll(loaded!.stream)).toEqual(body);
      expect(remote.keys().join("\n") + filesIn(path.join(localDir, "attachments")).join("\n")).not.toContain(filename);
      await storage.delete(key);
      expect(await storage.get(key)).toBeNull();
    }
    expect(remote.keys()).toEqual([]);
    const puts = remote.calls.filter((call) => call.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0]?.length).toBe(body.length);
    expect(headerText(puts[0]?.headers["content-encoding"])).not.toContain("aws-chunked");
    expect(headerText(puts[0]?.headers["transfer-encoding"])).not.toContain("aws-chunked");
    expect(headerText(puts[0]?.headers["x-amz-content-sha256"])).not.toContain("STREAMING");
    expect(headerText(puts[0]?.headers["x-amz-decoded-content-length"])).toBe("");
    expect(remote.calls.filter((call) => call.method === "HEAD")).toEqual([]);
    expect(remote.calls.map((call) => call.method)).toEqual(["PUT", "GET", "DELETE", "GET"]);
  });

  it("rejects a file over 25MB and deletes the partial local file", async () => {
    const dir = scratch();
    const storage = new LocalAttachmentStorage(dir);
    const source = path.join(scratch(), "big.bin");
    writeFileSync(source, Buffer.alloc(0));
    await truncate(source, MAX_ATTACHMENT_BYTES + 1);
    await expect(storage.put(storage.objectKey("tsk_big", "att_big"), source, MAX_ATTACHMENT_BYTES + 1, "application/octet-stream")).rejects.toThrow(/25/);
    expect(filesIn(path.join(dir, "attachments")).some((name) => name.endsWith(".part") || name.endsWith("att_big"))).toBe(false);
  });

  it("refuses a storage key that contains the original file name", async () => {
    const storage = new LocalAttachmentStorage(scratch());
    const source = writeTemp(scratch(), Buffer.from("x"));
    await expect(storage.put("tsk_1/notes.txt", source, 1, "text/plain")).rejects.toThrow(/键/);
  });

  it("rejects illegal attachment env and a one-sided key without echoing the secret", () => {
    const dir = scratch();
    expect(() => createAttachmentStorage({ FOLIO_ATTACHMENT_STORAGE: "ftp", FOLIO_S3_SECRET_ACCESS_KEY: SECRET }, dir)).toThrow(/local/);
    let message = "";
    try {
      createAttachmentStorage({
        FOLIO_ATTACHMENT_STORAGE: "s3",
        FOLIO_S3_BUCKET: "bucket",
        FOLIO_S3_REGION: "auto",
        FOLIO_S3_ACCESS_KEY_ID: SECRET,
      }, dir);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/同时/);
    expect(message).not.toContain(SECRET);
    expect(() => createAttachmentStorage({
      FOLIO_ATTACHMENT_STORAGE: "s3",
      FOLIO_S3_REGION: "auto",
      FOLIO_S3_SECRET_ACCESS_KEY: SECRET,
    }, dir)).toThrow(/BUCKET/);
    expect(() => createAttachmentStorage({
      FOLIO_ATTACHMENT_STORAGE: "s3",
      FOLIO_S3_BUCKET: "bucket",
      FOLIO_S3_REGION: "auto",
      FOLIO_S3_ENDPOINT: "not a url",
    }, dir)).toThrow(/FOLIO_S3_ENDPOINT/);
    let endpointMessage = "";
    try {
      createAttachmentStorage({
        FOLIO_ATTACHMENT_STORAGE: "s3",
        FOLIO_S3_BUCKET: "bucket",
        FOLIO_S3_REGION: "auto",
        FOLIO_S3_ENDPOINT: `http://user:${SECRET}@127.0.0.1:9000`,
      }, dir);
    } catch (error) {
      endpointMessage = error instanceof Error ? error.message : String(error);
    }
    expect(endpointMessage).toMatch(/FOLIO_S3_ENDPOINT/);
    expect(endpointMessage).not.toContain(SECRET);
    expect(endpointMessage).not.toContain("user");
  });

  it("returns 410 after a backend switch and will not inline html or svg", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "附件项目" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "带文件" })).json();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const uploaded = await upload(desk, auth, task.task.id, png, "shot.png", "image/png");
    expect(uploaded.status).toBe(201);
    const attachment = (await uploaded.json()).attachment;
    expect(attachment.sha256).toBe(createHash("sha256").update(png).digest("hex"));
    expect(attachment.filename).toBe("shot.png");
    expect(attachment.storageBackend).toBe("local");

    const inline = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/${attachment.id}?inline=1`,
      authed(auth),
    );
    expect(inline.status).toBe(200);
    expect(inline.headers.get("x-content-type-options")).toBe("nosniff");
    expect(inline.headers.get("content-disposition")).toContain("inline");
    expect(inline.headers.get("content-disposition")).not.toContain("attachment");
    expect(Buffer.from(await inline.arrayBuffer())).toEqual(png);

    const html = await upload(desk, auth, task.task.id, Buffer.from("<script>alert(1)</script>"), "evil.html", "text/html");
    expect(html.status).toBe(201);
    const htmlBody = (await html.json()).attachment;
    const htmlInline = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/${htmlBody.id}?inline=1`,
      authed(auth),
    );
    expect(htmlInline.headers.get("content-disposition")).toContain("attachment");
    expect(htmlInline.headers.get("content-disposition")?.startsWith("inline")).toBe(false);

    const svg = await upload(desk, auth, task.task.id, Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"), "x.svg", "image/svg+xml");
    const svgBody = (await svg.json()).attachment;
    const svgInline = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/${svgBody.id}?inline=1`,
      authed(auth),
    );
    expect(svgInline.headers.get("content-disposition")).toContain("attachment");

    const now = new Date().toISOString();
    desk.store.collaboration.insertAttachment({
      id: "att_oldbackend",
      task_id: task.task.id,
      stage_run_id: null,
      filename: "old.bin",
      mime_type: "application/octet-stream",
      size_bytes: 1,
      sha256: "abc",
      storage_backend: "s3",
      storage_key: "legacy/tsk/att_oldbackend",
      uploaded_by_type: "human",
      uploaded_by_name: "负责人",
      created_at: now,
    });
    const gone = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/att_oldbackend`,
      authed(auth),
    );
    expect(gone.status).toBe(410);
    const goneBody = await gone.json();
    expect(goneBody.error.message).toContain("旧存储");
    const localFile = path.join(desk.dataDir, "attachments", task.task.id, attachment.id);
    expect(statSync(localFile).isFile()).toBe(true);
    const removedOld = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/att_oldbackend`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removedOld.status).toBe(200);
    expect(statSync(localFile).isFile()).toBe(true);
    const removed = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/${attachment.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removed.status).toBe(200);
    expect(() => statSync(localFile)).toThrow();
  });

  it("streams an exact 25MB upload and rejects one extra byte or a forged short length without leftover parts", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "上限" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "大文件" })).json();
    const before = uploadTemps();
    const exact = await desk.app.request(multipartUpload(
      `http://localhost/api/tasks/${task.task.id}/attachments`,
      auth,
      MAX_ATTACHMENT_BYTES,
      "exact.bin",
    ));
    expect(exact.status).toBe(201);
    const saved = (await exact.json()).attachment as { id: string; sizeBytes: number };
    expect(saved.sizeBytes).toBe(MAX_ATTACHMENT_BYTES);
    const downloaded = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/${saved.id}`,
      authed(auth),
    );
    expect(downloaded.status).toBe(200);
    expect(Number(downloaded.headers.get("content-length"))).toBe(MAX_ATTACHMENT_BYTES);
    const over = await desk.app.request(multipartUpload(
      `http://localhost/api/tasks/${task.task.id}/attachments`,
      auth,
      MAX_ATTACHMENT_BYTES + 1,
      "over.bin",
    ));
    expect(over.status).toBe(413);
    const forged = await desk.app.request(multipartUpload(
      `http://localhost/api/tasks/${task.task.id}/attachments`,
      auth,
      MAX_ATTACHMENT_BYTES + 1,
      "forged.bin",
      { "content-length": "64" },
    ));
    expect(forged.status).toBe(413);
    const aborted = await desk.app.request(abortedUpload(
      `http://localhost/api/tasks/${task.task.id}/attachments`,
      auth,
    ));
    expect(aborted.status).toBeGreaterThanOrEqual(400);
    expect(aborted.status).toBeLessThan(500);
    expect(uploadTemps().filter((name) => !before.includes(name))).toEqual([]);
    expect(filesIn(desk.dataDir).some((name) => name.endsWith(".part"))).toBe(false);
    expect(statSync(path.join(desk.dataDir, "attachments", task.task.id, saved.id)).isFile()).toBe(true);
  }, 60_000);

  it("downloads Chinese and emoji filenames with an ASCII fallback and a UTF-8 star parameter", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "名称" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "附件" })).json();
    const chinese = Buffer.from("季度内容");
    const uploaded = await upload(desk, auth, task.task.id, chinese, "季度报告.txt", "text/plain");
    expect(uploaded.status).toBe(201);
    const row = (await uploaded.json()).attachment as { id: string };
    const response = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/${row.id}?inline=1`,
      authed(auth),
    );
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(chinese);
    expect(dispositionFilename(response.headers.get("content-disposition"))).toMatch(/^[\x20-\x7e]+$/);
    expect(response.headers.get("content-disposition")).toContain(`filename*=UTF-8''${encodeURIComponent("季度报告.txt")}`);
    const quoted = dispositionFilename(response.headers.get("content-disposition"));
    expect(quoted).not.toMatch(/[^\x20-\x7e]/);

    const emojiName = `${"a".repeat(179)}📊`;
    const emojiBody = Buffer.from("emoji-bytes");
    const emoji = await upload(desk, auth, task.task.id, emojiBody, emojiName, "text/plain");
    expect(emoji.status).toBe(201);
    const emojiRow = (await emoji.json()).attachment as { id: string; filename: string };
    expect(emojiRow.filename).toBe(emojiName);
    const emojiResponse = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/${emojiRow.id}`,
      authed(auth),
    );
    expect(emojiResponse.status).toBe(200);
    expect(Buffer.from(await emojiResponse.arrayBuffer())).toEqual(emojiBody);
    expect(emojiResponse.headers.get("content-disposition")).toContain(encodeURIComponent("📊"));
    expect(dispositionFilename(emojiResponse.headers.get("content-disposition"))).toBe(`${"a".repeat(179)}_`);

    desk.store.db.prepare("UPDATE attachments SET filename = ? WHERE id = ?").run("报告\uD800.txt", row.id);
    const surrogate = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/${row.id}`,
      authed(auth),
    );
    expect(surrogate.status).toBe(200);
    expect(Buffer.from(await surrogate.arrayBuffer())).toEqual(chinese);
    expect(dispositionFilename(surrogate.headers.get("content-disposition"))).toMatch(/^[\x20-\x7e]+$/);
  });

  it("checks the filename before storing and reports storage faults as 502", async () => {
    const puts: string[] = [];
    const spy: AttachmentStorage = {
      backend: "local",
      objectKey: (taskId, attId) => `${taskId}/${attId}`,
      async put(key) {
        puts.push(key);
        return { sha256: "abc", size: 1 };
      },
      async get() {
        return null;
      },
      async delete() {},
    };
    const desk = await bootStorage(spy);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "顺序" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "坏名" })).json();
    const blank = await desk.app.request(rawFileUpload(
      `http://localhost/api/tasks/${task.task.id}/attachments`,
      auth,
      "   ",
      Buffer.from("hello"),
    ));
    expect(blank.status).toBe(400);
    expect(puts).toEqual([]);

    const broken = await bootStorage({
      backend: "local",
      objectKey: (taskId, attId) => `${taskId}/${attId}`,
      async put() {
        throw new Error(`AccessDenied ${SECRET}`);
      },
      async get() {
        return null;
      },
      async delete() {},
    });
    const brokenAuth = await login(broken.app, broken.passphrase);
    const brokenProject = await (await postJson(broken, brokenAuth, "/api/projects", { name: "故障" })).json();
    const brokenTask = await (await postJson(broken, brokenAuth, "/api/tasks", { projectId: brokenProject.project.id, title: "存不上" })).json();
    const failed = await upload(broken, brokenAuth, brokenTask.task.id, Buffer.from("nope"), "note.txt", "text/plain");
    expect(failed.status).toBe(502);
    const failedBody = JSON.stringify(await failed.json());
    expect(failedBody).not.toContain(SECRET);
    expect(failedBody).not.toContain("AccessDenied");
    expect(failedBody).toContain("暂时不可用");
  });

  it("keeps attachment settings across a restart and still returns 410 for the other backend", async () => {
    const desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "重启" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "设置" })).json();
    const uploaded = await upload(desk, auth, task.task.id, Buffer.from("keep"), "keep.txt", "text/plain");
    expect(uploaded.status).toBe(201);
    desk.store.collaboration.insertAttachment({
      id: "att_switched",
      task_id: task.task.id,
      stage_run_id: null,
      filename: "old.bin",
      mime_type: "application/octet-stream",
      size_bytes: 1,
      sha256: "abc",
      storage_backend: "s3",
      storage_key: "other/task/att_switched",
      uploaded_by_type: "human",
      uploaded_by_name: "负责人",
      created_at: new Date().toISOString(),
    });
    const setting = desk.store.settings.getSetting("attachments.storage");
    expect(setting).toContain("\"backend\":\"local\"");
    await desk.close();
    const again = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: desk.dataDir },
      { opener: () => new FakeSession(), waitTimeoutMs: 30 },
    );
    opened.push({ root: desk.root, close: again.close });
    expect(again.store.settings.getSetting("attachments.storage")).toBe(setting);
    const next = await login(again.app, desk.passphrase);
    const gone = await again.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/att_switched`,
      authed(next),
    );
    expect(gone.status).toBe(410);
  });

  it("deletes only the active backend's objects when a task or project goes away", async () => {
    const root = scratch();
    const inner = new LocalAttachmentStorage(root);
    const deletes: string[] = [];
    const desk = await bootStorage({
      backend: "local",
      objectKey: (taskId, attId) => inner.objectKey(taskId, attId),
      put: (key, file, size, mime) => inner.put(key, file, size, mime),
      get: (key) => inner.get(key),
      async delete(key) {
        deletes.push(key);
        await inner.delete(key);
      },
    });
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "清理" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "删任务" })).json();
    const other = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "删项目" })).json();
    const first = await upload(desk, auth, task.task.id, Buffer.from("task-file"), "a.txt", "text/plain");
    const second = await upload(desk, auth, other.task.id, Buffer.from("project-file"), "b.txt", "text/plain");
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const firstId = ((await first.json()).attachment as { id: string }).id;
    const secondId = ((await second.json()).attachment as { id: string }).id;
    const firstKey = desk.store.collaboration.getAttachment(firstId)?.storage_key;
    const secondKey = desk.store.collaboration.getAttachment(secondId)?.storage_key;
    const now = new Date().toISOString();
    for (const [id, taskId, key] of [
      ["att_foreign_task", task.task.id, "foreign/task/key"],
      ["att_foreign_project", other.task.id, "foreign/project/key"],
    ] as const) {
      desk.store.collaboration.insertAttachment({
        id,
        task_id: taskId,
        stage_run_id: null,
        filename: "foreign.bin",
        mime_type: "application/octet-stream",
        size_bytes: 1,
        sha256: "abc",
        storage_backend: "s3",
        storage_key: key,
        uploaded_by_type: "human",
        uploaded_by_name: "负责人",
        created_at: now,
      });
    }
    const removedTask = await desk.app.request(`http://localhost/api/tasks/${task.task.id}`, authed(auth, { method: "DELETE" }));
    expect(removedTask.status).toBe(200);
    await until(() => deletes.length === 1 && deletes[0] === firstKey);
    expect(() => statSync(path.join(root, "attachments", firstKey ?? ""))).toThrow();
    const removedProject = await desk.app.request(
      `http://localhost/api/projects/${project.project.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removedProject.status).toBe(200);
    await until(() => deletes.length === 2 && deletes[1] === secondKey);
    expect(deletes).not.toContain("foreign/task/key");
    expect(deletes).not.toContain("foreign/project/key");
  });

  it("deletes the active S3 object with the task and does not delete a foreign backend key", async () => {
    const remote = await openFakeS3("folio");
    const desk = await bootStorage(remote.storage);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "s3清理" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "对象" })).json();
    const uploaded = await upload(desk, auth, task.task.id, Buffer.from("s3-body"), "s3.txt", "text/plain");
    expect(uploaded.status).toBe(201);
    const id = (await uploaded.json()).attachment.id as string;
    const key = desk.store.collaboration.getAttachment(id)?.storage_key ?? "";
    desk.store.collaboration.insertAttachment({
      id: "att_other_backend",
      task_id: task.task.id,
      stage_run_id: null,
      filename: "nope.bin",
      mime_type: "application/octet-stream",
      size_bytes: 1,
      sha256: "abc",
      storage_backend: "local",
      storage_key: "local/should/stay",
      uploaded_by_type: "human",
      uploaded_by_name: "负责人",
      created_at: new Date().toISOString(),
    });
    const removed = await desk.app.request(`http://localhost/api/tasks/${task.task.id}`, authed(auth, { method: "DELETE" }));
    expect(removed.status).toBe(200);
    await until(() => remote.keys().length === 0 && remote.calls.some((call) => call.method === "DELETE" && call.key === key));
    expect(remote.calls.filter((call) => call.method === "DELETE").map((call) => call.key)).toEqual([key]);
  });

  it("rejects a multipart body without a boundary, and deletes a part file after the stream fails mid-write", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "断流" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "文件" })).json();
    const missingBoundary = await desk.app.request(`http://localhost/api/tasks/${task.task.id}/attachments`, {
      method: "POST",
      headers: {
        cookie: auth.cookie,
        origin: "http://localhost",
        "x-desk-csrf": auth.csrf,
        "content-type": "multipart/form-data",
      },
      body: "not a boundary",
      duplex: "half",
    } as RequestInit);
    expect(missingBoundary.status).toBe(400);
    const missingBody = await missingBoundary.json();
    expect(missingBody.error.code).not.toBe("storage_unavailable");
    expect(["bad_file", "bad_multipart"]).toContain(missingBody.error.code);

    const before = uploadTemps();
    let sawPart = false;
    const cut = await desk.app.request(partialThenFailUpload(
      `http://localhost/api/tasks/${task.task.id}/attachments`,
      auth,
      () => {
        sawPart = uploadTemps().some((name) => filesIn(path.join(tmpdir(), name)).some((entry) => entry.endsWith(".part")));
        return sawPart;
      },
    ));
    expect(sawPart).toBe(true);
    expect(cut.status).toBeGreaterThanOrEqual(400);
    expect(cut.status).toBeLessThan(500);
    expect(uploadTemps().filter((name) => !before.includes(name))).toEqual([]);

    const tooManyFields = await desk.app.request(fieldUpload(
      `http://localhost/api/tasks/${task.task.id}/attachments`,
      auth,
      MAX_UPLOAD_FIELDS + 1,
    ));
    expect(tooManyFields.status).toBe(400);
    expect((await tooManyFields.json()).error.code).not.toBe("storage_unavailable");
    const url = `http://localhost/api/tasks/${task.task.id}/attachments`;
    const exactParts = await desk.app.request(partsUpload(url, auth, MAX_UPLOAD_PARTS, true));
    expect(exactParts.status).toBe(201);
    const tooManyParts = await desk.app.request(partsUpload(url, auth, MAX_UPLOAD_PARTS + 1, true));
    expect(tooManyParts.status).toBe(400);
    expect((await tooManyParts.json()).error.message).toBe("上传部件太多。");
    const exactField = await desk.app.request(sizedFieldUpload(url, auth, MAX_UPLOAD_FIELD_BYTES));
    expect(exactField.status).toBe(201);
    const overField = await desk.app.request(sizedFieldUpload(url, auth, MAX_UPLOAD_FIELD_BYTES + 1));
    expect(overField.status).toBe(400);
    expect((await overField.json()).error.message).toBe("表单字段太长。");
    const oversized = await desk.app.request(preambleUpload(
      `http://localhost/api/tasks/${task.task.id}/attachments`,
      auth,
      MAX_UPLOAD_BODY_BYTES + 1,
    ));
    expect(oversized.status).toBe(413);
    expect(uploadTemps().filter((name) => !before.includes(name))).toEqual([]);
  }, 60_000);

  it("switches the same database from local to an in-process S3 service", async () => {
    const desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "切换" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "旧文件" })).json();
    const uploaded = await upload(desk, auth, task.task.id, Buffer.from("local-bytes"), "old.txt", "text/plain");
    expect(uploaded.status).toBe(201);
    const oldId = (await uploaded.json()).attachment.id as string;
    const before = JSON.parse(desk.store.settings.getSetting("attachments.storage") ?? "{}") as { backend?: string; since?: string };
    expect(before.backend).toBe("local");
    await desk.close();

    const remote = await openFakeS3("folio");
    const again = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: desk.dataDir, FOLIO_ATTACHMENT_STORAGE: "s3" },
      { opener: () => new FakeSession(), waitTimeoutMs: 30, storage: remote.storage },
    );
    opened.push({ root: desk.root, close: again.close });
    const after = JSON.parse(again.store.settings.getSetting("attachments.storage") ?? "{}") as { backend?: string; since?: string };
    expect(after.backend).toBe("s3");
    expect(after.since).not.toBe(before.since);
    const next = await login(again.app, desk.passphrase);
    const gone = await again.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/${oldId}`,
      authed(next),
    );
    expect(gone.status).toBe(410);
    const deletesBefore = remote.calls.filter((call) => call.method === "DELETE").length;
    const removedOld = await again.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/${oldId}`,
      authed(next, { method: "DELETE" }),
    );
    expect(removedOld.status).toBe(200);
    expect(remote.calls.filter((call) => call.method === "DELETE")).toHaveLength(deletesBefore);
    const fresh = await upload(again, next, task.task.id, Buffer.from("s3-bytes"), "new.txt", "text/plain");
    expect(fresh.status).toBe(201);
    const freshId = (await fresh.json()).attachment.id as string;
    const downloaded = await again.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/${freshId}`,
      authed(next),
    );
    expect(downloaded.status).toBe(200);
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(Buffer.from("s3-bytes"));
  });

  it("commits an attachment deletion before S3 cleanup so closed history cannot shrink later", async () => {
    const cleanupGate = deferred();
    const remote = await openFakeS3("folio", { beforeDelete: cleanupGate.promise });
    const desk = await bootStorage(remote.storage);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "History" })).json();
    const { task } = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "Preserve history" })).json();
    const content = Buffer.from("original bytes");
    const put = (name: string) => upload(desk, auth, task.id, content, name, "text/plain");
    const { attachment: removed } = await (await put("remove-before-close.txt")).json();
    const { attachment: retained } = await (await put("keep-after-close.txt")).json();
    const taskPath = `/api/tasks/${task.id}`;
    const pathFor = (id: string) => `http://localhost${taskPath}/attachments/${id}`;
    const detail = async () => (await desk.app.request(`http://localhost${taskPath}`, authed(auth))).json();
    const deletion = desk.app.request(pathFor(removed.id), authed(auth, { method: "DELETE" }));
    try {
      await until(() => remote.calls.some((call) => call.method === "DELETE"));
      expect(remote.keys()).toHaveLength(2); // S3 has not actually removed anything yet.
      const closed = await postJson(desk, auth, `${taskPath}/close`, { reason: "Vendor shipped it" });
      expect(closed.status).toBe(200);
      expect.soft((await detail()).attachments).toEqual([retained]);
      expect.soft((await desk.app.request(pathFor(removed.id), authed(auth))).status).toBe(404);
      const refused = await desk.app.request(pathFor(retained.id), authed(auth, { method: "DELETE" }));
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: "task_closed" } });
    } finally {
      cleanupGate.resolve();
    }
    expect((await deletion).status).toBe(200);
    await until(() => remote.keys().length === 1);
    expect((await detail()).attachments).toEqual([retained]);
    const download = await desk.app.request(pathFor(retained.id), authed(auth));
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer())).toEqual(content);
  });

  it("rejects new uploads on closed tasks and compensates an upload whose S3 acknowledgement arrives after close", async () => {
    const putGate = deferred();
    const remote = await openFakeS3("folio", { beforePutResponse: putGate.promise });
    const desk = await bootStorage(remote.storage);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "History" })).json();
    const { task } = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "Closed during upload" })).json();
    const put = (name: string) => upload(desk, auth, task.id, Buffer.from("not history yet"), name, "text/plain");
    const uploadInFlight = put("before-close.txt");
    try {
      await until(() => remote.keys().length === 1);
      expect(desk.store.collaboration.listAttachments(task.id)).toEqual([]);
      const closed = await postJson(desk, auth, `/api/tasks/${task.id}/close`, { reason: "Not needed" });
      expect(closed.status).toBe(200);
    } finally {
      putGate.resolve();
    }
    for (const result of [await uploadInFlight, await put("after-close.txt")]) {
      expect.soft(result.status).toBe(409);
      expect.soft(await result.json()).toMatchObject({ error: { code: "task_closed" } });
    }
    expect.soft(desk.store.collaboration.listAttachments(task.id)).toEqual([]);
    expect.soft(remote.keys()).toEqual([]);
    expect(remote.calls.filter(({ method }) => method === "PUT")).toHaveLength(1);
  });

  it("queues an object delete that failed and finishes it when drain runs again", async () => {
    const root = scratch();
    const inner = new LocalAttachmentStorage(root);
    let failDelete = true;
    const seen: string[] = [];
    const storage: AttachmentStorage = {
      backend: "local",
      objectKey: (taskId, attId) => inner.objectKey(taskId, attId),
      put: (key, file, size, mime) => inner.put(key, file, size, mime),
      get: (key) => inner.get(key),
      async delete(key) {
        seen.push(key);
        if (failDelete) throw new Error("EIO");
        await inner.delete(key);
      },
    };
    const desk = await bootStorage(storage);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "队列" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "待清" })).json();
    const uploaded = await upload(desk, auth, task.task.id, Buffer.from("keep-me"), "keep.txt", "text/plain");
    expect(uploaded.status).toBe(201);
    const id = (await uploaded.json()).attachment.id as string;
    const key = desk.store.collaboration.getAttachment(id)?.storage_key ?? "";
    const file = path.join(root, "attachments", ...key.split("/"));
    desk.store.collaboration.insertAttachment({
      id: "att_other_backend",
      task_id: task.task.id,
      stage_run_id: null,
      filename: "other.bin",
      mime_type: "application/octet-stream",
      size_bytes: 1,
      sha256: "abc",
      storage_backend: "s3",
      storage_key: "foreign/backend/key",
      uploaded_by_type: "human",
      uploaded_by_name: "负责人",
      created_at: new Date().toISOString(),
    });
    const removed = await desk.app.request(`http://localhost/api/tasks/${task.task.id}`, authed(auth, { method: "DELETE" }));
    expect(removed.status).toBe(200);
    await until(() => seen.length === 1);
    expect(statSync(file).isFile()).toBe(true);
    expect(seen).toEqual([key]);
    const pending = desk.store.db.prepare("SELECT storage_backend, storage_key, attempts FROM pending_attachment_deletes ORDER BY storage_key").all() as Array<{
      storage_backend: string;
      storage_key: string;
      attempts: number;
    }>;
    expect(pending).toContainEqual({ storage_backend: "local", storage_key: key, attempts: 1 });
    expect(pending).toContainEqual({ storage_backend: "s3", storage_key: "foreign/backend/key", attempts: 0 });
    failDelete = false;
    await drainPendingAttachmentDeletes(desk.store.collaboration, storage);
    expect(() => statSync(file)).toThrow();
    const left = desk.store.db.prepare("SELECT storage_backend, storage_key FROM pending_attachment_deletes").all();
    expect(left).toEqual([{ storage_backend: "s3", storage_key: "foreign/backend/key" }]);
    expect(seen.filter((item) => item === "foreign/backend/key")).toEqual([]);
  });

  it("returns 502 and never stores the object when the temp file cannot be written", async () => {
    const root = scratch();
    const inner = new LocalAttachmentStorage(root);
    let puts = 0;
    const desk = await bootStorage({
      backend: "local",
      objectKey: (taskId, attId) => inner.objectKey(taskId, attId),
      async put(key, file, size, mime) {
        puts += 1;
        return inner.put(key, file, size, mime);
      },
      get: (key) => inner.get(key),
      delete: (key) => inner.delete(key),
    });
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "写盘" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "失败" })).json();
    const before = uploadTemps();
    const missing = path.join(tmpdir(), `folio-missing-upload-${process.pid}-${Date.now()}`);
    setStreamingUploadTempRoot(missing);
    try {
      const failed = await upload(desk, auth, task.task.id, Buffer.from("hello"), "hello.txt", "text/plain");
      expect(failed.status).toBe(502);
      await expect(parseStreamingUpload(rawFileUpload(
        "http://localhost/upload",
        auth,
        "hello.txt",
        Buffer.from("hello"),
      ))).rejects.toThrow(/附件没有写完/);
    } finally {
      setStreamingUploadTempRoot(null);
    }
    expect(puts).toBe(0);
    expect(uploadTemps().filter((name) => !before.includes(name))).toEqual([]);
    expect(() => statSync(missing)).toThrow();
    expect(() => statSync(path.join(missing, "body.part"))).toThrow();
  });

  it("returns 200 for an attachment-free delete while an older key's retry is still hung", async () => {
    const root = scratch();
    const inner = new LocalAttachmentStorage(root);
    let targetKey = "";
    let failuresLeft = 1;
    let releaseHang = () => {};
    const hang = new Promise<void>((resolve) => {
      releaseHang = resolve;
    });
    let entered = false;
    const storage: AttachmentStorage = {
      backend: "local",
      objectKey: (taskId, attId) => inner.objectKey(taskId, attId),
      put: (key, file, size, mime) => inner.put(key, file, size, mime),
      get: (key) => inner.get(key),
      async delete(key) {
        if (key !== targetKey) {
          await inner.delete(key);
          return;
        }
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error("EIO");
        }
        entered = true;
        await hang;
        await inner.delete(key);
      },
    };
    const desk = await bootStorage(storage);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "不阻塞" })).json();
    const blocked = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "旧附件" })).json();
    const fresh = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "空任务" })).json();
    const uploaded = await upload(desk, auth, blocked.task.id, Buffer.from("old-bytes"), "old.txt", "text/plain");
    expect(uploaded.status).toBe(201);
    const id = (await uploaded.json()).attachment.id as string;
    targetKey = desk.store.collaboration.getAttachment(id)?.storage_key ?? "";
    const file = path.join(root, "attachments", ...targetKey.split("/"));
    try {
      const removedOld = await desk.app.request(`http://localhost/api/tasks/${blocked.task.id}`, authed(auth, { method: "DELETE" }));
      expect(removedOld.status).toBe(200);
      await until(() => {
        const row = desk.store.db.prepare(
          "SELECT attempts FROM pending_attachment_deletes WHERE storage_key = ?",
        ).get(targetKey) as { attempts: number } | undefined;
        return row?.attempts === 1;
      });
      await until(() => entered);
      expect(statSync(file).isFile()).toBe(true);
      // Deadline: awaiting the hung historical delete would never return.
      let rejectBlocked: (error: Error) => void = () => {};
      const blockedDelete = new Promise<Response>((_resolve, reject) => {
        rejectBlocked = reject;
      });
      const deadline = setTimeout(() => rejectBlocked(new Error("delete blocked by pending drain")), 1000);
      let removedFresh: Response;
      try {
        removedFresh = await Promise.race([
          desk.app.request(`http://localhost/api/tasks/${fresh.task.id}`, authed(auth, { method: "DELETE" })),
          blockedDelete,
        ]);
      } finally {
        clearTimeout(deadline);
      }
      expect(removedFresh.status).toBe(200);
      expect(desk.store.tasks.getTask(fresh.task.id)).toBeNull();
    } finally {
      releaseHang();
    }
    await until(() => {
      const row = desk.store.db.prepare(
        "SELECT COUNT(*) AS n FROM pending_attachment_deletes WHERE storage_key = ?",
      ).get(targetKey) as { n: number };
      return row.n === 0;
    });
    expect(() => statSync(file)).toThrow();
  });

  it("does not call the active backend when an attachment from another backend is deleted on its own", async () => {
    const root = scratch();
    const inner = new LocalAttachmentStorage(root);
    let deletes = 0;
    const desk = await bootStorage({
      backend: "local",
      objectKey: (taskId, attId) => inner.objectKey(taskId, attId),
      put: (key, file, size, mime) => inner.put(key, file, size, mime),
      get: (key) => inner.get(key),
      async delete(key) {
        deletes += 1;
        await inner.delete(key);
      },
    });
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "异后端" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "单独删" })).json();
    desk.store.collaboration.insertAttachment({
      id: "att_foreign_only",
      task_id: task.task.id,
      stage_run_id: null,
      filename: "foreign.bin",
      mime_type: "application/octet-stream",
      size_bytes: 1,
      sha256: "abc",
      storage_backend: "s3",
      storage_key: "foreign/only/key",
      uploaded_by_type: "human",
      uploaded_by_name: "负责人",
      created_at: new Date().toISOString(),
    });
    const removed = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/attachments/att_foreign_only`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removed.status).toBe(200);
    expect(deletes).toBe(0);
  });

  it("keeps a pending delete when compensation itself fails after the row insert fails", async () => {
    const root = scratch();
    const inner = new LocalAttachmentStorage(root);
    const storage: AttachmentStorage = {
      backend: "local",
      objectKey: (taskId, attId) => inner.objectKey(taskId, attId),
      put: (key, file, size, mime) => inner.put(key, file, size, mime),
      get: (key) => inner.get(key),
      async delete() {
        throw new Error("EIO");
      },
    };
    const desk = await bootStorage(storage);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "补偿" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "插库失败" })).json();
    desk.store.collaboration.insertAttachment = () => {
      throw new Error("insert failed");
    };
    const failed = await upload(desk, auth, task.task.id, Buffer.from("orphan"), "orphan.txt", "text/plain");
    expect(failed.status).toBe(500);
    const pending = desk.store.db.prepare("SELECT storage_backend, storage_key FROM pending_attachment_deletes").all() as Array<{
      storage_backend: string;
      storage_key: string;
    }>;
    expect(pending).toHaveLength(1);
    expect(pending[0]?.storage_backend).toBe("local");
    const key = pending[0]?.storage_key ?? "";
    expect(statSync(path.join(root, "attachments", ...key.split("/"))).isFile()).toBe(true);
    storage.delete = (objectKey) => inner.delete(objectKey);
    await drainPendingAttachmentDeletes(desk.store.collaboration, storage);
    expect(desk.store.db.prepare("SELECT COUNT(*) AS n FROM pending_attachment_deletes").get()).toEqual({ n: 0 });
    expect(() => statSync(path.join(root, "attachments", ...key.split("/")))).toThrow();
  });

  it("retries past a full batch of failing deletes instead of starving later keys", async () => {
    const deleted: string[] = [];
    const storage: AttachmentStorage = {
      backend: "local",
      objectKey: (taskId, attId) => `${taskId}/${attId}`,
      async put() {
        return { size: 0, sha256: "abc" };
      },
      async get() {
        return null;
      },
      async delete(key) {
        if (key.startsWith("stuck/")) throw new Error("EIO");
        deleted.push(key);
      },
    };
    const desk = await bootStorage(storage);
    const insert = desk.store.db.prepare(
      `INSERT INTO pending_attachment_deletes(
        id, storage_backend, storage_key, attempts, last_error, created_at, updated_at
      ) VALUES (?, 'local', ?, 0, NULL, ?, ?)`,
    );
    for (let index = 0; index < 35; index += 1) {
      const key = index < 32 ? `stuck/${String(index).padStart(2, "0")}` : `ok/${String(index).padStart(2, "0")}`;
      const stamp = `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`;
      insert.run(`pad_${String(index).padStart(2, "0")}`, key, stamp, stamp);
    }
    await drainPendingAttachmentDeletes(desk.store.collaboration, storage);
    await until(() => deleted.length === 3);
    expect(deleted.slice().sort()).toEqual(["ok/32", "ok/33", "ok/34"]);
    const left = desk.store.db.prepare(
      "SELECT storage_key, attempts FROM pending_attachment_deletes ORDER BY storage_key",
    ).all() as Array<{ storage_key: string; attempts: number }>;
    expect(left).toHaveLength(32);
    expect(left.every((row) => row.storage_key.startsWith("stuck/") && row.attempts >= 1)).toBe(true);
  });

  it("times out a hung delete and continues with the next key", async () => {
    const deleted: string[] = [];
    const storage: AttachmentStorage = {
      backend: "local",
      objectKey: (taskId, attId) => `${taskId}/${attId}`,
      async put() {
        return { size: 0, sha256: "abc" };
      },
      async get() {
        return null;
      },
      async delete(key) {
        if (key === "hang") return new Promise(() => undefined);
        deleted.push(key);
      },
    };
    const desk = await bootStorage(storage);
    const insert = desk.store.db.prepare(
      `INSERT INTO pending_attachment_deletes(
        id, storage_backend, storage_key, attempts, last_error, created_at, updated_at
      ) VALUES (?, 'local', ?, 0, NULL, ?, ?)`,
    );
    insert.run("pad_hang", "hang", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    insert.run("pad_ok", "ok", "2026-01-01T00:00:01.000Z", "2026-01-01T00:00:01.000Z");
    await drainPendingAttachmentDeletes(desk.store.collaboration, storage, { deleteTimeoutMs: 30 });
    expect(deleted).toEqual(["ok"]);
    const hang = desk.store.db.prepare("SELECT attempts FROM pending_attachment_deletes WHERE storage_key = 'hang'").get() as { attempts: number };
    expect(hang.attempts).toBeGreaterThanOrEqual(1);
    expect(desk.store.collaboration.listPendingAttachmentDeletes("local", 1)).toHaveLength(1);
  });

  it("cleans the temp upload after a real socket aborts mid-body and stays healthy", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await postJson(desk, auth, "/api/projects", { name: "断连" })).json();
    const task = await (await postJson(desk, auth, "/api/tasks", { projectId: project.project.id, title: "半包" })).json();
    const server = createServer(getRequestListener(desk.app.fetch));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    const before = new Set(uploadTemps());
    const boundary = "----folioSocket";
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cut.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    );
    const partial = Buffer.concat([head, Buffer.from("hello-partial-bytes")]);
    const header = Buffer.from(
      `POST /api/tasks/${task.task.id}/attachments HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${address.port}\r\n` +
        `Origin: http://127.0.0.1:${address.port}\r\n` +
        `Cookie: ${auth.cookie}\r\n` +
        `X-Desk-CSRF: ${auth.csrf}\r\n` +
        `Content-Type: multipart/form-data; boundary=${boundary}\r\n` +
        `Content-Length: ${partial.length + 1_000_000}\r\n` +
        `Connection: keep-alive\r\n\r\n`,
    );
    const socket = connect(address.port, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("error", reject);
        socket.once("connect", () => resolve());
      });
      socket.write(Buffer.concat([header, partial]));
      const deadline = Date.now() + 4000;
      let landed = false;
      while (Date.now() < deadline) {
        landed = uploadTemps().some((name) => !before.has(name) && filesIn(path.join(tmpdir(), name)).some((entry) => entry.endsWith(".part")));
        if (landed) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(landed).toBe(true);
      socket.destroy();
      const cleaned = Date.now() + 4000;
      while (Date.now() < cleaned) {
        if (uploadTemps().every((name) => before.has(name))) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(uploadTemps().filter((name) => !before.has(name))).toEqual([]);
      expect(desk.store.collaboration.listAttachments(task.task.id)).toEqual([]);
      expect(filesIn(path.join(desk.root, "desk", "attachments")).filter((name) => !name.endsWith(".part"))).toEqual([]);
      const health = await fetch(`http://127.0.0.1:${address.port}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ ok: true });
      const me = await fetch(`http://127.0.0.1:${address.port}/api/auth/me`, { headers: { cookie: auth.cookie } });
      expect(me.status).toBe(200);
    } finally {
      socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "folio-att-"));
  roots.push(dir);
  return dir;
}

function writeTemp(dir: string, body: Buffer): string {
  const file = path.join(dir, "source.bin");
  writeFileSync(file, body);
  return file;
}

function filesIn(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true }).map((entry) => String(entry));
  } catch {
    return [];
  }
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const piece of stream) chunks.push(Buffer.isBuffer(piece) ? piece : Buffer.from(piece));
  return Buffer.concat(chunks);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

type S3Gates = { beforeDelete?: Promise<void>; beforePutResponse?: Promise<void> };

async function openFakeS3(prefix: string, gates: S3Gates = {}): Promise<{
  storage: S3AttachmentStorage;
  keys: () => string[];
  calls: S3Call[];
}> {
  const objects = new Map<string, Buffer>();
  const calls: S3Call[] = [];
  const server = createServer((req, res) => handleS3(req, res, objects, calls, gates));
  const port = await listen(server);
  closers.push(() => closeServer(server));
  const storage = new S3AttachmentStorage({
    bucket: "folio-attachments",
    region: "us-east-1",
    endpoint: `http://127.0.0.1:${port}`,
    forcePathStyle: true,
    prefix,
    accessKeyId: "test-access-key",
    secretAccessKey: SECRET,
  });
  return { storage, keys: () => [...objects.keys()].sort(), calls };
}

function handleS3(req: IncomingMessage, res: ServerResponse, objects: Map<string, Buffer>, calls: S3Call[], gates: S3Gates): void {
  if (req.headers.expect === "100-continue") res.writeContinue();
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const parts = decodeURIComponent(url.pathname).split("/").filter((part) => part.length > 0);
  const key = parts.slice(1).join("/");
  if (req.method === "PUT") {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      calls.push({ method: "PUT", key, length: body.length, headers: req.headers });
      objects.set(key, body);
      const reply = () => { res.writeHead(200, { etag: '"test"' }).end(); };
      if (gates.beforePutResponse) void gates.beforePutResponse.then(reply);
      else reply();
    });
    return;
  }
  if (req.method === "HEAD" || req.method === "GET") {
    const body = objects.get(key);
    calls.push({ method: req.method, key, length: body?.length ?? 0, headers: req.headers });
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-length": String(body.length), etag: '"test"' });
    if (req.method === "HEAD") res.end();
    else res.end(body);
    return;
  }
  if (req.method === "DELETE") {
    calls.push({ method: "DELETE", key, length: 0, headers: req.headers });
    const remove = () => {
      objects.delete(key);
      res.writeHead(204).end();
    };
    if (gates.beforeDelete) void gates.beforeDelete.then(remove);
    else remove();
    return;
  }
  res.writeHead(405).end();
}

type S3Call = { method: string; key: string; length: number; headers: IncomingMessage["headers"] };

function headerText(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.join(",");
  return value ?? "";
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("missing port"));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function postJson(
  desk: { app: { request: (input: string, init?: RequestInit) => Promise<Response> | Response } },
  auth: { cookie: string; csrf: string },
  pathname: string,
  body: unknown,
): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, { method: "POST", body: JSON.stringify(body) }));
}

async function upload(
  desk: { app: { request: (input: string, init?: RequestInit) => Promise<Response> | Response } },
  auth: { cookie: string; csrf: string },
  taskId: string,
  body: Buffer,
  filename: string,
  mime: string,
): Promise<Response> {
  const form = new FormData();
  const bytes = new Uint8Array(body.byteLength);
  bytes.set(body);
  form.set("file", new File([bytes], filename, { type: mime }));
  const headers = new Headers();
  headers.set("cookie", auth.cookie);
  headers.set("origin", "http://localhost");
  headers.set("x-desk-csrf", auth.csrf);
  return desk.app.request(`http://localhost/api/tasks/${taskId}/attachments`, {
    method: "POST",
    headers,
    body: form,
  });
}

function uploadTemps(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith("folio-upload-"));
}

function dispositionFilename(header: string | null): string {
  const match = header?.match(/filename="([^"]*)"/);
  return match?.[1] ?? "";
}

function multipartUpload(
  url: string,
  auth: { cookie: string; csrf: string },
  byteLength: number,
  filename: string,
  extraHeaders?: Record<string, string>,
): Request {
  const boundary = "----folioLimit";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  let sentHead = false;
  let sent = 0;
  let sentTail = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sentHead) {
        sentHead = true;
        controller.enqueue(head);
        return;
      }
      if (sent < byteLength) {
        const size = Math.min(64 * 1024, byteLength - sent);
        controller.enqueue(Buffer.alloc(size, 0x61));
        sent += size;
        return;
      }
      if (!sentTail) {
        sentTail = true;
        controller.enqueue(tail);
        controller.close();
      }
    },
  });
  return streamRequest(url, auth, boundary, stream, extraHeaders);
}

function abortedUpload(url: string, auth: { cookie: string; csrf: string }): Request {
  const boundary = "----folioAbort";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cut.bin"\r\nContent-Type: application/octet-stream\r\n\r\nhello`,
  );
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(head);
      controller.error(new Error("client aborted"));
    },
  });
  return streamRequest(url, auth, boundary, stream);
}

function partialThenFailUpload(
  url: string,
  auth: { cookie: string; csrf: string },
  partLanded: () => boolean,
): Request {
  const boundary = "----folioCut";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cut.bin"\r\nContent-Type: application/octet-stream\r\n\r\nhello-part`,
  );
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(head);
        return;
      }
      // Real disk create of body.part; fake timers would not let the parser write it.
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !partLanded()) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      controller.error(new Error("client aborted after part"));
    },
  });
  return streamRequest(url, auth, boundary, stream);
}

function fieldUpload(url: string, auth: { cookie: string; csrf: string }, fields: number): Request {
  const boundary = "----folioFields";
  const chunks: Buffer[] = [];
  for (let index = 0; index < fields; index += 1) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="f${index}"\r\n\r\nx\r\n`));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return streamRequest(url, auth, boundary, new Blob([Buffer.concat(chunks)]).stream());
}

function partsUpload(
  url: string,
  auth: { cookie: string; csrf: string },
  parts: number,
  withFile: boolean,
): Request {
  const boundary = "----folioParts";
  const chunks: Buffer[] = [];
  const noise = parts - (withFile ? 1 : 0);
  for (let index = 0; index < noise; index += 1) {
    chunks.push(Buffer.from(`--${boundary}\r\nX-Folio-Part: ${index}\r\n\r\nx\r\n`));
  }
  if (withFile) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="ok.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n`,
    ));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return streamRequest(url, auth, boundary, new Blob([Buffer.concat(chunks)]).stream());
}

function sizedFieldUpload(url: string, auth: { cookie: string; csrf: string }, fieldBytes: number): Request {
  const boundary = "----folioFieldSize";
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\n`),
    Buffer.alloc(fieldBytes, 0x61),
    Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nok\r\n--${boundary}--\r\n`),
  ]);
  return streamRequest(url, auth, boundary, new Blob([payload]).stream());
}

async function until(ready: () => boolean): Promise<void> {
  // Platform clock: drain backoff is a real timer, and fake timers skip the disk write the upload tests wait on.
  const deadline = Date.now() + 4000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for attachment delete drain");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function preambleUpload(url: string, auth: { cookie: string; csrf: string }, preambleBytes: number): Request {
  const boundary = "----folioPreamble";
  let sent = 0;
  let sentTail = false;
  const tail = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.bin"\r\nContent-Type: application/octet-stream\r\n\r\nx\r\n--${boundary}--\r\n`,
  );
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent < preambleBytes) {
        const size = Math.min(64 * 1024, preambleBytes - sent);
        controller.enqueue(Buffer.alloc(size, 0x20));
        sent += size;
        return;
      }
      if (!sentTail) {
        sentTail = true;
        controller.enqueue(tail);
        controller.close();
      }
    },
  });
  return streamRequest(url, auth, boundary, stream);
}

function rawFileUpload(
  url: string,
  auth: { cookie: string; csrf: string },
  filename: string,
  body: Buffer,
): Request {
  const boundary = "----folioRaw";
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n`),
    body,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return streamRequest(url, auth, boundary, new Blob([payload]).stream());
}

function streamRequest(
  url: string,
  auth: { cookie: string; csrf: string },
  boundary: string,
  body: ReadableStream<Uint8Array>,
  extraHeaders?: Record<string, string>,
): Request {
  const headers = new Headers();
  headers.set("cookie", auth.cookie);
  headers.set("origin", "http://localhost");
  headers.set("x-desk-csrf", auth.csrf);
  headers.set("content-type", `multipart/form-data; boundary=${boundary}`);
  for (const [key, value] of Object.entries(extraHeaders ?? {})) headers.set(key, value);
  return new Request(url, { method: "POST", headers, body, duplex: "half" } as RequestInit);
}

async function bootStorage(storage: AttachmentStorage) {
  const root = mkdtempSync(path.join(tmpdir(), "folio-desk-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir },
    { opener: () => new FakeSession(), waitTimeoutMs: 30, storage },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

