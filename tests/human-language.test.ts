import { afterEach, expect, it } from "vitest";
import type { OpenedDesk } from "../server/open.js";
import { authed, boot, cleanup, login } from "./helpers.js";

let desk: (OpenedDesk & { root: string }) | undefined;
afterEach(async () => {
  if (!desk) return;
  await desk.close();
  await cleanup(desk.root);
  desk = undefined;
});

it("localizes login errors only from the Folio language header", async () => {
  const { app } = desk = await boot();
  for (const [language, message, hint] of [
    ["", "口令不对。", "口令写在数据目录的 owner-passphrase.txt，只放在本机。"],
    ["en-US", "口令不对。", "口令写在数据目录的 owner-passphrase.txt，只放在本机。"],
    ["en", "Incorrect passphrase.", "The passphrase is in owner-passphrase.txt in the data directory, on this machine only."],
  ]) {
    const response = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost", "accept-language": "en", "x-folio-language": language },
      body: JSON.stringify({ passphrase: "incorrect" }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "bad_passphrase", message, hint } });
  }
});

it("localizes task validation and preserves status and code", async () => {
  const opened = await boot();
  desk = opened;
  const { app, passphrase } = opened;
  const auth = await login(app, passphrase);
  const created = await app.request("http://localhost/api/projects", authed(auth, { method: "POST", body: JSON.stringify({ name: "混合 Project" }) }));
  const { project } = await created.json() as { project: { id: string } };
  for (const [language, message] of [["zh-CN", "标题不能为空。"], ["en", "Title cannot be empty."]]) {
    const response = await app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST", headers: { "x-folio-language": language }, body: JSON.stringify({ projectId: project.id, title: "" }),
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "bad_field", message } });
  }
});
