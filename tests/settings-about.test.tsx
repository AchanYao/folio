// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  api.csrf = null;
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountSettings(language: "zh-CN" | "en", metaBody: Record<string, unknown>) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  window.history.replaceState(null, "", "/settings");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/meta") return Response.json(metaBody);
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "User", authRequired: true });
    if (url === "/api/settings/scheduling") return Response.json({ schedulingPolicy: "continue_current", version: 0, updatedAt: null });
    if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (url === "/api/settings/dispatch") return Response.json({ enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
    if (url === "/api/projects") return Response.json({ projects: [] });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/connections") return Response.json({ connections: [] });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    return Response.json({});
  }));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<App />));
  return host;
}

it.each([
  ["zh-CN", "关于", "发布记录"],
  ["en", "About", "Releases"],
] as const)("renders read-only About section in %s with app version, releases link, and Paseo SDK version", async (language, heading, linkText) => {
  const host = await mountSettings(language, {
    name: "Folio",
    demo: false,
    authRequired: true,
    dataDirName: "desk",
    appVersion: "1.2.3",
    sdkVersion: "0.20.3",
    sdkPin: "0.20.3",
    sdkOk: true,
    suggestedUrl: "ws://127.0.0.1:6767/ws",
  });

  const about = host.querySelector("#settings-about");
  expect(about).not.toBeNull();
  expect(about?.querySelector("h3")?.textContent).toBe(heading);
  expect(about?.querySelector("[data-testid='about-app-version']")?.textContent).toBe("v1.2.3");
  expect(about?.querySelector("[data-testid='about-sdk-version']")?.textContent).toBe("@getpaseo/client 0.20.3");
  const link = about?.querySelector<HTMLAnchorElement>("a.settings-about-link");
  expect(link?.textContent).toBe(linkText);
  expect(link?.getAttribute("href")).toBe("https://github.com/AchanYao/folio/releases");
  expect(link?.getAttribute("target")).toBe("_blank");
  expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
  expect(about?.querySelectorAll("button, input, select, form")).toHaveLength(0);
});

it("falls back to em dashes when test mocks omit appVersion and sdkVersion", async () => {
  const host = await mountSettings("en", { demo: false, authRequired: true });
  const about = host.querySelector("#settings-about");
  expect(about?.querySelector("[data-testid='about-app-version']")?.textContent).toBe("—");
  expect(about?.querySelector("[data-testid='about-sdk-version']")?.textContent).toBe("—");
});
