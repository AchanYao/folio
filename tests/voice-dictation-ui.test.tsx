// @vitest-environment happy-dom
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentMention } from "../shared/dto/collaboration.js";
import type { HostControlFeaturesDto } from "../shared/dto/workspace-controls.js";
import { int16ToBase64, resampleFloat32ToPcm16, splitPcm16Chunks } from "../client/src/features/voice/pcm.js";
import { insertDictationText } from "../client/src/features/voice/text-insert.js";
import { AudioCaptureError, type AudioCaptureCallbacks, type BrowserAudioCapture } from "../client/src/features/voice/audio-capture.js";
import { useComposerDictation } from "../client/src/features/voice/use-voice-dictation.js";
import { DictationMicButton, DictationOverlayBar } from "../client/src/features/voice/dictation-controls.js";
import { DailyControlBar } from "../client/src/features/workspace-controls/daily-control-bar.js";
import { ModelConfigPopover } from "../client/src/features/workspace-controls/model-config-popover.js";
import { WorkspaceHeader } from "../client/src/features/workspace-controls/workspace-header.js";

const roots: Array<{ root: Root; host: HTMLDivElement }> = [];

function mount(node: ReturnType<typeof createElement>): HTMLDivElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(node);
  });
  roots.push({ root, host });
  return host;
}

function makeFeatures(patch: Partial<HostControlFeaturesDto> = {}): HostControlFeaturesDto {
  return {
    unarchiveAgent: true,
    uploadedImageAttachments: true,
    agentConfigApply: true,
    providerSwitching: true,
    nonAgentMessageQueue: true,
    timelineRewindOperations: true,
    providerSubagents: true,
    workspaceArchiveWarnings: true,
    workspaceArchiveUndo: true,
    workspaceRecovery: true,
    agentForkContext: true,
    dictation: true,
    realtimeVoice: false,
    workspaceTerminals: false,
    ...patch,
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const item of roots.splice(0)) {
    act(() => item.root.unmount());
    item.host.remove();
  }
});

describe("voice PCM & lossless cursor insertion helpers", () => {
  it("resamples Float32 audio to 16kHz PCM16, chunks <= 32KB, and base64-encodes", () => {
    const input = new Float32Array(48000);
    for (let i = 0; i < input.length; i += 1) input[i] = Math.sin((2 * Math.PI * 440 * i) / 48000);
    const pcm = resampleFloat32ToPcm16(input, 48000, 16000);
    expect(pcm.length).toBe(16000);
    const chunks = splitPcm16Chunks(new Int16Array(35000), 16000);
    expect(chunks.map((c) => c.length)).toEqual([16000, 16000, 3000]);
    const b64 = int16ToBase64(new Int16Array([0, 32767, -32768]));
    expect(b64).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(b64.length % 4).toBe(0);
  });

  it("inserts dictated text at caret, replaces selection, appends on null selection, and shifts mentions", () => {
    expect(insertDictationText("hello world", { start: 5, end: 5 }, " brave")).toEqual({
      text: "hello brave world",
      caret: 11,
      mentions: [],
    });
    expect(insertDictationText("hello world", { start: 6, end: 11 }, "Folio")).toEqual({
      text: "hello Folio",
      caret: 11,
      mentions: [],
    });
    expect(insertDictationText("draft ", null, "end")).toEqual({
      text: "draft end",
      caret: 9,
      mentions: [],
    });

    const mentions: CommentMention[] = [
      { stageId: "stg_1", label: "@审查", start: 0, end: 3 },
      { stageId: "stg_2", label: "@部署", start: 6, end: 9 },
    ];
    const shifted = insertDictationText("@审查 请 @部署", { start: 5, end: 5 }, "立即", mentions);
    expect(shifted.text).toBe("@审查 请立即 @部署");
    expect(shifted.caret).toBe(7);
    expect(shifted.mentions).toEqual([
      { stageId: "stg_1", label: "@审查", start: 0, end: 3 },
      { stageId: "stg_2", label: "@部署", start: 8, end: 11 },
    ]);
  });
});

describe("useComposerDictation + DailyControlBar", () => {
  function DictationHarness({
    initial = "前缀 后缀",
    dictationSupported = true,
    isSecure = true,
    captureFactory,
  }: {
    initial?: string;
    dictationSupported?: boolean;
    isSecure?: boolean;
    captureFactory: (cb: AudioCaptureCallbacks) => BrowserAudioCapture;
  }) {
    const [text, setText] = useState(initial);
    const ref = useRef<HTMLTextAreaElement | null>(null);
    const dictation = useComposerDictation({
      enabled: true,
      connectionId: "con_1",
      dictationSupported,
      scopeKey: "scope_1",
      textareaRef: ref,
      value: text,
      onApplyText: (next) => setText(next),
      captureFactory,
      isSecureContextOverride: isSecure,
    });
    return createElement(
      "div",
      null,
      createElement("textarea", {
        ref,
        value: text,
        onChange: (e: { target: { value: string } }) => setText(e.target.value),
      }),
      createElement(DailyControlBar, {
        connectionId: "con_1",
        running: true,
        modelConfig: { provider: "antigravity", modelId: "gemini-4-neon", modeId: "default", thinkingOptionId: "high" },
        usage: { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 100, totalCostUsd: 0, contextWindowUsedTokens: 156000, contextWindowMaxTokens: 200000 },
        turnBehavior: "queue",
        onTurnBehaviorChange: () => {},
        onStop: () => {},
        dictation,
      }),
    );
  }

  it("completes click-to-dictate flow, inserts at caret without overwriting draft, and ignores Space key", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/dictation/start")) {
        return new Response(JSON.stringify({ dictationId: "dct_ui_1", format: "audio/pcm;rate=16000;bits=16", maxDurationMs: 180000, idleTimeoutMs: 15000, chunkMaxBytes: 131072 }), { status: 201 });
      }
      if (url.endsWith("/chunks")) {
        return new Response(JSON.stringify({ ok: true, seq: 0, ackSeq: 0 }), { status: 200 });
      }
      if (url.endsWith("/finish")) {
        return new Response(JSON.stringify({ dictationId: "dct_ui_1", text: "插入内容" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    let captureCbs: AudioCaptureCallbacks | null = null;
    const stopSpy = vi.fn(async (opts?: { flush?: boolean }) => {
      if (opts?.flush) captureCbs?.onPcmSegment(int16ToBase64(new Int16Array([10, 20])));
    });
    const host = mount(createElement(DictationHarness, {
      captureFactory: (cb) => {
        captureCbs = cb;
        return { start: async () => undefined, stop: stopSpy };
      },
    }));

    const ta = host.querySelector("textarea")!;
    act(() => {
      ta.focus();
      ta.setSelectionRange(3, 3);
      ta.dispatchEvent(new Event("select"));
    });

    // Spacebar press/hold NEVER starts dictation
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", repeat: true }));
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", repeat: true }));
    });
    expect(host.querySelector(".ws-dictation-bar")).toBeNull();

    // IME composition lifecycle preserves zero conflict
    act(() => {
      ta.dispatchEvent(new CompositionEvent("compositionstart"));
      ta.dispatchEvent(new CompositionEvent("compositionend"));
    });

    // Click mic button
    const micBtn = host.querySelector<HTMLButtonElement>(".ws-mic-btn")!;
    expect(micBtn).not.toBeNull();
    await act(async () => {
      micBtn.click();
    });
    expect(host.querySelector(".ws-dictation-bar")?.getAttribute("data-phase")).toBe("recording");

    // Click confirm insert
    const confirmBtn = host.querySelector<HTMLButtonElement>(".ws-dict-confirm")!;
    await act(async () => {
      confirmBtn.click();
    });
    expect(ta.value).toBe("前缀 插入内容后缀");
    expect(stopSpy).toHaveBeenCalledWith({ flush: true });
    expect(host.querySelector(".ws-dictation-bar")).toBeNull();
  });

  it("handles zero-chunk confirm by canceling and showing empty state without calling /finish", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(url);
      if (url.endsWith("/start")) {
        return new Response(JSON.stringify({ dictationId: "dct_empty", format: "audio/pcm;rate=16000;bits=16", maxDurationMs: 180000, idleTimeoutMs: 15000, chunkMaxBytes: 131072 }), { status: 201 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    const host = mount(createElement(DictationHarness, {
      initial: "保留草稿",
      captureFactory: () => ({ start: async () => undefined, stop: async () => undefined }),
    }));
    await act(async () => {
      host.querySelector<HTMLButtonElement>(".ws-mic-btn")!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>(".ws-dict-confirm")!.click();
    });
    expect(urls.some((u) => u.endsWith("/finish"))).toBe(false);
    expect(urls.some((u) => u.endsWith("/cancel"))).toBe(true);
    expect(host.querySelector(".ws-dictation-bar")?.getAttribute("data-phase")).toBe("empty");
    expect(host.querySelector("textarea")!.value).toBe("保留草稿");
  });

  it("cancels cleanly during delayed getUserMedia without calling /start and degrades cleanly on insecure/denied/unsupported", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    // 1. Insecure context shows dashed clickable button and warning strip
    const insecureHost = mount(createElement(DictationHarness, {
      isSecure: false,
      captureFactory: () => ({ start: async () => undefined, stop: async () => undefined }),
    }));
    const insecureMic = insecureHost.querySelector<HTMLButtonElement>(".ws-mic-btn")!;
    expect(insecureMic.getAttribute("data-state")).toBe("insecure");
    expect(insecureMic.getAttribute("aria-disabled")).toBe("true");
    act(() => insecureMic.click());
    expect(insecureHost.querySelector(".ws-dictation-bar")?.getAttribute("data-tone")).toBe("warning");
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Unsupported host hides mic button completely
    const hiddenHost = mount(createElement(DictationHarness, {
      dictationSupported: false,
      captureFactory: () => ({ start: async () => undefined, stop: async () => undefined }),
    }));
    expect(hiddenHost.querySelector(".ws-mic-btn")).toBeNull();

    // 3. Cancel during delayed getUserMedia stops tracks & never calls /start
    let resolveMic: (() => void) | null = null;
    const stopSpy = vi.fn(async () => undefined);
    const delayedHost = mount(createElement(DictationHarness, {
      captureFactory: () => ({
        start: () => new Promise<void>((resolve) => { resolveMic = resolve; }),
        stop: stopSpy,
      }),
    }));
    act(() => {
      delayedHost.querySelector<HTMLButtonElement>(".ws-mic-btn")!.click();
    });
    expect(delayedHost.querySelector(".ws-dictation-bar")?.getAttribute("data-phase")).toBe("requesting_mic");
    act(() => {
      delayedHost.querySelector<HTMLButtonElement>(".ws-dict-cancel")!.click();
    });
    await act(async () => {
      resolveMic?.();
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(stopSpy).toHaveBeenCalled();

    // 4. Permission denied enters danger error state with retry button
    const deniedHost = mount(createElement(DictationHarness, {
      captureFactory: () => ({
        start: async () => { throw new AudioCaptureError("permission_denied"); },
        stop: async () => undefined,
      }),
    }));
    await act(async () => {
      deniedHost.querySelector<HTMLButtonElement>(".ws-mic-btn")!.click();
    });
    expect(deniedHost.querySelector(".ws-dictation-bar")?.getAttribute("data-tone")).toBe("danger");
    expect(deniedHost.querySelector(".ws-dict-retry")).not.toBeNull();
  });

  it("enters near_limit warning tone in the final 15s and auto-confirms at maxDurationMs", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/start")) {
        return new Response(JSON.stringify({ dictationId: "dct_limit", format: "audio/pcm;rate=16000;bits=16", maxDurationMs: 20_000, idleTimeoutMs: 15000, chunkMaxBytes: 131072 }), { status: 201 });
      }
      if (url.endsWith("/chunks")) {
        return new Response(JSON.stringify({ ok: true, seq: 0, ackSeq: 0 }), { status: 200 });
      }
      if (url.endsWith("/finish")) {
        return new Response(JSON.stringify({ dictationId: "dct_limit", text: "到时自动插入" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    let cbs: AudioCaptureCallbacks | null = null;
    const host = mount(createElement(DictationHarness, {
      initial: "原文：",
      captureFactory: (cb) => {
        cbs = cb;
        return {
          start: async () => undefined,
          stop: async (opts) => {
            if (opts?.flush) cbs?.onPcmSegment(int16ToBase64(new Int16Array([1, 2])));
          },
        };
      },
    }));

    await act(async () => {
      host.querySelector<HTMLButtonElement>(".ws-mic-btn")!.click();
    });
    expect(host.querySelector(".ws-dictation-bar")?.getAttribute("data-phase")).toBe("recording");

    // Advance 6s (20 - 6 = 14s <= 15s -> near_limit warning tone)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(host.querySelector(".ws-dictation-bar")?.getAttribute("data-phase")).toBe("near_limit");
    expect(host.querySelector(".ws-dictation-bar")?.getAttribute("data-tone")).toBe("warning");

    // Advance remaining 14s -> auto-confirm inserts text without discarding!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(host.querySelector("textarea")!.value).toBe("原文：到时自动插入");
    expect(host.querySelector(".ws-dictation-bar")).toBeNull();
  });

  it("renders folded CTX card and 6px alert dot on readOnly ModelConfigPopover and realtime voice link only on free WorkspaceHeader", () => {
    const popoverHost = mount(createElement(ModelConfigPopover, {
      connectionId: "con_1",
      readOnly: true,
      current: { provider: "antigravity", modelId: "gemini-4-neon", modeId: "default", thinkingOptionId: "high" },
      providers: [],
      usage: { inputTokens: 1000, cachedInputTokens: 842, outputTokens: 50, totalCostUsd: 0, contextWindowUsedTokens: 185000, contextWindowMaxTokens: 200000 },
    }));
    const capsule = popoverHost.querySelector<HTMLButtonElement>(".ws-model-capsule.ws-model-readonly")!;
    expect(capsule.querySelector(".ws-model-ctx-dot.danger")).not.toBeNull();
    act(() => capsule.click());
    expect(popoverHost.querySelector(".ws-pop-ctx-block")?.textContent).toContain("93%");
    expect(popoverHost.querySelector(".ws-pop-ctx-block")?.textContent).toContain("84.2%");

    // Free WorkspaceHeader with realtimeVoice + paseoUrl renders external link
    const freeWithUrl = mount(createElement(WorkspaceHeader, {
      mode: "free",
      connectionId: "con_1",
      connectionName: "Mac",
      workspace: { id: "ws_1", name: "repo", title: "Repo", branch: "main", paseoUrl: "https://paseo.example/h/srv/workspace/ws_1" },
      agents: [],
      activeAgentId: null,
      managedTaskOwner: null,
      hostFeatures: makeFeatures({ realtimeVoice: true }),
      providers: [],
      onSelectWorkspace: () => {},
      onSelectAgent: () => {},
      onRefresh: () => {},
    }));
    act(() => freeWithUrl.querySelector<HTMLButtonElement>(".ws-more-btn")!.click());
    const link = freeWithUrl.querySelector<HTMLAnchorElement>("a.ws-realtime-voice-item");
    expect(link?.getAttribute("href")).toBe("https://paseo.example/h/srv/workspace/ws_1");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");

    // Free WorkspaceHeader without paseoUrl renders honest disabled item (no fake link)
    const freeNoUrl = mount(createElement(WorkspaceHeader, {
      mode: "free",
      connectionId: "con_1",
      connectionName: "Mac",
      workspace: { id: "ws_1", name: "repo", title: "Repo", branch: "main", paseoUrl: null },
      agents: [],
      activeAgentId: null,
      managedTaskOwner: null,
      hostFeatures: makeFeatures({ realtimeVoice: true }),
      providers: [],
      onSelectWorkspace: () => {},
      onSelectAgent: () => {},
      onRefresh: () => {},
    }));
    act(() => freeNoUrl.querySelector<HTMLButtonElement>(".ws-more-btn")!.click());
    expect(freeNoUrl.querySelector("a.ws-realtime-voice-item")).toBeNull();
    expect(freeNoUrl.querySelector("[aria-disabled='true'].ws-realtime-voice-item")).not.toBeNull();

    // Task mode NEVER renders realtime voice entry
    const taskMode = mount(createElement(WorkspaceHeader, {
      mode: "task",
      connectionId: "con_1",
      connectionName: "Mac",
      workspace: { id: "ws_1", name: "repo", title: "Repo", branch: "main", paseoUrl: "https://paseo.example/h/srv/workspace/ws_1" },
      agents: [],
      activeAgentId: null,
      managedTaskOwner: null,
      hostFeatures: makeFeatures({ realtimeVoice: true }),
      providers: [],
      onSelectWorkspace: () => {},
      onSelectAgent: () => {},
      onRefresh: () => {},
    }));
    act(() => taskMode.querySelector<HTMLButtonElement>(".ws-more-btn")!.click());
    expect(taskMode.querySelector(".ws-realtime-voice-item")).toBeNull();
  });

  it("guards confirm() against synchronous double-click re-entry so flush and /finish each run only once", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(url);
      if (url.endsWith("/start")) {
        return new Response(JSON.stringify({ dictationId: "dct_dbl", format: "audio/pcm;rate=16000;bits=16", maxDurationMs: 180000, idleTimeoutMs: 15000, chunkMaxBytes: 131072 }), { status: 201 });
      }
      if (url.endsWith("/chunks")) {
        return new Response(JSON.stringify({ ok: true, seq: 0, ackSeq: 0 }), { status: 200 });
      }
      if (url.endsWith("/finish")) {
        return new Response(JSON.stringify({ dictationId: "dct_dbl", text: "双击防重入文本" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    let cbs: AudioCaptureCallbacks | null = null;
    let releaseFlush: (() => void) | null = null;
    const stopSpy = vi.fn(async (opts?: { flush?: boolean }) => {
      if (opts?.flush) {
        await new Promise<void>((resolve) => { releaseFlush = resolve; });
        cbs?.onPcmSegment(int16ToBase64(new Int16Array([7, 8])));
      }
    });

    const host = mount(createElement(DictationHarness, {
      initial: "草稿：",
      captureFactory: (cb) => {
        cbs = cb;
        return { start: async () => undefined, stop: stopSpy };
      },
    }));

    await act(async () => {
      host.querySelector<HTMLButtonElement>(".ws-mic-btn")!.click();
    });
    expect(host.querySelector(".ws-dictation-bar")?.getAttribute("data-phase")).toBe("recording");

    const confirmBtn = host.querySelector<HTMLButtonElement>(".ws-dict-confirm")!;
    // Trigger two confirm clicks synchronously in the same tick before useEffect updates phaseRef
    act(() => {
      confirmBtn.click();
      confirmBtn.click();
    });
    await act(async () => {
      releaseFlush?.();
    });

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(calls.filter((u) => u.endsWith("/finish"))).toHaveLength(1);
    expect(calls.filter((u) => u.endsWith("/cancel"))).toHaveLength(0);
    expect(host.querySelector("textarea")!.value).toBe("草稿：双击防重入文本");
    expect(host.querySelector(".ws-dictation-bar")).toBeNull();
  });

  it("binds caret selection and IME listeners when textarea mounts after enabled is already true (Portal delayed mount)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/start")) {
        return new Response(JSON.stringify({ dictationId: "dct_portal", format: "audio/pcm;rate=16000;bits=16", maxDurationMs: 180000, idleTimeoutMs: 15000, chunkMaxBytes: 131072 }), { status: 201 });
      }
      if (url.endsWith("/chunks")) {
        return new Response(JSON.stringify({ ok: true, seq: 0, ackSeq: 0 }), { status: 200 });
      }
      if (url.endsWith("/finish")) {
        return new Response(JSON.stringify({ dictationId: "dct_portal", text: "延迟挂载" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    let cbs: AudioCaptureCallbacks | null = null;
    function DelayedPortalHarness() {
      const [mounted, setMounted] = useState(false);
      const [val, setVal] = useState("前缀 后缀");
      const ref = useRef<HTMLTextAreaElement | null>(null);
      const dictation = useComposerDictation({
        enabled: true,
        connectionId: "con_1",
        dictationSupported: true,
        scopeKey: "task:portal",
        textareaRef: ref,
        value: val,
        onApplyText: (nextText) => setVal(nextText),
        captureFactory: (cb) => {
          cbs = cb;
          return {
            start: async () => undefined,
            stop: async (opts) => {
              if (opts?.flush) cbs?.onPcmSegment(int16ToBase64(new Int16Array([3, 4])));
            },
          };
        },
        isSecureContextOverride: true,
      });
      return createElement("div", null,
        createElement("button", { type: "button", className: "mount-portal-btn", onClick: () => setMounted(true) }, "mount"),
        mounted ? createElement("textarea", { ref, value: val, onChange: (e) => setVal((e.target as HTMLTextAreaElement).value) }) : null,
        createElement(DictationMicButton, { controller: dictation }),
        dictation.isOverlayOpen ? createElement(DictationOverlayBar, { controller: dictation }) : null,
      );
    }

    const host = mount(createElement(DelayedPortalHarness));
    expect(host.querySelector("textarea")).toBeNull();

    // Mount textarea on a subsequent render while enabled stayed true
    act(() => {
      host.querySelector<HTMLButtonElement>(".mount-portal-btn")!.click();
    });
    const ta = host.querySelector("textarea")!;
    expect(ta).not.toBeNull();

    // Record caret at index 3 and then blur (simulating mobile tap focus loss)
    act(() => {
      ta.focus();
      ta.setSelectionRange(3, 3);
      ta.dispatchEvent(new Event("select"));
      ta.blur();
    });

    // Verify IME listener is bound: during composition, mic mousedown does NOT preventDefault
    const micBtn = host.querySelector<HTMLButtonElement>(".ws-mic-btn")!;
    act(() => {
      ta.dispatchEvent(new CompositionEvent("compositionstart"));
    });
    const mdDuringIme = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => {
      micBtn.dispatchEvent(mdDuringIme);
    });
    expect(mdDuringIme.defaultPrevented).toBe(false);

    act(() => {
      ta.dispatchEvent(new CompositionEvent("compositionend"));
    });
    const mdAfterIme = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => {
      micBtn.dispatchEvent(mdAfterIme);
    });
    expect(mdAfterIme.defaultPrevented).toBe(true);

    // Start + confirm inserts at saved caret 3 rather than appending at end
    await act(async () => {
      micBtn.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>(".ws-dict-confirm")!.click();
    });
    expect(ta.value).toBe("前缀 延迟挂载后缀");
  });
});
