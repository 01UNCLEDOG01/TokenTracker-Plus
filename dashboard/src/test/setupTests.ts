// Guard jest-dom and localStorage shims by runtime globals so pure unit tests
// can run in lightweight Node workers without paying JSDOM startup cost.
if (typeof document !== "undefined") {
  await import("@testing-library/jest-dom/vitest");
}

if (typeof window !== "undefined") {
  let storageWorks = false;
  try {
    const probe = "__tt_storage_probe__";
    globalThis.localStorage?.setItem(probe, "1");
    globalThis.localStorage?.removeItem(probe);
    storageWorks = true;
  } catch {
    storageWorks = false;
  }
  if (!storageWorks && window.localStorage) {
    try {
      Object.setPrototypeOf(window.localStorage, window.Storage.prototype);
    } catch {
      /* read-only prototype */
    }
    Object.defineProperty(globalThis, "localStorage", {
      value: window.localStorage,
      configurable: true,
    });
  }
}

// 语言包已按语言拆 chunk（生产环境异步加载）：测试里预载默认语言，保证 copy()
// 在用例开始前就能同步返回中文，断言与旧行为一致。
const { ensureCopyLocale } = await import("../lib/copy");
// 测试里预载全部语言：生产是按语言按需加载，但用例大量同步 setCopyLocale + 断言，
// 预载后与旧行为一致（每个语言包只有几十 KB，测试内存无压力）。
await Promise.all(["zh-CN", "zh-TW", "ja", "ko", "de"].map((locale) => ensureCopyLocale(locale)));
