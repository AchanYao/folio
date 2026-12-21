// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "../client/src/lib/api.js";
import { dropEdge, listDropIndex, readingOrderDropIndex, reorderList } from "../client/src/lib/reorder.js";
import { Templates } from "../client/src/views/templates.js";
import { newId } from "../server/crypto.js";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { OpenedFolio } from "../server/open.js";
import { boot, catalogConnectionFor, cleanup } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];
let view: Root | null = null;
const browserRequest = globalThis.Request;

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

describe("reorder geometry", () => {
  it("moves an item to a gap and leaves a no-op gap untouched", () => {
    const items = ["甲", "乙", "丙", "丁"];
    const first = { id: "甲" };
    const second = { id: "乙" };
    expect(reorderList(items, 0, 2)).toEqual(["乙", "甲", "丙", "丁"]);
    expect(reorderList(items, 3, 1)).toEqual(["甲", "丁", "乙", "丙"]);
    expect(reorderList(items, 0, 4)).toEqual(["乙", "丙", "丁", "甲"]);
    expect(reorderList(items, 1, 3)).toEqual(["甲", "丙", "乙", "丁"]);
    expect(reorderList([first, second], 1, 0)[0]).toBe(second);
    expect(reorderList(items, 0, 0)).toBe(items);
    expect(reorderList(items, 0, 1)).toBe(items);
    expect(reorderList(items, 2, 3)).toBe(items);
    expect(reorderList(items, -1, 0)).toBe(items);
    expect(reorderList(items, 0, 5)).toBe(items);
  });

  it("picks a vertical gap from the pointer and a grid gap in reading order", () => {
    const column = [0, 1, 2, 3].map((index) => ({ left: 0, top: index * 40, width: 200, height: 40 }));
    expect(readingOrderDropIndex({ x: 20, y: 0 }, column)).toBe(0);
    expect(readingOrderDropIndex({ x: 20, y: 19 }, column)).toBe(0);
    expect(readingOrderDropIndex({ x: 20, y: 20 }, column)).toBe(1);
    expect(readingOrderDropIndex({ x: 20, y: 60 }, column)).toBe(2);
    expect(readingOrderDropIndex({ x: 20, y: 140 }, column)).toBe(4);
    expect(readingOrderDropIndex({ x: 20, y: 200 }, column)).toBe(4);

    const grid = [
      { left: 0, top: 0, width: 100, height: 40 },
      { left: 100, top: 0, width: 100, height: 40 },
      { left: 200, top: 0, width: 100, height: 40 },
      { left: 0, top: 48, width: 100, height: 40 },
    ];
    expect(readingOrderDropIndex({ x: 10, y: 10 }, grid)).toBe(0);
    expect(readingOrderDropIndex({ x: 160, y: 10 }, grid)).toBe(2);
    expect(readingOrderDropIndex({ x: 250, y: 10 }, grid)).toBe(3);
    expect(readingOrderDropIndex({ x: 10, y: 60 }, grid)).toBe(3);
    expect(readingOrderDropIndex({ x: 80, y: 60 }, grid)).toBe(4);
    expect(readingOrderDropIndex({ x: 150, y: 44 }, grid)).toBe(4);
    expect(readingOrderDropIndex({ x: 10, y: -10 }, grid)).toBe(0);
    expect(dropEdge(2, 4, 0, 2)).toBe("before");
    expect(dropEdge(3, 4, 0, 4)).toBe("after");
    expect(dropEdge(0, 4, 0, 0)).toBeNull();
    expect(dropEdge(0, 4, 0, 1)).toBeNull();
  });
});

describe("clipped insertion mark", () => {
  it("refuses a drop when the pointer hits a row but its insertion line is outside the scrollport", () => {
    const clip = document.createElement("div");
    clip.style.overflow = "hidden";
    const list = document.createElement("div");
    list.className = "template-stage-index";
    const items = ["需求", "人工"].map((id, index) => {
      const item = document.createElement("div");
      item.dataset.reorderId = id;
      item.dataset.reorderIndex = String(index);
      list.append(item);
      return item;
    });
    clip.append(list);
    document.body.append(clip);
    const place = (element: HTMLElement, left: number, top: number, width: number, height: number) => {
      element.getBoundingClientRect = () => ({ x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON() { return {}; } });
    };
    place(clip, 0, 51, 400, 500);
    place(list, 0, 0, 300, 200);
    place(items[0]!, 0, 33.67, 280, 53.92);
    place(items[1]!, 0, 87.59, 280, 54);
    try {
      expect(listDropIndex(list, 40, 55.24)).toBeNull();
      expect(listDropIndex(list, 40, 75)).toBe(1);
      place(clip, 0, 51, 400, 149);
      place(items[1]!, 0, 180, 280, 50);
      expect(listDropIndex(list, 40, 220)).toBeNull();
      expect(listDropIndex(list, 40, 190)).toBe(1);
    } finally {
      clip.remove();
    }
  });

  it("refuses a single-column grid drop when the vertical line is under the bottom bar", () => {
    const list = document.createElement("div");
    list.className = "template-stage-index";
    list.style.display = "grid";
    const names = ["需求", "人工", "等待"];
    const boxes = [
      { top: 650, height: 50 },
      { top: 700, height: 50 },
      { top: 762.84, height: 46 },
    ];
    const items = names.map((id, index) => {
      const item = document.createElement("div");
      item.dataset.reorderId = id;
      item.dataset.reorderIndex = String(index);
      list.append(item);
      return item;
    });
    const bar = document.createElement("div");
    bar.className = "rail";
    document.body.append(list, bar);
    const place = (element: HTMLElement, left: number, top: number, width: number, height: number) => {
      element.getBoundingClientRect = () => ({ x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON() { return {}; } });
    };
    place(list, 0, 600, 252, 260);
    items.forEach((item, index) => place(item, 8, boxes[index]!.top, 236, boxes[index]!.height));
    place(bar, 0, 767, 320, 45);
    const hit = document.elementFromPoint.bind(document);
    const height = Object.getOwnPropertyDescriptor(window, "innerHeight");
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 812 });
    document.elementFromPoint = ((_x: number, y: number) => y >= 767 ? bar : list) as typeof document.elementFromPoint;
    try {
      expect(listDropIndex(list, 40, 765.34)).toBeNull();
      expect(listDropIndex(list, 40, 710)).toBe(1);
    } finally {
      document.elementFromPoint = hit;
      if (height) Object.defineProperty(window, "innerHeight", height);
      list.remove();
      bar.remove();
    }
  });
});

describe("template drag reorder", () => {
  it("drags a stage across the index without mixing fields, selection, or requests", async () => {
    const desk = await boot();
    opened.push(desk);
    const methods = installFetch(desk);
    await mount();
    await act(async () => button("新建模板").click());
    expect(document.querySelector(".template-stage-index .reorder-handle")).toBeNull();
    await fillStage("需求", "agent");
    await act(async () => { setControl("角色指令", "需求说明"); setControl("模型 1", "omp/a/need"); });
    await addStage("人工", "human_only");
    await act(async () => setControl("评审说明", "请人看"));
    await addStage("等待", "delay");
    await act(async () => setControl("数值", "15"));
    await addStage("开发", "agent");
    await act(async () => { setControl("角色指令", "开发说明"); setControl("模型 1", "omp/b/code"); });
    await act(async () => stageButton("需求").click());
    expect(button("上移").disabled).toBe(true);
    await act(async () => stageButton("开发").click());
    expect(button("下移").disabled).toBe(true);
    await act(async () => stageButton("人工").click());
    expect(stageOrder()).toEqual(["1:需求", "2:人工", "3:等待", "4:开发"]);
    const handles = [...document.querySelectorAll<HTMLButtonElement>(".template-stage-index .reorder-handle")];
    expect(handles).toHaveLength(4);
    expect(handles[0]?.tabIndex).toBe(-1);
    expect(handles[0]?.getAttribute("aria-label")).toContain("需求");
    const writesBefore = methods.filter((method) => method === "POST" || method === "PATCH").length;

    layoutList(".template-stage-index", ".stage-index-item");
    const last = handles[3];
    if (!last) throw new Error("missing last handle");
    await act(async () => {
      last.dispatchEvent(pointer("pointerdown", 20, 140));
      last.dispatchEvent(pointer("pointermove", 20, 10));
    });
    expect(stageOrder()).toEqual(["1:需求", "2:人工", "3:等待", "4:开发"]);
    expect(document.querySelector(".template-stage-index [data-drop='before']")).not.toBeNull();
    await act(async () => last.dispatchEvent(pointer("pointerup", 20, 10)));
    expect(stageOrder()).toEqual(["1:开发", "2:需求", "3:人工", "4:等待"]);
    expect(pressedStage()).toContain("人工");
    expect(control("评审说明").value).toBe("请人看");
    expect(document.querySelector(".stage-title")?.textContent).toBe("阶段 3");

    layoutList(".template-stage-index", ".stage-index-item");
    const needHandle = handleFor("需求");
    await act(async () => {
      needHandle.dispatchEvent(pointer("pointerdown", 20, 50));
      needHandle.dispatchEvent(pointer("pointermove", 20, 190));
      needHandle.dispatchEvent(pointer("pointerup", 20, 190));
    });
    expect(stageOrder()).toEqual(["1:开发", "2:人工", "3:等待", "4:需求"]);
    expect(pressedStage()).toContain("人工");
    await act(async () => stageButton("开发").click());
    expect(control("角色指令").value).toBe("开发说明");
    expect(control("模型 1").value).toBe("omp/b/code");
    await act(async () => stageButton("等待").click());
    expect(control("数值").value).toBe("15");
    await act(async () => stageButton("需求").click());
    expect(control("角色指令").value).toBe("需求说明");
    expect(control("模型 1").value).toBe("omp/a/need");
    expect(methods.filter((method) => method === "POST" || method === "PATCH")).toHaveLength(writesBefore);

    layoutList(".template-stage-index", ".stage-index-item");
    const waiting = handleFor("等待");
    await act(async () => {
      waiting.dispatchEvent(pointer("pointerdown", 20, 90));
      waiting.dispatchEvent(pointer("pointermove", 20, 10));
    });
    expect(document.querySelector(".template-stage-index [data-drop]")).not.toBeNull();
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector(".template-stage-index [data-drop]")).toBeNull();
    await act(async () => waiting.dispatchEvent(pointer("pointerup", 20, 10)));
    expect(stageOrder()).toEqual(["1:开发", "2:人工", "3:等待", "4:需求"]);

    layoutList(".template-stage-index", ".stage-index-item");
    const dev = handleFor("开发");
    await act(async () => {
      dev.dispatchEvent(pointer("pointerdown", 20, 10));
      dev.dispatchEvent(pointer("pointermove", 400, 10));
      dev.dispatchEvent(pointer("pointerup", 400, 10));
    });
    expect(stageOrder()).toEqual(["1:开发", "2:人工", "3:等待", "4:需求"]);

    layoutList(".template-stage-index", ".stage-index-item");
    await act(async () => {
      dev.dispatchEvent(pointer("pointerdown", 20, 10));
      dev.dispatchEvent(pointer("pointermove", 20, 190));
      dev.dispatchEvent(pointer("pointercancel", 20, 190));
      dev.dispatchEvent(pointer("pointerup", 20, 190));
    });
    expect(stageOrder()).toEqual(["1:开发", "2:人工", "3:等待", "4:需求"]);
    expect(methods.filter((method) => method === "POST" || method === "PATCH")).toHaveLength(writesBefore);
  });

  it("lets the next stage drag start after the grabbed stage is deleted", async () => {
    const desk = await boot();
    opened.push(desk);
    installFetch(desk);
    await mount();
    await act(async () => button("新建模板").click());
    await fillStage("需求", "agent");
    await addStage("人工", "human_only");
    await addStage("开发", "agent");
    await addStage("等待", "delay");
    await act(async () => stageButton("等待").click());
    layoutList(".template-stage-index", ".stage-index-item");
    const grabbed = handleFor("等待");
    await act(async () => {
      grabbed.dispatchEvent(pointer("pointerdown", 20, 130));
      grabbed.dispatchEvent(pointer("pointermove", 20, 10));
    });
    await act(async () => button("删除").click());
    expect(stageOrder()).toEqual(["1:需求", "2:人工", "3:开发"]);
    layoutList(".template-stage-index", ".stage-index-item");
    const next = handleFor("开发");
    await act(async () => {
      next.dispatchEvent(pointer("pointerdown", 20, 90));
      next.dispatchEvent(pointer("pointermove", 20, 10));
      next.dispatchEvent(pointer("pointerup", 20, 10));
    });
    expect(stageOrder()).toEqual(["1:开发", "2:需求", "3:人工"]);
  });

  it("drags a model row without disturbing inputs or other stages", async () => {
    const desk = await boot();
    opened.push(desk);
    installFetch(desk);
    await mount();
    await act(async () => button("新建模板").click());
    await fillStage("开发", "agent");
    await act(async () => {
      setControl("模型 1", "omp/a/first");
      setLabeled("模式 1", "edit");
      setLabeled("思考档位 1", "high");
    });
    await act(async () => button("添加模型").click());
    await act(async () => {
      setControl("模型 2", "omp/b/second");
      setLabeled("模式 2", "plan");
      setLabeled("思考档位 2", "low");
    });
    await act(async () => button("添加模型").click());
    await act(async () => {
      setControl("模型 3", "omp/c/third");
      setLabeled("模式 3", "ask");
      setLabeled("思考档位 3", "mid");
    });
    const moves = namedButtons("上移模型");
    const downs = namedButtons("下移模型");
    expect(moves[0]?.disabled).toBe(true);
    expect(downs[2]?.disabled).toBe(true);
    expect(document.querySelectorAll(".candidate-row .reorder-handle")).toHaveLength(3);
    await act(async () => moves[1]?.click());
    expect(modelValues()).toEqual(["omp/b/second", "omp/a/first", "omp/c/third"]);
    await act(async () => namedButtons("下移模型")[0]?.click());
    expect(modelValues()).toEqual(["omp/a/first", "omp/b/second", "omp/c/third"]);

    layoutList(".candidate-list", ".candidate-row");
    const modelInput = labeled("模型 1");
    await act(async () => {
      modelInput.dispatchEvent(pointer("pointerdown", 30, 10));
      modelInput.dispatchEvent(pointer("pointermove", 30, 140));
      modelInput.dispatchEvent(pointer("pointerup", 30, 140));
    });
    expect(modelValues()).toEqual(["omp/a/first", "omp/b/second", "omp/c/third"]);
    await act(async () => setControl("模型 1", "omp/a/typed"));
    expect(labeled("模型 1").value).toBe("omp/a/typed");
    await act(async () => setControl("模型 1", "omp/a/first"));

    layoutList(".candidate-list", ".candidate-row");
    const handle = document.querySelector<HTMLButtonElement>(".candidate-row .reorder-handle");
    if (!handle) throw new Error("missing model handle");
    expect(handle.tabIndex).toBe(-1);
    await act(async () => {
      handle.dispatchEvent(pointer("pointerdown", 10, 10));
      handle.dispatchEvent(pointer("pointermove", 10, 140));
      handle.dispatchEvent(pointer("pointerup", 10, 140));
    });
    expect(modelValues()).toEqual(["omp/b/second", "omp/c/third", "omp/a/first"]);
    expect(labeled("模式 1").value).toBe("plan");
    expect(labeled("思考档位 1").value).toBe("low");
    expect(labeled("模式 3").value).toBe("edit");
    expect(labeled("思考档位 3").value).toBe("high");

    await addStage("审查", "agent");
    await act(async () => setControl("模型 1", "omp/z/review"));
    expect(document.querySelector(".candidate-row .reorder-handle")).toBeNull();
    await act(async () => stageButton("开发").click());
    expect(modelValues()).toEqual(["omp/b/second", "omp/c/third", "omp/a/first"]);
  });

  it("moves the grabbed stage when the keyboard reorders another stage mid-drag", async () => {
    const desk = await boot();
    opened.push(desk);
    installFetch(desk);
    await mount();
    await act(async () => button("新建模板").click());
    await fillStage("需求", "agent");
    await addStage("人工", "human_only");
    await addStage("等待", "delay");
    await addStage("开发", "agent");
    await act(async () => stageButton("人工").click());
    layoutList(".template-stage-index", ".stage-index-item");
    const handle = handleFor("开发");
    await act(async () => {
      handle.dispatchEvent(pointer("pointerdown", 20, 140));
      handle.dispatchEvent(pointer("pointermove", 20, 10));
    });
    await act(async () => button("下移").click());
    await act(async () => button("下移").click());
    expect(stageOrder()).toEqual(["1:需求", "2:等待", "3:开发", "4:人工"]);
    expect(document.querySelector(".stage-index-item.is-reorder-source strong")?.textContent).toBe("开发");
    layoutList(".template-stage-index", ".stage-index-item");
    await act(async () => handle.dispatchEvent(pointer("pointerup", 20, 10)));
    expect(stageOrder()).toEqual(["1:开发", "2:需求", "3:等待", "4:人工"]);
    expect(pressedStage()).toContain("人工");
  });

  it("moves the grabbed model when another row is moved from the keyboard mid-drag", async () => {
    const desk = await boot();
    opened.push(desk);
    installFetch(desk);
    await mount();
    await act(async () => button("新建模板").click());
    await fillStage("开发", "agent");
    await act(async () => setControl("模型 1", "omp/a/alpha"));
    await act(async () => button("添加模型").click());
    await act(async () => setControl("模型 2", "omp/b/beta"));
    await act(async () => button("添加模型").click());
    await act(async () => setControl("模型 3", "omp/c/gamma"));
    layoutList(".candidate-list", ".candidate-row");
    const handle = [...document.querySelectorAll<HTMLButtonElement>(".candidate-row .reorder-handle")].at(-1);
    if (!handle) throw new Error("missing gamma handle");
    await act(async () => {
      handle.dispatchEvent(pointer("pointerdown", 10, 100));
      handle.dispatchEvent(pointer("pointermove", 10, 10));
    });
    await act(async () => modelDown("omp/a/alpha")?.click());
    await act(async () => modelDown("omp/a/alpha")?.click());
    expect(modelValues()).toEqual(["omp/b/beta", "omp/c/gamma", "omp/a/alpha"]);
    const marked = document.querySelector(".candidate-row.is-reorder-source [aria-label^='模型 ']");
    expect(marked instanceof HTMLInputElement || marked instanceof HTMLSelectElement ? marked.value : "").toBe("omp/c/gamma");
    layoutList(".candidate-list", ".candidate-row");
    await act(async () => handle.dispatchEvent(pointer("pointerup", 10, 10)));
    expect(modelValues()).toEqual(["omp/c/gamma", "omp/b/beta", "omp/a/alpha"]);
  });

  it("lets the next model drag start after the grabbed row is deleted", async () => {
    const desk = await boot();
    opened.push(desk);
    installFetch(desk);
    await mount();
    await act(async () => button("新建模板").click());
    await fillStage("开发", "agent");
    await act(async () => setControl("模型 1", "omp/a/alpha"));
    await act(async () => button("添加模型").click());
    await act(async () => setControl("模型 2", "omp/b/beta"));
    await act(async () => button("添加模型").click());
    await act(async () => setControl("模型 3", "omp/c/gamma"));
    layoutList(".candidate-list", ".candidate-row");
    const grabbed = document.querySelectorAll<HTMLButtonElement>(".candidate-row .reorder-handle")[1];
    if (!grabbed) throw new Error("missing beta handle");
    await act(async () => {
      grabbed.dispatchEvent(pointer("pointerdown", 10, 50));
      grabbed.dispatchEvent(pointer("pointermove", 10, 10));
    });
    const remove = [...document.querySelectorAll(".candidate-row")].find((row) => row.querySelector<HTMLInputElement>("[aria-label^='模型 ']")?.value === "omp/b/beta")?.querySelector<HTMLButtonElement>("[aria-label='删除模型']");
    await act(async () => remove?.click());
    expect(modelValues()).toEqual(["omp/a/alpha", "omp/c/gamma"]);
    layoutList(".candidate-list", ".candidate-row");
    const next = document.querySelector<HTMLButtonElement>(".candidate-row .reorder-handle");
    if (!next) throw new Error("missing remaining handle");
    await act(async () => {
      next.dispatchEvent(pointer("pointerdown", 10, 10));
      next.dispatchEvent(pointer("pointermove", 10, 70));
      next.dispatchEvent(pointer("pointerup", 10, 70));
    });
    expect(modelValues()).toEqual(["omp/c/gamma", "omp/a/alpha"]);
  });

  it("does not reorder when the pointer is over a covering bar or outside a clipping scrollport", async () => {
    const desk = await boot();
    opened.push(desk);
    installFetch(desk);
    await mount();
    await act(async () => button("新建模板").click());
    await fillStage("需求", "agent");
    await addStage("人工", "human_only");
    await addStage("等待", "delay");
    await addStage("开发", "agent");
    layoutList(".template-stage-index", ".stage-index-item");
    const handle = handleFor("开发");
    const bar = document.createElement("div");
    bar.className = "topbar";
    document.body.appendChild(bar);
    const hit = document.elementFromPoint.bind(document);
    document.elementFromPoint = () => bar;
    try {
      await act(async () => {
        handle.dispatchEvent(pointer("pointerdown", 20, 140));
        handle.dispatchEvent(pointer("pointermove", 20, 10));
      });
      expect(document.querySelector(".template-stage-index [data-drop]")).toBeNull();
      await act(async () => handle.dispatchEvent(pointer("pointerup", 20, 10)));
      expect(stageOrder()).toEqual(["1:需求", "2:人工", "3:等待", "4:开发"]);
    } finally {
      document.elementFromPoint = hit;
      bar.remove();
    }

    const frame = document.querySelector(".console-frame");
    if (!(frame instanceof HTMLElement)) throw new Error("missing frame");
    const frameBox = frame.getBoundingClientRect.bind(frame);
    const computed = window.getComputedStyle.bind(window);
    frame.getBoundingClientRect = () => ({ x: 0, y: 80, left: 0, top: 80, right: 220, bottom: 220, width: 220, height: 140, toJSON() { return {}; } });
    window.getComputedStyle = ((element: Element) => element === frame
      ? { ...computed(element), overflowX: "visible", overflowY: "hidden" }
      : computed(element)) as typeof window.getComputedStyle;
    try {
      layoutList(".template-stage-index", ".stage-index-item");
      await act(async () => {
        handle.dispatchEvent(pointer("pointerdown", 20, 140));
        handle.dispatchEvent(pointer("pointermove", 20, 10));
        handle.dispatchEvent(pointer("pointerup", 20, 10));
      });
      expect(stageOrder()).toEqual(["1:需求", "2:人工", "3:等待", "4:开发"]);
      expect(document.querySelector(".template-stage-index [data-drop]")).toBeNull();
    } finally {
      frame.getBoundingClientRect = frameBox;
      window.getComputedStyle = computed;
    }
  });

  it("keeps reject targets and isolation on the existing reorder rules, and saves only the draft order", async () => {
    const desk = await boot();
    opened.push(desk);
    const connectionId = catalogConnectionFor(desk.store);
    installFetch(desk);
    await mount(connection(connectionId));
    await act(async () => button("新建模板").click());
    await act(async () => setControl("模板名称", "排序模板"));
    await fillStage("甲", "agent");
    await act(async () => setControl("模型 1", "omp/a/jia"));
    await addStage("乙", "agent");
    await act(async () => setControl("模型 1", "omp/b/yi"));
    await addStage("丙", "agent");
    await act(async () => setControl("模型 1", "omp/c/bing"));
    chooseOption("默认打回目标", "乙");
    expect((control("默认打回目标") as HTMLSelectElement).selectedOptions[0]?.textContent).toContain("乙");

    layoutList(".template-stage-index", ".stage-index-item");
    await drag(handleFor("乙"), 20, 50, 20, 10);
    expect(stageOrder()).toEqual(["1:乙", "2:甲", "3:丙"]);
    expect((control("默认打回目标") as HTMLSelectElement).selectedOptions[0]?.textContent).toContain("乙");

    layoutList(".template-stage-index", ".stage-index-item");
    await drag(handleFor("乙"), 20, 10, 20, 110);
    expect(stageOrder()).toEqual(["1:甲", "2:丙", "3:乙"]);
    expect((control("默认打回目标") as HTMLSelectElement).value).toBe("");

    layoutList(".template-stage-index", ".stage-index-item");
    await drag(handleFor("乙"), 20, 90, 20, 30);
    expect(stageOrder()).toEqual(["1:甲", "2:乙", "3:丙"]);
    expect((control("默认打回目标") as HTMLSelectElement).selectedOptions[0]?.textContent).toContain("乙");

    await act(async () => stageButton("甲").click());
    await act(async () => document.querySelector<HTMLElement>(".stage-advanced summary")?.click());
    await act(async () => isolationCheckbox().click());
    await act(async () => stageButton("乙").click());
    expect(document.body.textContent).toContain("沿用「甲」的 worktree");
    layoutList(".template-stage-index", ".stage-index-item");
    await drag(handleFor("甲"), 20, 10, 20, 70);
    expect(stageOrder()).toEqual(["1:乙", "2:甲", "3:丙"]);
    await act(async () => stageButton("乙").click());
    expect(document.body.textContent).not.toContain("沿用「甲」的 worktree");
    await act(async () => stageButton("甲").click());
    expect(document.querySelector(".stage-advanced summary")?.textContent).toContain("worktree");
    expect(isolationCheckbox().checked).toBe(true);
    expect(document.body.textContent).not.toContain("沿用「");

    await act(async () => setLabeled("选择宿主机以加载模型列表", connectionId));
    await act(async () => button("创建模板").click());
    let stages = desk.store.templates.listWorkflowStages(savedId(desk));
    expect(stages.map((stage) => stage.name)).toEqual(["乙", "甲", "丙"]);
    expect(stages.map((stage) => stage.default_reject_position)).toEqual([null, null, 0]);
    expect(stages.map((stage) => stage.isolate_workspace)).toEqual([0, 1, 0]);
    const ids = stages.map((stage) => stage.id);

    expect(document.querySelector(".reorder-handle")).toBeNull();
    expect([...document.querySelectorAll(".plain-row")].map((row) => row.textContent?.replace(/\s+/g, ""))).toEqual(["1.乙Agent", "2.甲Agent", "3.丙Agent"]);
    await act(async () => button("编辑模板").click());
    expect(stageOrder()).toEqual(["1:乙", "2:甲", "3:丙"]);
    layoutList(".template-stage-index", ".stage-index-item");
    await drag(handleFor("丙"), 20, 90, 20, 10);
    expect(stageOrder()).toEqual(["1:丙", "2:乙", "3:甲"]);
    await act(async () => button("取消").click());
    expect(desk.store.templates.listWorkflowStages(savedId(desk)).map((stage) => stage.name)).toEqual(["乙", "甲", "丙"]);
    await act(async () => button("编辑模板").click());
    expect(stageOrder()).toEqual(["1:乙", "2:甲", "3:丙"]);
    layoutList(".template-stage-index", ".stage-index-item");
    await drag(handleFor("丙"), 20, 90, 20, 10);
    await act(async () => button("保存模板").click());
    stages = desk.store.templates.listWorkflowStages(savedId(desk));
    expect(stages.map((stage) => stage.name)).toEqual(["丙", "乙", "甲"]);
    expect(stages.map((stage) => stage.id)).toEqual([ids[2], ids[0], ids[1]]);
    expect(stages.map((stage) => JSON.parse(stage.model_candidates_json))).toEqual([
      [{ provider: "omp/c/bing", modeId: null, thinkingOptionId: null }],
      [{ provider: "omp/b/yi", modeId: null, thinkingOptionId: null }],
      [{ provider: "omp/a/jia", modeId: null, thinkingOptionId: null }],
    ]);
    expect(document.querySelector(".reorder-handle")).toBeNull();
    expect([...document.querySelectorAll(".plain-row")].map((row) => row.textContent?.replace(/\s+/g, ""))).toEqual(["1.丙Agent", "2.乙Agent", "3.甲Agent"]);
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

function installFetch(desk: OpenedFolio): string[] {
  const auth = sessionFor(desk);
  const methods: string[] = [];
  const routed = async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    methods.push(method.toUpperCase());
    const path = String(input);
    const headers = new Headers(init?.headers);
    headers.set("cookie", auth.cookie);
    headers.set("origin", "http://localhost");
    headers.set("x-desk-csrf", auth.csrf);
    const response = await desk.app.request(`http://localhost${path.startsWith("http") ? new URL(path).pathname : path}`, {
      method,
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
  };
  globalThis.fetch = window.fetch = routed;
  return methods;
}

async function mount(hostConnection?: ConnectionDto) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  await act(async () => view?.render(createElement(Templates, { connections: hostConnection ? [hostConnection] : [] })));
}

function connection(id: string): ConnectionDto {
  return {
    id,
    name: "目录夹具",
    url: "ws://127.0.0.1:9/ws",
    transport: "direct",
    place: "本地",
    hasPassword: false,
    hasRelayKey: false,
    watchEnabled: false,
    injectFolioMcp: true, systemPrompt: "",
    connection: "idle",
    subscription: "none",
    freshness: "none",
    observedAt: null,
    retrying: false,
    nextRetryAt: null,
    retryAttempt: 0,
    lastError: null,
    compatWarning: null,
    agents: [],
    modelCatalog: null,
  };
}

function button(label: string): HTMLButtonElement {
  const found = buttons(label)[0];
  if (!found) throw new Error(`missing button ${label}`);
  return found;
}

function buttons(label: string): HTMLButtonElement[] {
  return [...document.querySelectorAll("button")].filter((item) => item.textContent?.trim() === label) as HTMLButtonElement[];
}

function namedButtons(label: string): HTMLButtonElement[] {
  return [...document.querySelectorAll("button")].filter((item) => item.getAttribute("aria-label") === label) as HTMLButtonElement[];
}

function control(label: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  const field = [...document.querySelectorAll("label.field")].find((item) => item.querySelector(".field-label")?.textContent?.includes(label));
  const found = field?.querySelector("input, select, textarea");
  if (!(found instanceof HTMLInputElement || found instanceof HTMLSelectElement || found instanceof HTMLTextAreaElement)) throw new Error(`missing field ${label}`);
  return found;
}

function setControl(label: string, value: string) {
  setElement(control(label), value);
}

function labeled(label: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  const found = document.querySelector(`[aria-label="${label}"]`);
  if (!(found instanceof HTMLInputElement || found instanceof HTMLSelectElement || found instanceof HTMLTextAreaElement)) throw new Error(`missing control ${label}`);
  return found;
}

function setLabeled(label: string, value: string) {
  setElement(labeled(label), value);
}

function setElement(found: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const prototype = found instanceof HTMLSelectElement ? HTMLSelectElement.prototype : found instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(found, value);
  found.dispatchEvent(new Event("input", { bubbles: true }));
  found.dispatchEvent(new Event("change", { bubbles: true }));
}

function chooseOption(label: string, text: string) {
  const select = control(label);
  if (!(select instanceof HTMLSelectElement)) throw new Error(`missing select ${label}`);
  const option = [...select.options].find((item) => item.textContent?.includes(text));
  if (!option) throw new Error(`missing option ${text}`);
  setElement(select, option.value);
}

async function fillStage(name: string, kind: string) {
  await act(async () => {
    setControl("阶段名称", name);
    setControl("阶段类型", kind);
  });
}

async function addStage(name: string, kind: string) {
  await act(async () => button("新增阶段").click());
  await fillStage(name, kind);
}

function stageButton(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>(".stage-index-select")].find((item) => item.textContent?.includes(name));
  if (!found) throw new Error(`missing stage ${name}`);
  return found;
}

function stageOrder(): string[] {
  return [...document.querySelectorAll(".stage-index-select")].map((item) => `${item.querySelector(".stage-index")?.textContent}:${item.querySelector("strong")?.textContent}`);
}

function pressedStage(): string {
  return document.querySelector(".stage-index-select[aria-pressed='true']")?.textContent ?? "";
}

function handleFor(name: string): HTMLButtonElement {
  const item = [...document.querySelectorAll(".stage-index-item")].find((entry) => entry.textContent?.includes(name));
  const handle = item?.querySelector(".reorder-handle");
  if (!(handle instanceof HTMLButtonElement)) throw new Error(`missing handle ${name}`);
  return handle;
}

function modelValues(): string[] {
  return [...document.querySelectorAll<HTMLInputElement | HTMLSelectElement>(".candidate-row [aria-label^='模型 ']")].map((item) => item.value);
}

function modelDown(model: string): HTMLButtonElement | null {
  const row = [...document.querySelectorAll(".candidate-row")].find((item) => item.querySelector<HTMLInputElement | HTMLSelectElement>("[aria-label^='模型 ']")?.value === model);
  const button = row?.querySelector("[aria-label='下移模型']");
  return button instanceof HTMLButtonElement ? button : null;
}

function isolationCheckbox(): HTMLInputElement {
  const label = [...document.querySelectorAll("label")].find((item) => item.textContent?.includes("创建 worktree") || item.textContent?.includes("Create a worktree"));
  const input = label?.querySelector("input");
  if (!(input instanceof HTMLInputElement)) throw new Error("missing isolation checkbox");
  return input;
}

function savedId(desk: OpenedFolio): string {
  const template = desk.store.templates.listWorkflowTemplates().find((item) => item.name === "排序模板");
  if (!template) throw new Error("missing saved template");
  return template.id;
}

function pointer(type: string, x: number, y: number): PointerEvent {
  return new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, button: 0 });
}

function box(element: HTMLElement, left: number, top: number, width: number, height: number) {
  element.getBoundingClientRect = () => ({
    x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON() { return {}; },
  });
}

function layoutList(listSelector: string, itemSelector: string) {
  const list = document.querySelector(listSelector);
  if (!(list instanceof HTMLElement)) throw new Error(`missing list ${listSelector}`);
  const items = [...list.querySelectorAll<HTMLElement>(itemSelector)];
  items.forEach((item, index) => box(item, 0, index * 40, 200, 40));
  box(list, 0, 0, 220, Math.max(200, items.length * 40));
}

async function drag(handle: HTMLElement, fromX: number, fromY: number, toX: number, toY: number) {
  await act(async () => {
    handle.dispatchEvent(pointer("pointerdown", fromX, fromY));
    handle.dispatchEvent(pointer("pointermove", toX, toY));
    handle.dispatchEvent(pointer("pointerup", toX, toY));
  });
}
