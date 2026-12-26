// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { Templates } from "../client/src/views/templates.js";
import { newId } from "../server/crypto.js";
import type { OpenedFolio } from "../server/open.js";
import { boot, cleanup } from "./helpers.js";

type Call = { method: string; path: string; body: { name?: string } | null };

const opened: Array<OpenedFolio & { root: string }> = [];
let view: Root | null = null;
const browserRequest = globalThis.Request;

// happy-dom's Request drops cookie and origin. The real API still reads them, so put them back.
function installSessionRequest() {
  globalThis.Request = class SessionRequest extends browserRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, init);
      if (!init?.headers) return;
      new Headers(init.headers).forEach((value, key) => {
        if (this.headers.get(key) == null) this.headers.set(key, value);
      });
    }
  };
}

beforeEach(installSessionRequest);
afterEach(async () => {
  api.csrf = null;
  globalThis.Request = browserRequest;
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("template create draft", () => {
  async function chooseDraftLanguage(language: "en" | "zh-CN") {
    const picker = document.querySelector(".language-select") as HTMLSelectElement;
    await act(async () => {
      picker.value = language;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  it("discards an unsaved draft without a write and confirms before deleting a saved template", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = sessionFor(desk);
    const deletes: string[] = [];
    globalThis.fetch = window.fetch = (input, init) => {
      if (init?.method === "DELETE") deletes.push(String(input));
      return forward(desk, auth, String(input), init?.method ?? "GET", init);
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    await act(async () => view?.render(createElement(Templates, { connections: [] })));
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    try {
      expect(button("一键生成标准研发 5 阶段")).toBeDefined();
      expect(host.textContent).toContain("选择或新建一个模板");
      expect(host.textContent).not.toMatch(/阶段按顺序执行|429 时|标准研发流程是需求澄清/);
      await act(async () => button("新建模板").click());
      expect(host.textContent).not.toContain("删除模板");
      await act(async () => button("放弃草稿").click());
      expect(confirm).not.toHaveBeenCalled();
      expect(host.querySelector("form")).toBeNull();
      expect(deletes).toEqual([]);

      await act(async () => button("新建模板").click());
      await act(async () => {
        setControl("模板名称", "待删除模板");
        setControl("阶段名称", "人工处理");
        setControl("阶段类型", "human_only");
      });
      await act(async () => button("创建模板").click());
      const template = desk.store.templates.listWorkflowTemplates().find(({ name }) => name === "待删除模板");
      expect(template).toBeDefined();
      expect(host.querySelector(".page-head p")).toBeNull();
      await act(async () => button("编辑模板").click());
      expect(host.textContent).not.toContain("放弃草稿");
      await act(async () => button("删除模板").click());
      expect(confirm).not.toHaveBeenCalled();
      expect(dialog().textContent).toContain("待删除模板");
      expect(dialog().textContent).toContain("没有项目、事件源或任务引用此模板");
      expect(deletes).toEqual([]);
      await act(async () => dialogButton("取消").click());
      expect(dialogOrNull()).toBeNull();
      expect(desk.store.templates.getWorkflowTemplate(template!.id)).toBeTruthy();
      await act(async () => button("删除模板").click());
      await act(async () => dialogButton("确认删除").click());
      expect(deletes).toEqual([`/api/templates/${template?.id}`]);
      expect(desk.store.templates.listWorkflowTemplates()).not.toContainEqual(expect.objectContaining({ id: template?.id }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("previews references from the view and reports a failed preview without pretending there are none", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = sessionFor(desk);
    const changed = vi.fn();
    const notices: unknown[] = [];
    const hear = (event: Event) => notices.push((event as CustomEvent).detail);
    window.addEventListener("folio:feedback", hear);
    let failReferences = true;
    globalThis.fetch = window.fetch = (input, init) => {
      const path = String(input);
      if (failReferences && path.includes("/references")) {
        return Promise.resolve(new Response(JSON.stringify({ error: { message: "引用暂时读不到" } }), { status: 500, headers: { "content-type": "application/json" } }));
      }
      return forward(desk, auth, path, init?.method ?? "GET", init);
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    await act(async () => view?.render(createElement(Templates, { connections: [], onChanged: changed })));
    await act(async () => button("新建模板").click());
    await act(async () => {
      setControl("模板名称", "查看态模板");
      setControl("阶段名称", "人工处理");
      setControl("阶段类型", "human_only");
    });
    await act(async () => button("创建模板").click());
    const template = desk.store.templates.listWorkflowTemplates().find(({ name }) => name === "查看态模板");
    expect(template).toBeDefined();
    changed.mockClear();
    const now = new Date().toISOString();
    desk.store.tasks.insertProject({ id: "prj_view", name: "会被清空的项目", summary: "", default_template_id: template!.id, created_at: now, updated_at: now });
    expect(host.textContent).toContain("删除模板");
    await act(async () => button("删除模板").click());
    expect(dialog().textContent).toContain("读取引用失败");
    expect(dialog().textContent).not.toContain("没有项目、事件源或任务引用此模板");
    expect(dialogButton("确认删除").disabled).toBe(true);
    failReferences = false;
    await act(async () => dialogButton("重试").click());
    expect(dialog().textContent).toContain("会被清空的项目");
    expect(dialog().textContent).toContain("将清空项目");
    await act(async () => dialogButton("取消").click());
    expect(desk.store.templates.getWorkflowTemplate(template!.id)).toBeTruthy();
    expect(changed).not.toHaveBeenCalled();
    await act(async () => button("删除模板").click());
    await act(async () => dialogButton("确认删除").click());
    expect(desk.store.templates.getWorkflowTemplate(template!.id)).toBeNull();
    expect(changed).toHaveBeenCalledOnce();
    expect(JSON.stringify(notices)).toContain("模板已删除");
    expect(host.textContent).not.toContain("查看态模板");
    window.removeEventListener("folio:feedback", hear);
  });

  it("saves both archive policies independently and keeps them in a copied draft", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = sessionFor(desk);
    api.csrf = auth.csrf;
    globalThis.fetch = window.fetch = (input, init) => forward(desk, auth, String(input), init?.method ?? "GET", init);
    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    await act(async () => { view?.render(createElement(LanguageProvider, null, createElement(LanguageSelect), createElement(Templates, { connections: [] }))); });
    await act(async () => { button("新建模板").click(); });
    const checkbox = (name: string) => {
      const label = [...host.querySelectorAll("label")].find((item) => item.querySelector("span")?.textContent === name);
      const input = label?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!input) throw new Error(`missing checkbox ${name}`);
      return input;
    };
    const agent = () => checkbox("阶段交付后自动归档 Agent");
    const workspace = () => checkbox("完成或关闭后自动归档 Workspace");
    const reuse = () => checkbox("优先复用同阶段 Agent");
    const hint = (input: HTMLInputElement) => document.getElementById(input.getAttribute("aria-describedby") ?? "");
    const hintText = (input: HTMLInputElement) => hint(input)?.textContent;
    const expectRuleLink = async (input: HTMLInputElement, doc: string, anchor: string) => {
      const link = hint(input)?.querySelector("a");
      expect(link?.getAttribute("href")).toBe(`https://github.com/AchanYao/folio/blob/main/docs/${doc}#${anchor}`);
      expect(link?.target).toBe("_blank");
      expect(link?.rel.split(/\s+/)).toEqual(expect.arrayContaining(["noopener", "noreferrer"]));
      expect(link?.closest("label")).toBeNull();
      link?.addEventListener("click", (event) => event.preventDefault());
      await act(async () => { link?.click(); });
      expect(input.checked).toBe(true);
    };
    const expectDefaultEditor = () => {
      for (const input of [agent(), workspace()]) {
        expect(input.checked).toBe(false);
        expect(input.hasAttribute("aria-describedby")).toBe(false);
      }
      expect(reuse().checked).toBe(true);
      expect(hintText(reuse())).toMatch(/重入同阶段.*续用.*新建.*断联.*不新建/);
      expect(hintText(reuse())).not.toMatch(/待批权限|已归档 Agent 不复用/);
      expect(host.textContent).not.toMatch(/阶段按顺序执行|选填|默认勾选|不重试|核对共用|状态未知时不新建/);
      expect(host.querySelectorAll('form a[href$="#auto-archive"]')).toHaveLength(0);
      expect(host.querySelectorAll('form a[href$="#reuse-stage-agent"]')).toHaveLength(1);
    };
    const expectAllUnchecked = () => {
      for (const input of [agent(), workspace(), reuse()]) {
        expect(input.checked).toBe(false);
        expect(input.hasAttribute("aria-describedby")).toBe(false);
      }
      expect(host.querySelectorAll('form a[href$="#auto-archive"], form a[href$="#reuse-stage-agent"]')).toHaveLength(0);
    };
    expectDefaultEditor();
    await expectRuleLink(reuse(), "workflow-templates.zh-CN.md", "reuse-stage-agent");
    await act(async () => { reuse().click(); });
    expectAllUnchecked();
    await act(async () => { reuse().click(); });
    expectDefaultEditor();
    await act(async () => { agent().click(); });
    expect(hintText(agent())).toMatch(/交付后归档.*本次.*Agent.*不重试/);
    expect(hintText(agent())).not.toContain("Workspace 复用");
    expect(hintText(reuse())).toContain("已归档 Agent 不复用");
    await expectRuleLink(agent(), "workflow-templates.zh-CN.md", "auto-archive");
    await act(async () => { workspace().click(); });
    expect(hintText(workspace())).toMatch(/正常完成或直接关闭.*专属 Workspace.*Agent.*终端.*移除受管 worktree.*不重试.*Paseo 恢复/);
    expect(hintText(workspace())).toMatch(/仅正常完成.*末段 Agent.*归档未确认.*跳过/);
    await expectRuleLink(workspace(), "workflow-templates.zh-CN.md", "auto-archive");
    await chooseDraftLanguage("en");
    const enAgent = checkbox("Archive Agent after stage delivery");
    const enWorkspace = checkbox("Archive Workspace on completion or closure");
    const enReuse = checkbox("Prefer reusing the stage Agent");
    expect(hintText(enAgent)).toMatch(/archives.*Agent.*delivery.*no retr/i);
    expect(hintText(enWorkspace)).toMatch(/removes.*worktree.*restore.*Paseo.*reuse/i);
    await expectRuleLink(enAgent, "workflow-templates.md", "auto-archive");
    await expectRuleLink(enWorkspace, "workflow-templates.md", "auto-archive");
    await expectRuleLink(enReuse, "workflow-templates.md", "reuse-stage-agent");
    await chooseDraftLanguage("zh-CN");
    await act(async () => { agent().click(); });
    expect(agent().hasAttribute("aria-describedby")).toBe(false);
    expect(host.textContent).not.toContain("归档本次 Agent");
    expect(hintText(workspace())).toContain("不重试");
    expect(hintText(workspace())).not.toContain("末段 Agent");
    expect(hintText(reuse())).not.toContain("已归档 Agent 不复用");
    await act(async () => { workspace().click(); reuse().click(); });
    expectAllUnchecked();
    await act(async () => {
      setControl("模板名称", "归档设置");
      setControl("阶段名称", "人工处理");
      setControl("阶段类型", "human_only");
      agent().click();
      reuse().click();
    });
    await act(async () => { button("创建模板").click(); });
    expect(host.textContent).toContain("阶段交付后自动归档 Agent");
    expect(host.textContent).toContain("优先复用同阶段 Agent");
    expect(host.textContent).not.toContain("完成或关闭后自动归档 Workspace");
    expect(desk.store.templates.listWorkflowTemplates()).toMatchObject([
      { archive_agent_on_stage_deliver: 1, archive_workspace_on_workflow_complete: 0, reuse_stage_agent: 1 },
    ]);
    await act(async () => { button("编辑模板").click(); });
    expect([agent().checked, workspace().checked]).toEqual([true, false]);
    await act(async () => { agent().click(); workspace().click(); });
    await act(async () => { button("保存模板").click(); });
    expect(host.textContent).toContain("完成或关闭后自动归档 Workspace");
    expect(desk.store.templates.listWorkflowTemplates()).toMatchObject([
      { archive_agent_on_stage_deliver: 0, archive_workspace_on_workflow_complete: 1, reuse_stage_agent: 1 },
    ]);
    await act(async () => { button("编辑模板").click(); });
    await act(async () => { agent().click(); });
    await act(async () => { button("保存模板").click(); });
    expect(desk.store.templates.listWorkflowTemplates()).toMatchObject([
      { archive_agent_on_stage_deliver: 1, archive_workspace_on_workflow_complete: 1, reuse_stage_agent: 1 },
    ]);
    await act(async () => { button("编辑模板").click(); });
    await act(async () => { button("复制").click(); });
    expect([agent().checked, workspace().checked]).toEqual([true, true]);
    expect(reuse().checked).toBe(true);
    expect(control("模板名称").value).toBe("归档设置 副本");

    // Uncheck reuse on a fresh blank draft, save, and verify it stays off when reopened.
    await act(async () => { button("放弃草稿").click(); });
    await act(async () => { button("新建模板").click(); });
    expect(reuse().checked).toBe(true);
    await act(async () => {
      setControl("模板名称", "关闭复用");
      setControl("阶段名称", "人工处理");
      setControl("阶段类型", "human_only");
      reuse().click();
    });
    expect(reuse().checked).toBe(false);
    await act(async () => { button("创建模板").click(); });
    const offTemplate = desk.store.templates.listWorkflowTemplates().find(({ name }) => name === "关闭复用");
    expect(offTemplate?.reuse_stage_agent).toBe(0);
    await act(async () => { button("编辑模板").click(); });
    expect(reuse().checked).toBe(false);
    // Copying a disabled template keeps reuse unchecked.
    await act(async () => { button("复制").click(); });
    expect(reuse().checked).toBe(false);
    // Starting another blank draft resets reuse back to checked.
    await act(async () => { button("放弃草稿").click(); });
    await act(async () => { button("新建模板").click(); });
    expect([agent().checked, workspace().checked, reuse().checked]).toEqual([false, false, true]);
  });

  it("rejects an invalid delay in a hidden stage, then saves the corrected template with its stage ids", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = sessionFor(desk);
    api.csrf = auth.csrf;
    const seed = await forward(desk, auth, "/api/templates", "POST", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "双阶段模板", stages: [
        { position: 0, name: "核对", kind: "human_only" },
        { position: 1, name: "等一会", kind: "delay", delaySeconds: 30 },
      ] }),
    });
    expect(seed.status).toBe(201);
    const [before] = desk.store.templates.listWorkflowTemplates();
    if (!before) throw new Error("missing seeded template");
    const [first, second] = desk.store.templates.listWorkflowStages(before.id);
    if (!first || !second) throw new Error("missing seeded stages");
    const methods: string[] = [];
    globalThis.fetch = window.fetch = (input, init) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      return forward(desk, auth, String(input), method, init);
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    await act(async () => view?.render(createElement(Templates, { connections: [] })));
    await act(async () => button("编辑模板").click());
    expect(host.textContent).not.toMatch(/选填|不重试|状态未知时不新建/);
    await act(async () => buttonContaining("等一会").click());
    await act(async () => setControl("数值", "0"));
    await act(async () => buttonContaining("核对").click());
    await act(async () => button("保存模板").click());
    expect(methods).not.toContain("PATCH");
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/阶段 2.*等一会.*相对延时必须是正整数/);
    expect(buttonContaining("等一会").getAttribute("aria-pressed")).toBe("true");
    expect(buttonContaining("等一会").textContent).toContain("需修正");
    expect(control("数值").value).toBe("0");
    await act(async () => {
      setControl("模板名称", "双阶段模板（已修改）");
      setControl("数值", "1");
    });
    await act(async () => button("保存模板").click());
    expect(methods.filter((method) => method === "PATCH")).toHaveLength(1);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain("需修正");
    const saved = desk.store.templates.listWorkflowTemplates().find((template) => template.id === before.id);
    expect(saved).toMatchObject({ name: "双阶段模板（已修改）" });
    expect(desk.store.templates.listWorkflowStages(before.id)).toMatchObject([
      { id: first.id, name: "核对" }, { id: second.id, name: "等一会", delay_seconds: 1 },
    ]);
  });

  it("retains stage drafts across selection and opens a hidden stage with an error", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = sessionFor(desk);
    api.csrf = auth.csrf;
    const methods: string[] = [];
    globalThis.fetch = window.fetch = async (input, init) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      return forward(desk, auth, String(input), method, init);
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    await act(async () => { view?.render(createElement(Templates, { connections: [] })); });
    await act(async () => { button("新建模板").click(); });
    await act(async () => {
      setControl("模板名称", "新模板");
      setControl("阶段名称", "人工处理");
      setControl("阶段类型", "human_only");
    });
    await act(async () => { button("新增阶段").click(); });
    expect(control("阶段名称").value).toBe("");
    await act(async () => { setControl("阶段类型", "human_only"); });
    const selectFirst = () => host.querySelector<HTMLButtonElement>(".template-stage-index button")?.click();
    await act(async () => { selectFirst(); });
    expect(control("阶段名称").value).toBe("人工处理");
    expect(host.querySelectorAll(".stage-head")).toHaveLength(1);
    await act(async () => { button("创建模板").click(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("阶段 2");
    expect(control("阶段名称").value).toBe("");
    expect(methods).not.toContain("POST");
    await act(async () => { setControl("阶段名称", "第二阶段"); });
    await act(async () => { button("上移").click(); });
    expect(control("阶段名称").value).toBe("第二阶段");
    await act(async () => { button("删除").click(); });
    expect(control("阶段名称").value).toBe("人工处理");
  });

  it("adopts the created id when the title changes before the create response returns", async () => {
    const desk = await boot();
    opened.push(desk);
    const now = Date.now();
    const auth = { cookie: "", csrf: newId("csrf") };
    const sessionId = newId("ses");
    auth.cookie = `folio_session=${sessionId}`;
    desk.store.auth.insertSession({
      id: sessionId,
      csrf: auth.csrf,
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + 14 * 24 * 60 * 60 * 1000).toISOString(),
    });
    api.csrf = auth.csrf;

    const calls: Call[] = [];
    let posts = 0;
    let releasePost: () => void = () => {};
    const postWaiting = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    let markPostWaiting: () => void = () => {};
    const postIsWaiting = new Promise<void>((resolve) => {
      markPostWaiting = resolve;
    });
    const routed = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const pathName = raw.startsWith("http") ? new URL(raw).pathname : raw;
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as { name?: string } : null;
      calls.push({ method, path: pathName, body });
      if (method === "POST" && pathName === "/api/templates") {
        posts += 1;
        if (posts === 1) {
          markPostWaiting();
          await postWaiting;
        }
      }
      const headers = new Headers(init?.headers);
      headers.set("cookie", auth.cookie);
      headers.set("origin", "http://localhost");
      headers.set("x-desk-csrf", auth.csrf);
      const response = await desk.app.request(`http://localhost${pathName}`, {
        method,
        headers,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
    };
    window.fetch = routed;
    globalThis.fetch = routed;

    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(Templates, { connections: [] }));
    });
    await act(async () => {
      button("新建模板").click();
    });
    await act(async () => {
      setControl("模板名称", "先写的标题");
      setControl("阶段名称", "验收");
      setControl("阶段类型", "human_only");
    });
    expect(button("创建模板").disabled).toBe(false);

    const creating = act(async () => {
      button("创建模板").click();
      await postIsWaiting;
    });
    await creating;
    await act(async () => {
      setControl("模板名称", "后写的标题");
    });
    await act(async () => {
      releasePost();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(document.querySelector(".note")?.textContent ?? "").toBe("");
    expect(button("保存模板").textContent?.trim()).toBe("保存模板");
    expect(control("模板名称").value).toBe("后写的标题");
    expect(desk.store.templates.listWorkflowTemplates().map((item) => item.name)).toEqual(["先写的标题"]);

    await act(async () => {
      button("保存模板").click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const writes = calls.filter((call) => call.method !== "GET" && !call.path.includes("/task-migration"));
    expect(writes).toHaveLength(2);
    expect(writes[0]).toMatchObject({ method: "POST", path: "/api/templates", body: { name: "先写的标题" } });
    expect(writes[1]?.method).toBe("PATCH");
    expect(writes[1]?.path).toMatch(/^\/api\/templates\/tpl_/);
    expect(writes[1]?.body?.name).toBe("后写的标题");
    expect(desk.store.templates.listWorkflowTemplates().map((item) => item.name)).toEqual(["后写的标题"]);
    expect(posts).toBe(1);
  });

  it("leaves another template alone when the create response arrives after switching", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = sessionFor(desk);
    const seedHeaders = new Headers();
    seedHeaders.set("cookie", auth.cookie);
    seedHeaders.set("origin", "http://localhost");
    seedHeaders.set("x-desk-csrf", auth.csrf);
    seedHeaders.set("content-type", "application/json");
    const seeded = await desk.app.request("http://localhost/api/templates", {
      method: "POST",
      headers: seedHeaders,
      body: JSON.stringify({ name: "已有流程", stages: [{ position: 0, name: "验收", kind: "human_only" }] }),
    });
    expect(seeded.status, await seeded.clone().text()).toBe(201);

    const calls: Call[] = [];
    let releasePost: () => void = () => {};
    const postWaiting = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    let markPostWaiting: () => void = () => {};
    const postIsWaiting = new Promise<void>((resolve) => {
      markPostWaiting = resolve;
    });
    let posts = 0;
    const routed = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const pathName = raw.startsWith("http") ? new URL(raw).pathname : raw;
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as { name?: string } : null;
      calls.push({ method, path: pathName, body });
      if (method === "POST" && pathName === "/api/templates") {
        posts += 1;
        if (posts === 1) {
          markPostWaiting();
          await postWaiting;
        }
      }
      return forward(desk, auth, pathName, method, init);
    };
    window.fetch = routed;
    globalThis.fetch = routed;

    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(Templates, { connections: [] }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(document.body.textContent ?? "").toContain("已有流程");
    await act(async () => {
      button("新建模板").click();
    });
    await act(async () => {
      setControl("模板名称", "先写的标题");
      setControl("阶段名称", "验收");
      setControl("阶段类型", "human_only");
    });
    await act(async () => {
      button("创建模板").click();
      await postIsWaiting;
    });
    await act(async () => {
      setControl("模板名称", "后写的标题");
      buttonContaining("已有流程").click();
    });
    await act(async () => {
      releasePost();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(document.querySelector(".note")?.textContent ?? "").toBe("");
    await act(async () => { button("编辑模板").click(); });
    expect(control("模板名称").value).toBe("已有流程");
    expect(button("保存模板").textContent?.trim()).toBe("保存模板");
    const active = document.querySelector("button.row-link[data-active='true']");
    expect(active?.textContent ?? "").toContain("已有流程");
    expect(active?.textContent ?? "").not.toContain("先写的标题");
    expect(desk.store.templates.listWorkflowTemplates().map((item) => item.name).sort()).toEqual(["先写的标题", "已有流程"]);
    expect(calls.filter((call) => call.method === "POST" && call.path === "/api/templates")).toHaveLength(1);
    expect(posts).toBe(1);
  });
});

function sessionFor(desk: OpenedFolio): { cookie: string; csrf: string } {
  const now = Date.now();
  const csrf = newId("csrf");
  const sessionId = newId("ses");
  desk.store.auth.insertSession({
    id: sessionId,
    csrf,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 14 * 24 * 60 * 60 * 1000).toISOString(),
  });
  api.csrf = csrf;
  return { cookie: `folio_session=${sessionId}`, csrf };
}

async function forward(desk: OpenedFolio, auth: { cookie: string; csrf: string }, pathName: string, method: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("cookie", auth.cookie);
  headers.set("origin", "http://localhost");
  headers.set("x-desk-csrf", auth.csrf);
  const response = await desk.app.request(`http://localhost${pathName}`, {
    method,
    headers,
    body: typeof init?.body === "string" ? init.body : undefined,
  });
  return new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!found) {
    throw new Error(`missing button ${label}; saw ${[...document.querySelectorAll("button")].map((item) => item.textContent?.trim()).join(", ")}`);
  }
  return found as HTMLButtonElement;
}

function dialog(): HTMLElement {
  const found = document.querySelector("[role=dialog]");
  if (!(found instanceof HTMLElement)) throw new Error("missing dialog");
  return found;
}

function dialogOrNull(): HTMLElement | null {
  const found = document.querySelector("[role=dialog]");
  return found instanceof HTMLElement ? found : null;
}

function dialogButton(label: string): HTMLButtonElement {
  const found = [...dialog().querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!(found instanceof HTMLButtonElement)) throw new Error(`missing dialog button ${label}`);
  return found;
}

function buttonContaining(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
  if (!found) throw new Error(`missing button containing ${label}`);
  return found as HTMLButtonElement;
}

function control(label: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  const fields = [...document.querySelectorAll("label.field")];
  const field = fields.find((item) => item.querySelector(".field-label")?.textContent?.includes(label));
  const found = field?.querySelector("input, select, textarea");
  if (!found) throw new Error(`missing field ${label}`);
  return found as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
}

function setControl(label: string, value: string) {
  const found = control(label);
  const prototype = found instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : found instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(found, value);
  found.dispatchEvent(new Event("input", { bubbles: true }));
  found.dispatchEvent(new Event("change", { bubbles: true }));
}
