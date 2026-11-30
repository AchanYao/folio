// Existing UI regressions assert Chinese copy; tests for negotiation override this browser preference.
if (typeof window !== "undefined") {
  Object.defineProperty(window.navigator, "languages", { configurable: true, get: () => ["zh-CN"] });
}
