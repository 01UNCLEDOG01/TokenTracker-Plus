"use strict";

// 拾蜜福利的自主性契约（堂主 2027-01-02 裁定，docs/design/BENEFITS-DECISION.md）。
//
// 这份测试只守一件事：福利功能不得再回到「把第三方命令行当运行时」的做法。
// 它不评判用量数据源（Magpie 的本地网关账本仍可作为用量来源被解析），只看
// 福利领取这条链路上还有没有外部可执行文件、外部账户接口或服务端领取路由。

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const WELFARE_ROOTS = [
  path.join(ROOT, "src", "lib", "nectarlet"),
  path.join(ROOT, "dashboard", "src", "nectarlet"),
];

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(js|jsx|ts|tsx|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test("福利链路没有外部 CLI 依赖", () => {
  assert.equal(fs.existsSync(path.join(ROOT, "src", "lib", "nectarlet", "magpie.js")), false,
    "第三方 CLI 适配层必须移除，而不是留着备用");
  assert.equal(fs.existsSync(path.join(ROOT, "src", "lib", "nectarlet", "checkin.js")), false,
    "签到处理器不应再由外部进程驱动");

  const offenders = [];
  for (const file of WELFARE_ROOTS.flatMap((dir) => walk(dir))) {
    const text = fs.readFileSync(file, "utf8");
    if (/findMagpie|collectMagpie|magpie\.exe|magpie\.com|\baccounts\s+checkin\b/i.test(text)) {
      offenders.push(path.relative(ROOT, file));
    }
  }
  assert.deepEqual(offenders, [], "福利代码不得查找、调用或探测第三方 CLI");
});

test("本地服务不再暴露福利领取路由", () => {
  const api = fs.readFileSync(path.join(ROOT, "src", "lib", "local-api.js"), "utf8");
  assert.doesNotMatch(api, /perks-checkin/);
  assert.doesNotMatch(api, /nectarlet\/checkin/);
  assert.doesNotMatch(api, /createCheckinHandler/);
});

test("领取机制落在拾蜜自己的账本与目录上", () => {
  const claim = fs.readFileSync(path.join(ROOT, "dashboard", "src", "nectarlet", "welfare", "claim.ts"), "utf8");
  assert.match(claim, /from "\.\.\/\.\.\/lib\/perks-claims\.mjs"/,
    "首页快捷领取与寻蜜指南共用同一份领取账本");
  const accounts = fs.readFileSync(path.join(ROOT, "dashboard", "src", "nectarlet", "welfare", "accounts.ts"), "utf8");
  assert.match(accounts, /declare|FIELDS/);
  assert.doesNotMatch(accounts, /^\s*(password|passwd|secret|cookie|apiKey|token)\s*:/im,
    "账户簿只留 id/平台/名称/时间，不存任何凭据字段");
});

test("首页快捷领取与独立指南共用同一套业务函数", () => {
  const quick = fs.readFileSync(path.join(ROOT, "dashboard", "src", "nectarlet", "QuickClaim.tsx"), "utf8");
  const guide = fs.readFileSync(path.join(ROOT, "dashboard", "src", "nectarlet", "HoneyGuide.tsx"), "utf8");
  for (const source of [quick, guide]) {
    assert.match(source, /welfare\/claim/);
    assert.match(source, /welfare\/accounts|welfare\/catalog/);
    assert.doesNotMatch(source, /\bmock\b|模拟数据|fake/i);
  }
});
