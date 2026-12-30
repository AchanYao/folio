// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Agents } from "../client/src/views/agents.js";
import { LanguageProvider, LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import { WebhookConnectionDetail } from "../client/src/features/hosts/webhook-connection.js";
import { api } from "../client/src/lib/api.js";
import type { ConnectionDto } from "../shared/dto/connection.js";

it("switches the target form from Paseo credentials to Webhook credentials and advanced fields", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<LanguageProvider><Agents connections={[]} tokens={[]} onChange={() => undefined} /></LanguageProvider>));
    const add = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "+ Add host");
    expect(add).toBeDefined();
    await act(async () => add!.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Daemon password (optional)");
    const driver = dialog.querySelector<HTMLSelectElement>("select")!;
    await act(async () => { driver.value = "webhook"; driver.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(dialog.textContent).toContain("Webhook URL");
    expect(dialog.textContent).toContain("Custom signing secret (optional)");
    expect(dialog.textContent).not.toContain("Daemon password");
    expect(dialog.textContent).not.toContain("Connect after adding");
    const advanced = [...dialog.querySelectorAll("summary")].find((summary) => summary.textContent?.includes("Headers and payload template"));
    expect(advanced).toBeDefined();
    await act(async () => advanced!.click());
    expect(dialog.textContent).toContain("Custom headers (JSON)");
    expect(dialog.textContent).toContain("Payload template (optional JSON)");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.removeItem(LANGUAGE_STORAGE_KEY);
    vi.unstubAllGlobals();
  }
});

it("keeps an open edit tied to the generation its fields were loaded from", async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const first: ConnectionDto = { id: "target", name: "Version one", driverType: "webhook", url: "https://worker.example.com", place: "https://worker.example.com/••••",
    transport: "webhook", connection: "idle", subscription: "none", freshness: "none", observedAt: null, hasPassword: false, hasRelayKey: false,
    watchEnabled: false, injectFolioMcp: false, systemPrompt: "", retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null,
    agents: [], modelCatalog: null, webhookConfig: { configGeneration: 1, hasSigningSecret: true, hasUrlPathOrQuery: true, customHeaderNames: [], payloadTemplate: null },
  };
  const updated = { ...first, name: "Version two", webhookConfig: { ...first.webhookConfig!, configGeneration: 2 } };
  const request = vi.spyOn(api, "request").mockResolvedValue({ connection: updated });
  const render = (connection: ConnectionDto) => act(async () => root.render(<LanguageProvider><WebhookConnectionDetail connection={connection}
    busy={false} onRun={(action) => action()} onDelete={() => undefined} onSecret={() => undefined} error={null} /></LanguageProvider>));
  try {
    await render(first);
    const edit = [...host.querySelectorAll("button")].find((button) => button.textContent === "Edit")!;
    await act(async () => edit.click());
    await render(updated);
    const form = document.querySelector<HTMLFormElement>('[role="dialog"] form')!;
    expect(form.querySelector<HTMLInputElement>("input")?.value).toBe("Version one");
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(request).toHaveBeenCalledOnce();
    const input = JSON.parse(String(request.mock.calls[0]?.[1]?.body));
    expect(input).toMatchObject({ configGeneration: 1, name: "Version one" });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.removeItem(LANGUAGE_STORAGE_KEY);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
