// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";

let root: Root | undefined;

async function mount(languages: string[]) {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(languages);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string, _init?: RequestInit) => url === "/api/meta"
    ? Response.json({ demo: true, dataDirName: "demo" })
    : Response.json({}, { status: 401 })));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));
  return host;
}

async function choose(host: HTMLElement, language: string) {
  const selector = host.querySelector("select")!;
  expect([...selector.options].map((option) => option.text)).toEqual(["简体中文", "English"]);
  await act(async () => {
    selector.value = language;
    selector.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(document.documentElement.lang).toBe(language);
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("matches browser preferences in order; switching and returning preserve the login draft and make no writes", async () => {
  const host = await mount(["fr-FR", "zh-TW", "en-US"]);
  expect(host.textContent).toContain("进入 Folio");
  const input = host.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "草稿 Draft 下書き");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await choose(host, "en");
  expect(host.textContent).toContain("Local passphrase");
  expect(host.textContent).toContain("Enter Folio");
  expect(input.value).toBe("草稿 Draft 下書き");
  await choose(host, "zh-CN");
  expect(host.textContent).toContain("本机口令");
  expect(host.textContent).not.toContain("Enter Folio");
  expect(input.value).toBe("草稿 Draft 下書き");
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
  await act(async () => root!.unmount());
  expect((await mount(["en-US"])).textContent).toContain("进入 Folio");
});

it("defaults unsupported browsers to English and can switch when storage throws", async () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("storage unavailable"); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage unavailable"); });
  const host = await mount(["de", "ja"]);
  expect(host.textContent).toContain("Enter Folio");
  await choose(host, "zh-CN");
  expect(host.textContent).toContain("进入 Folio");
});

it("ignores an unsupported saved value and uses navigator.language if languages is empty", async () => {
  localStorage.setItem("folio.interface-language", "zh-TW");
  vi.spyOn(navigator, "language", "get").mockReturnValue("en-GB");
  const host = await mount([]);
  expect(host.textContent).toContain("Enter Folio");
  expect(localStorage.getItem("folio.interface-language")).toBe("zh-TW");
});
