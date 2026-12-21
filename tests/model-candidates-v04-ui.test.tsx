// @vitest-environment happy-dom
import { act, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { DispatchModelCandidate, ModelCandidate } from "../shared/dto/connection.js";
import { MAX_MODEL_CANDIDATES, ModelCandidatesEditor } from "../client/src/components/model-candidates-editor.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import type { ModelCatalog } from "../client/src/lib/model-catalog.js";

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type EditorProps = Partial<Omit<ComponentProps<typeof ModelCandidatesEditor>, "value" | "onChange">>;

const laptopCatalog: ModelCatalog = {
  providers: [{
    id: "omp",
    modes: [
      { id: "chat", label: "Chat" },
      { id: "fast", label: "Fast" },
      { id: "unattended", label: "Unattended", isUnattended: true },
    ],
    models: [
      {
        id: "main",
        label: "Main",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
          { id: "max", label: "Max" },
        ],
      },
      { id: "other", label: "Other" },
    ],
  }],
};

const desktopCatalog: ModelCatalog = {
  providers: [{
    id: "paseo",
    modes: [{ id: "plan", label: "Plan", isUnattended: true }],
    models: [{
      id: "grok",
      label: "Grok",
      thinkingOptions: [{ id: "low", label: "Low" }, { id: "xhigh", label: "XHigh" }],
    }],
  }],
};

async function mountEditor(initial: ModelCandidate[], props: EditorProps = {}) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  const state = { value: initial };
  function Harness() {
    const [value, setValue] = useState<ModelCandidate[]>(initial);
    state.value = value;
    return (
      <LanguageProvider>
        <ModelCandidatesEditor
          {...props}
          value={value}
          onChange={(next: DispatchModelCandidate[]) => {
            state.value = next;
            setValue(next);
          }}
        />
      </LanguageProvider>
    );
  }
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  root = createRoot(host);
  await act(async () => { root!.render(<Harness />); });
  return { host, state };
}

function button(host: ParentNode, label: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>("button")]
    .find((item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label);
}

async function click(host: ParentNode, label: string) {
  const target = button(host, label);
  expect(target, label).toBeTruthy();
  await act(async () => target!.click());
}

async function chooseText(select: HTMLSelectElement, text: string) {
  const option = [...select.options].find((item) => item.textContent?.trim() === text);
  expect(option, text).toBeTruthy();
  await act(async () => {
    select.value = option!.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(select.value).toBe(option!.value);
}

function select(host: ParentNode, label: string): HTMLSelectElement {
  const node = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  if (!node) throw new Error(`missing select ${label}`);
  return node;
}

it("uses host-prefixed model selects, defaults to the unattended mode and highest thinking level, and manages rows", async () => {
  const { host, state } = await mountEditor([], {
    sources: [{ connectionId: "con_a", hostName: "Laptop", catalog: laptopCatalog }],
  });
  expect(host.textContent).toContain("留空时启动会自动沿用宿主机 Paseo Profile");
  expect(host.querySelector("datalist")).toBeNull();
  expect(host.querySelector('input[list]')).toBeNull();

  await click(host, "添加模型候选");
  expect(state.value).toHaveLength(1);
  expect([...select(host, "模型候选 1").options].map((item) => item.textContent)).toEqual([
    "选择模型", "Laptop: omp/main", "Laptop: omp/other",
  ]);
  await chooseText(select(host, "模型候选 1"), "Laptop: omp/main");
  expect(state.value).toEqual([{ provider: "omp/main", modeId: "unattended", thinkingOptionId: "max" }]);
  expect(select(host, "模型候选 1 模式").value).toBe("unattended");
  expect([...select(host, "模型候选 1 模式").options].map((item) => item.textContent)).toEqual([
    "默认", "Chat", "Fast", "Unattended",
  ]);
  expect(select(host, "模型候选 1 思考等级").value).toBe("max");
  expect([...select(host, "模型候选 1 思考等级").options].map((item) => item.textContent)).toEqual([
    "默认", "Max", "High", "Low",
  ]);

  await click(host, "添加模型候选");
  await chooseText(select(host, "模型候选 2"), "Laptop: omp/other");
  expect(state.value).toEqual([
    { provider: "omp/main", modeId: "unattended", thinkingOptionId: "max" },
    { provider: "omp/other", modeId: "unattended" },
  ]);
  expect(select(host, "模型候选 2 思考等级").disabled).toBe(true);
  expect([...select(host, "模型候选 2 思考等级").options].map((item) => item.textContent)).toEqual(["该模型无思考等级"]);

  await click(host, "上移模型候选 2");
  expect(state.value.map((item) => item.provider)).toEqual(["omp/other", "omp/main"]);
  await click(host, "下移模型候选 1");
  expect(state.value.map((item) => item.provider)).toEqual(["omp/main", "omp/other"]);
  await click(host, "移除模型候选 2");
  expect(state.value).toEqual([{ provider: "omp/main", modeId: "unattended", thinkingOptionId: "max" }]);

  await chooseText(select(host, "模型候选 1"), "Laptop: omp/other");
  expect(state.value).toEqual([{ provider: "omp/other", modeId: "unattended" }]);
});

it("preserves legacy mode and thinking values while editing and allows clearing them", async () => {
  const { host, state } = await mountEditor([{ provider: "omp/main", modeId: "legacy", thinkingOptionId: "high" }], {
    sources: [{ connectionId: "con_a", hostName: "Laptop", catalog: laptopCatalog }],
  });
  expect(select(host, "模型候选 1").selectedOptions[0]?.textContent).toBe("Laptop: omp/main");
  expect(select(host, "模型候选 1 模式").value).toBe("legacy");
  expect(select(host, "模型候选 1 思考等级").value).toBe("high");
  await act(async () => {
    const mode = select(host, "模型候选 1 模式");
    mode.value = "";
    mode.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {
    const thinking = select(host, "模型候选 1 思考等级");
    thinking.value = "";
    thinking.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(state.value).toEqual([{ provider: "omp/main" }]);
});

it("aggregates all host catalogs and pins multi-host candidates to the chosen host", async () => {
  const { host, state } = await mountEditor([], {
    sources: [
      { connectionId: "con_a", hostName: "Laptop", catalog: laptopCatalog },
      { connectionId: "con_b", hostName: "Desktop", catalog: desktopCatalog },
    ],
  });
  await click(host, "添加模型候选");
  expect([...select(host, "模型候选 1").options].map((item) => item.textContent)).toEqual([
    "选择模型", "Laptop: omp/main", "Laptop: omp/other", "Desktop: paseo/grok",
  ]);
  await chooseText(select(host, "模型候选 1"), "Desktop: paseo/grok");
  expect(state.value).toEqual([{ provider: "paseo/grok", connectionId: "con_b", modeId: "plan", thinkingOptionId: "xhigh" }]);
  expect(select(host, "模型候选 1").selectedOptions[0]?.textContent).toBe("Desktop: paseo/grok");
});

it("supports refreshing the catalog with busy and error states and enforces the 16-row limit", async () => {
  const gate = Promise.withResolvers<void>();
  const onRefresh = vi.fn(() => gate.promise);
  const { host } = await mountEditor([], {
    sources: [{ connectionId: "con_a", hostName: "Laptop", catalog: laptopCatalog }],
    onRefresh,
  });
  await click(host, "刷新目录");
  expect(onRefresh).toHaveBeenCalledTimes(1);
  const busy = button(host, "正在刷新目录…");
  expect(busy).toBeTruthy();
  expect(busy?.disabled).toBe(true);
  await act(async () => { gate.resolve(); });
  await vi.waitFor(() => expect(button(host, "刷新目录")?.disabled).toBe(false));

  await act(async () => root?.unmount());
  root = undefined;
  const errored = await mountEditor([{ provider: "omp/main" }], {
    sources: [{ connectionId: "con_a", hostName: "Laptop", catalog: laptopCatalog }],
    refreshError: { "zh-CN": "目录刷新失败", en: "Catalog refresh failed" },
  });
  expect(errored.host.querySelector("[role='alert']")?.textContent).toContain("目录刷新失败");

  await act(async () => root?.unmount());
  root = undefined;
  const full = Array.from({ length: MAX_MODEL_CANDIDATES }, () => ({ provider: "omp/main" }));
  const limited = await mountEditor(full, {
    sources: [{ connectionId: "con_a", hostName: "Laptop", catalog: laptopCatalog }],
  });
  expect(button(limited.host, "添加模型候选")?.disabled).toBe(true);
});
