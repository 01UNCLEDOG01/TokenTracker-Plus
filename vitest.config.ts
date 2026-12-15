/**
 * 仓库根目录的 vitest 配置：这是一个「入口守卫」，不是第二套测试配置。
 *
 * vitest 只认工作目录下的配置。有人在仓库根（或更上一级工作区目录）敲
 * `npx vitest` 时，默认通配会把 dashboard 之外的目录也扫进来；历史快照里
 * 更是带着整套旧测试文件。这里直接中止并指向正确入口，避免出现
 * 「范围被悄悄缩小 → 报出一份会被误读成全量通过的绿结果」。
 *
 * 真正的 dashboard 测试配置在 dashboard/vitest.config.ts，
 * 权威跑法：cd dashboard && npm test（等价 npm --prefix dashboard test）。
 */
import { assertCorrectTestEntry } from "./scripts/test-entry-guard.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.dirname(fileURLToPath(import.meta.url));
const dashboardRoot = path.join(repoRoot, "dashboard");

assertCorrectTestEntry({ cwd: process.cwd(), dashboardRoot, repoRoot });

export default {
  test: {
    // 走到这里说明调用方确实从 dashboard 目录启动了（例如显式 --config）。
    // 用例范围仍由 dashboard/vitest.config.ts 的 include 决定。
    include: ["dashboard/src/**/*.test.{js,jsx,ts,tsx}"],
    root: dashboardRoot,
  },
};
