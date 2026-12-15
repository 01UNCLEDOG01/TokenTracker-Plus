/**
 * scripts/test-entry-guard.mjs
 *
 * 共享的「测试入口守卫」。用途：当 vitest 被启动在**不属于任何测试套件的目录**
 * 时（仓库父级工作区目录、仓库根目录），立刻中止并指向正确入口。
 *
 * 为什么必须有它：
 *   1) 工作区父目录里放着历史仓库快照（archive/tt-closeout-verify-20261129 等），
 *      快照自带 851 份 .test.js 文件。vitest 默认 include 是「双星号 + 任意路径」
 *      形式的 .test.js 通配，在错误目录启动会把这些旧副本一起收进来，产生与
 *      现役代码无关的假红（本机实测 54 个红在 "localStorage is not defined"，
 *      缺 jsdom 环境）。
 *   2) 更危险的是「悄悄缩小范围」：如果配置把 root 钉到 dashboard 并只跑
 *      dashboard/src 的用例，就会输出一份「31/31 通过」的绿结果，而那份绿只
 *      覆盖了一个文件的一组用例 —— 极易被误读成「全量通过」。本守卫把这种
 *      情况从「绿色的假象」改成「显式失败 + 正确入口」。
 *
 * 权威入口（工作目录 = 拥有该套件的目录）：
 *   · Dashboard 前端用例  cd <repo>/dashboard && npm test   （等价 npm --prefix dashboard test）
 *   · Node 后端用例       cd <repo> && npm test             （test:fast / test:all 为分档）
 *   · 文档与 About 真值   cd <repo> && npm run validate:fast
 *
 * 本文件只做一件事：判断 + 提示 + 中止。不执行任何测试，不改任何文件。
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根（scripts 的上一级）。 */
export const REPO_ROOT = path.resolve(SELF_DIR, "..");
/** dashboard 子项目根。 */
export const DASHBOARD_ROOT = path.join(REPO_ROOT, "dashboard");

function normalize(p) {
  return path.resolve(p).replace(/[\\/]+$/, "").toLowerCase();
}

/**
 * @param {object} options
 * @param {string} options.cwd              进程当前工作目录
 * @param {string} [options.dashboardRoot]  dashboard 子项目根，默认用仓库内的
 * @param {string} [options.repoRoot]       仓库根，默认用仓库内的
 * @returns {void} 目录正确时直接返回；否则打印指引并以非零码中止
 */
export function assertCorrectTestEntry({ cwd, dashboardRoot = DASHBOARD_ROOT, repoRoot = REPO_ROOT } = {}) {
  const current = normalize(cwd || process.cwd());
  if (current === normalize(dashboardRoot)) return; // 权威目录，交给 dashboard 自己的配置

  const entries = [
    `Dashboard 前端用例（vitest）  cd "${dashboardRoot}" && npm test`,
    `                              等价：npm --prefix dashboard test`,
    `Node 后端用例（node --test）  cd "${repoRoot}" && npm test`,
    `                              分档：npm run test:fast / npm run test:all`,
    `文档与 About 真值门禁         cd "${repoRoot}" && npm run validate:fast`,
  ].join("\n");

  process.stderr.write(
    [
      "",
      "✖ 测试入口不对：vitest 被启动在",
      `    ${cwd}`,
      "  这里不是任何测试套件的归属目录。",
      "",
      "  为什么不自动跑：",
      "   · 上一级工作区目录里放着历史仓库快照（含 851 份旧 .test.js），",
      "     一起收进来会产生与现役代码无关的假红；",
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
  process.exit(1);
}
