/**
 * scripts/test-entry-guard.mjs
 *
 * 共享的「测试入口守卫」。用途：当 vitest 被启动在**不属于任何测试套件的目录**
 * 时（如仓库父级工作区目录或仓库根目录，且未显式通过 `--config` 指定
 * dashboard 配置），立刻中止并指向正确入口。
 *
 * 为什么必须有它：
 *   1) 上级目录或无关目录可能存在历史备份/多工作树副本，vitest 默认 include
 *      会在错误目录扫描到不属于当前套件的测试文件，产生假红或越界执行。
 *   2) 更危险的是「悄悄缩小范围」：如果根配置擅自把 root 钉到子目录并输出
 *      局部通过统计，极易被误读成「全量通过」。本守卫将无归属启动改为
 *      「显式失败 + 正确入口」。
 *   3) 显式 `--config <path>`（或 `--config=<path>`）指向 dashboard 的
 *      vitest.config.* 时，允许作为等价显式入口放行，但仍需保证其生效范围
 *      就是 dashboard 自身配置。
 *
 * 权威入口（工作目录 = 拥有该套件的目录）：
 *   · Dashboard 前端用例  cd <repo>/dashboard && npm test   （等价 npm --prefix dashboard test）
 *   · Node 后端用例       cd <repo> && npm test             （test:fast / test:all 为分档）
 *   · 文档与 About 真值   cd <repo> && npm run validate:fast
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根（scripts 的上一级）。 */
export const REPO_ROOT = path.resolve(SELF_DIR, "..");
/** dashboard 子项目根。 */
export const DASHBOARD_ROOT = path.join(REPO_ROOT, "dashboard");

export function normalizePathForCompare(p, platform = process.platform) {
  const resolved = path.resolve(String(p || "")).replace(/[\\/]+$/, "");
  const unified = resolved.replace(/\\/g, "/");
  return platform === "win32" ? unified.toLowerCase() : unified;
}

export function extractExplicitConfigPath(argv = process.argv, cwd = process.cwd()) {
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] || "");
    if (arg === "--config" || arg === "-c") {
      const next = args[i + 1];
      if (next && !String(next).startsWith("-")) {
        return path.resolve(cwd, String(next));
      }
    } else if (arg.startsWith("--config=")) {
      const val = arg.slice("--config=".length).trim();
      if (val) return path.resolve(cwd, val);
    } else if (arg.startsWith("-c=")) {
      const val = arg.slice("-c=".length).trim();
      if (val) return path.resolve(cwd, val);
    }
  }
  return null;
}

export function isAllowedTestEntry({
  cwd = process.cwd(),
  argv = process.argv,
  dashboardRoot = DASHBOARD_ROOT,
  platform = process.platform,
} = {}) {
  const current = normalizePathForCompare(cwd, platform);
  const expectedDashboard = normalizePathForCompare(dashboardRoot, platform);
  if (current === expectedDashboard) return true;

  const explicitConfig = extractExplicitConfigPath(argv, cwd);
  if (explicitConfig) {
    const configDir = normalizePathForCompare(path.dirname(explicitConfig), platform);
    if (configDir === expectedDashboard) return true;
  }
  return false;
}

/**
 * @param {object} options
 * @param {string} [options.cwd]            进程当前工作目录
 * @param {string[]} [options.argv]         进程参数列表（用于识别显式 --config）
 * @param {string} [options.dashboardRoot]  dashboard 子项目根，默认用仓库内的
 * @param {string} [options.repoRoot]       仓库根，默认用仓库内的
 * @param {string} [options.platform]       目标平台（默认 process.platform）
 * @param {(code: number) => void} [options.exit]
 * @param {(text: string) => void} [options.writeErr]
 * @returns {void}
 */
export function assertCorrectTestEntry({
  cwd = process.cwd(),
  argv = process.argv,
  dashboardRoot = DASHBOARD_ROOT,
  repoRoot = REPO_ROOT,
  platform = process.platform,
  exit = (code) => process.exit(code),
  writeErr = (text) => process.stderr.write(text),
} = {}) {
  if (isAllowedTestEntry({ cwd, argv, dashboardRoot, platform })) return;

  const entries = [
    `Dashboard 前端用例（vitest）  cd "${dashboardRoot}" && npm test`,
    `                              等价：npm --prefix dashboard test`,
    `                              或显式：npx vitest run --config dashboard/vitest.config.ts`,
    `Node 后端用例（node --test）  cd "${repoRoot}" && npm test`,
    `                              分档：npm run test:fast / npm run test:all`,
    `文档与 About 真值门禁         cd "${repoRoot}" && npm run validate:fast`,
  ].join("\n");

  writeErr(
    [
      "",
      "✖ 测试入口不对：vitest 被启动在",
      `    ${cwd}`,
      "  这里不是任何测试套件的归属目录（且未显式指向 dashboard 配置）。",
      "",
      "  为什么不自动跑：",
      "   · 错误目录可能扫描到不属于当前套件的旧副本或跨目录文件，产生假红；",
      "   · 把范围悄悄缩小到某个子集再报「N/N 通过」，会被误读成「全量通过」——",
      "     这比直接报错更危险。",
      "",
      "  请用正确入口（工作目录 = 拥有该套件的目录）：",
      entries,
      "",
      "  已中止本次运行：未执行任何用例，也没有产生任何通过/失败统计。",
      "",
    ].join("\n"),
  );
  exit(1);
}
