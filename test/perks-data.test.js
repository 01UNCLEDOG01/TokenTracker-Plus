"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const VALIDATOR = path.join(ROOT, "scripts", "validate-perks-data.cjs");

const HEAD = `export const PERK_CATEGORIES = [
  { "id": "all", "label": "全部服务商" },
  { "id": "featured", "label": "主力推荐" },
  { "id": "permanent_free", "label": "永久免费" },
  { "id": "daily_claim", "label": "每日可领取积分" },
  { "id": "free_tier", "label": "永久/每日免费" },
  { "id": "big_quota", "label": "赠送大额额度" },
  { "id": "client", "label": "客户端/工作台" }
];

export const PERK_PROVIDERS = [`;
const TAIL = `\n];\n`;

const GOOD_ROW = `{
  "id": "acme",
  "name": "Acme AI",
  "sortNames": ["ACME AI"],
  "provider": "acme",
  "category": ["free_tier"],
  "badge": "每日 100 积分",
  "badgeType": "blue",
  "tags": ["每日签到"],
  "description": "注册后每日登录领 100 积分。",
  "tips": "活动期 2026-10-24 至 2026-11-30，以站内为准。",
  "officialUrl": "https://acme.example",
  "hasInvite": false,
  "checkedAt": "2026-10-31",
  "sourceUrl": "https://acme.example/pricing"
}`;

function run(rowText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-perks-"));
  const file = path.join(dir, "perksData.js");
  fs.writeFileSync(file, `${HEAD}\n${rowText}\n${TAIL}`, "utf8");
  const res = spawnSync(process.execPath, [VALIDATOR, file], { encoding: "utf8" });
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: res.status, out: `${res.stdout || ""}${res.stderr || ""}` };
}

test("线上福利数据通过门禁（每行都有核对时间与来源）", () => {
  const res = spawnSync(process.execPath, [VALIDATOR], { encoding: "utf8", cwd: ROOT });
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /行福利条目全部带核对时间与来源/);
});

test("2026-11-30 福利口径修订不回退", async () => {
  const { PERK_PROVIDERS } = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "data", "perksData.js")).href);
  const byId = new Map(PERK_PROVIDERS.map((row) => [row.id, row]));
  const loomy = byId.get("loomy");
  assert.equal(loomy.badgeType, "purple");
  assert.equal(loomy.checkedAt, "2026-12-01");
  assert.match(loomy.description, /仅剩讯飞星火自有 2 款模型/);
  assert.match(loomy.description, /从 rose 再降为 purple/);
  assert.doesNotMatch(loomy.description, /千问/);

  const codearts = byId.get("huawei_codearts");
  const codeartsNew = byId.get("huawei_codearts_new");
  assert.match(codeartsNew.badge, /新用户注册送 300 积分/);
  assert.match(codearts.badge, /每日签到 50/);
  assert.match(codearts.description, /站主当前账号截图显示每日签到 100 积分/);
  assert.doesNotMatch(codearts.description, /1,100\/日/);

  const trae = byId.get("trae_cn");
  assert.match(trae.badge, /新户 1500/);
  assert.match(trae.badge, /受邀合计 2500/);
  assert.doesNotMatch(trae.description, /新用户注册一次性赠 2,000/);

  const ace = byId.get("ace_music");
  assert.match(ace.badge, /每天 10 积分/);
  assert.match(ace.description, /每次生成消耗 2 积分并请求 2 个歌曲版本/);
  assert.match(ace.description, /AIHOT .*每天可生成 4 首歌/);

  for (const id of ["qoder_cn", "qoder"]) {
    const card = byId.get(id);
    assert.equal(card.checkedAt, "2026-11-30");
    assert.match(card.description, /HungerG/);
    assert.match(card.description, /2026-11-30 24:00/);
    assert.doesNotMatch(card.description, /无免费模型可用|当前已无免费模型/);
  }

  assert.match(byId.get("opencode").description, /Hy4 flash Free/);
  assert.doesNotMatch(byId.get("opencode").description, /LongCat 2\.5 Free/);
  assert.match(byId.get("raccoon").description, /SenseNova 6\.8 Flash/);
  assert.doesNotMatch(byId.get("ant_ling").tips, /2026-11-19 截止/);

  const vyce = byId.get("vyceai");
  assert.equal(vyce.retired, true);
  assert.equal(vyce.badgeType, "neutral");
  assert.equal(vyce.checkedAt, "2026-11-30");
  assert.match(vyce.retiredDeal.detail, /无免费模型可用/);
  assert.match(vyce.description, /签到积分暂时失去实际用途/);
  assert.doesNotMatch(vyce.badge, /日签\$10/);
});

test("WorkBuddy 双版保持绝版卡，DeepSeek 窗口与 Hy4 延期写进卡片", async () => {
  const { PERK_PROVIDERS } = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "data", "perksData.js")).href);
  const card = PERK_PROVIDERS.find((row) => row.id === "workbuddy_intl");
  assert.ok(card);
  assert.equal(card.retired, true);
  assert.equal(card.retiredActivityCount, 2);
  assert.equal(card.activePromoUntil, undefined);
  assert.equal(card.checkedAt, "2026-12-01");
  assert.match(card.badge, /DeepSeek V4\.1 Flash 12\/1-12\/14 限免/);
  assert.match(card.retiredDeal.detail, /2026-12-01 至 2026-12-14/);
  assert.match(card.description, /Hy4 flash 限免延长至 2026-12-31 23:59/);
  assert.match(card.tips, /免费≠0成本/);

  const cn = PERK_PROVIDERS.find((row) => row.id === "workbuddy");
  assert.equal(cn.retired, true);
  assert.equal(cn.retiredActivityCount, 2);
  assert.match(cn.description, /Hy4 flash 已首发接入，限时免费延长至 2026-12-31 23:59/);
  // 2026-12-02：成长计划积分有效期 30→7 天的新规必须留在卡面，旧「约 30 天」含糊口径不得回潮。
  assert.equal(cn.checkedAt, "2026-12-02");
  assert.match(cn.description, /成长计划积分有效期调整（2026-12-01 起）/);
  assert.match(cn.description, /7 个自然日/);
  assert.match(cn.description, /月初 500 基础积分与每日签到 100 积分不在此次调整范围/);
  assert.match(cn.tips, /成长计划积分自 2026-12-01 起仅 7 个自然日有效/);
  assert.match(cn.tags.join(" "), /7天有效/);
  assert.doesNotMatch(cn.tips, /每日奖励积分约 30 天过期清零/);
});

test("绝版卡都带绝版活动计数，玻璃柜不再用领取次数代替", async () => {
  const { PERK_PROVIDERS } = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "data", "perksData.js")).href);
  const counts = {
    apigoto: 1,
    qoder: 2,
    vyceai: 1,
    workbuddy_intl: 2,
    workbuddy: 2,
    stepaudio: 1,
  };
  // Qoder CN's active ¥28 new-user gift card (until 2026-12-21) lives on its
  // own standalone card (`qoder_cn_gift`), matching the `tencent_ima` /
  // `tencent_ima_once` pattern; `qoder_cn` itself restores `retired: true`
  // symmetrically with `qoder`.
  const qoderCn = PERK_PROVIDERS.find((row) => row.id === "qoder_cn");
  const qoderCnGift = PERK_PROVIDERS.find((row) => row.id === "qoder_cn_gift");
  assert.equal(qoderCn?.retired, true);
  assert.equal(qoderCn?.retiredActivityCount, 2);
  assert.equal(qoderCnGift?.retired, false);
  assert.equal(qoderCnGift?.endsAt, "2026-12-21T23:59:59+08:00");

  for (const [id, count] of Object.entries(counts)) {
    const card = PERK_PROVIDERS.find((row) => row.id === id);
    assert.equal(card?.retired, true, `${id} must stay retired`);
    assert.equal(card?.retiredActivityCount, count, `${id} retired activity count`);
  }
});

test("千问办公卡片写入官方 MiniMax-M3.1-Flash 限免窗口", async () => {
  const { PERK_PROVIDERS } = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "data", "perksData.js")).href);
  const card = PERK_PROVIDERS.find((row) => row.id === "qwen_work");
  assert.equal(card.checkedAt, "2026-12-01");
  assert.match(card.description, /2026-11-26 11:00 至 2026-12-02 23:59/);
  assert.match(card.description, /个人版\/企业标准版/);
  assert.equal(card.sourceUrl, "https://docs.qwenwork.cn/activity/minimax-m3-1-flash-free");
});

test("2026-11-30 六张福利卡实测修订不回退", async () => {
  const { PERK_PROVIDERS } = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "data", "perksData.js")).href);
  const { PERKS_CLAIM_YUAN } = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "data", "perks-claim-yuan.js")).href);
  const byId = new Map(PERK_PROVIDERS.map((row) => [row.id, row]));

  const qiniu = byId.get("qiniu");
  assert.equal(qiniu.checkedAt, "2026-11-30");
  assert.equal(qiniu.endsAt, "2026-12-31");
  assert.match(qiniu.badge, /2026-12-31/);
  assert.match(qiniu.description, /单笔充值超过 ¥100/);
  assert.doesNotMatch(qiniu.description, /充值任意金额/);

  const scnet = byId.get("scnet");
  assert.equal(scnet.badgeType, "success");
  assert.equal(scnet.checkedAt, "2026-12-05");
  assert.match(scnet.badge, /1000 万/);
  assert.match(scnet.description, /1,000 万 Token/);
  assert.match(scnet.description, /2026-12-31 23:59/);
  assert.match(scnet.description, /2026-12-15/);
  assert.doesNotMatch(scnet.description, /截止 2026-11-30/);
  assert.doesNotMatch(scnet.description, /1 亿 Token/);
  assert.equal(PERKS_CLAIM_YUAN.scnet.once, 6);

  const tokenrhythm = byId.get("tokenrhythm");
  assert.equal(tokenrhythm.checkedAt, "2026-11-30");
  assert.match(tokenrhythm.badge, /最高赠 50%/);
  assert.match(tokenrhythm.description, /满 ¥10 赠 25%/);
  assert.match(tokenrhythm.description, /满 ¥50 赠 50%/);
  assert.doesNotMatch(tokenrhythm.description, /2026-11-13 截止/);

  const cerebras = byId.get("cerebras");
  assert.equal(cerebras.badgeType, "neutral");
  assert.equal(cerebras.checkedAt, "2026-11-30");
  assert.match(cerebras.badge, /^注册赠 \$5 ·/);
  assert.match(cerebras.badge, /需绑卡/);
  assert.match(cerebras.badge, /不推荐/);
  assert.doesNotMatch(cerebras.description, /每日 100 万/);
  assert.equal(PERKS_CLAIM_YUAN.cerebras.once, 33.34);

  for (const id of ["zcode", "zcode_intl"]) {
    const card = byId.get(id);
    assert.equal(card.checkedAt, "2026-11-30");
    assert.match(card.description, /GLM-5\.4 300 万/);
    assert.match(card.description, /GLM-5\.3-Flash 500 万/);
    assert.doesNotMatch(card.description, /GLM-5\.3 300 万/);
  }

  const qwenWork = byId.get("qwen_work");
  assert.equal(qwenWork.badgeType, "success");
  assert.equal(qwenWork.checkedAt, "2026-12-01");
  assert.ok(qwenWork.category.includes("daily_claim"));
  assert.ok(!qwenWork.category.includes("monthly_claim"));
  assert.match(qwenWork.badge, /新户 1000/);
  assert.match(qwenWork.badge, /每日签到 100/);
  assert.match(qwenWork.badge, /邀请双方各 1000/);
  assert.match(qwenWork.description, /1,000 积分相当于 500 万 Tokens/);
  assert.equal(qwenWork.hasInvite, true);
  assert.equal(qwenWork.inviteCode, "503156");
  assert.equal(PERKS_CLAIM_YUAN.qwen_work.daily, 1);
  assert.equal(PERKS_CLAIM_YUAN.qwen_work.once, undefined);
  assert.equal(PERKS_CLAIM_YUAN.qwen_work_once.once, 10);
});


test("2026-12-05 金额修正：MobileClaw 百倍、ZCode 算术、CodeArts 付费月费", async () => {
  const { PERK_PROVIDERS } = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "data", "perksData.js")).href);
  const { PERKS_CLAIM_YUAN } = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "data", "perks-claim-yuan.js")).href);
  const { tokensFromUnit, yuanForTokens } = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "lib", "perks-units.mjs")).href);
  const byId = new Map(PERK_PROVIDERS.map((row) => [row.id, row]));

  // Token 单位统一走换算函数，覆盖万/百万/千万/亿。
  assert.equal(tokensFromUnit(100, "万"), 1_000_000);
  assert.equal(tokensFromUnit(1, "百万"), 1_000_000);
  assert.equal(tokensFromUnit(1, "千万"), 10_000_000);
  assert.equal(tokensFromUnit(1, "亿"), 100_000_000);
  assert.equal(yuanForTokens(1_000_000, 1.5), 1.5);
  assert.equal(yuanForTokens(10_000_000, 1.5), 15);
  assert.equal(yuanForTokens(25_000_000, 1.5), 37.5);
  assert.equal(yuanForTokens(Number.NaN, 1.5), null);

  // MobileClaw: 100 万 Token = ¥1.50，旧表 150 是百倍错误；新人 2,500 万已拆成独立卡。
  assert.equal(PERKS_CLAIM_YUAN.mobileclaw.daily, 1.5);
  assert.equal(PERKS_CLAIM_YUAN.mobileclaw.monthly, 15);
  assert.equal(PERKS_CLAIM_YUAN.mobileclaw.once, undefined);
  assert.equal(PERKS_CLAIM_YUAN.mobileclaw_once.once, 37.5);
  assert.equal(byId.get("mobileclaw").badgeType, "purple");

  // ZCode: 3×4 + 5×3 = 27 亿/周算术修正保留，但按站主原设计恢复 once 周期（不擅改每日周期）。
  for (const id of ["zcode", "zcode_intl"]) {
    const card = byId.get(id);
    assert.match(card.description, /27 亿\/周/);
    assert.doesNotMatch(card.description, /17 亿\/周/);
    assert.equal(card.claimCycles, undefined);
    assert.equal(PERKS_CLAIM_YUAN[id].once, 38.96);
    assert.equal(PERKS_CLAIM_YUAN[id].daily, undefined);
  }

  // CodeArts: 免费档 50 分/日；¥98 是付费套餐月费不入免费估值；恢复站主原有 monthly_claim 开关，不再用卡内 offers 叠层。
  const codearts = byId.get("huawei_codearts");
  assert.equal(PERKS_CLAIM_YUAN.huawei_codearts.daily, 2.45);
  assert.equal(PERKS_CLAIM_YUAN.huawei_codearts.monthly, undefined);
  assert.ok(codearts.category.includes("monthly_claim"));
  assert.match(codearts.description, /免费档按 50 分\/日核算/);
  for (const row of PERK_PROVIDERS) {
    assert.equal(Array.isArray(row.offers), false, `${row.id} must use standalone cards rather than stacked offers`);
  }

  // DeepSeek: 无官方出处的 ¥6 赠额暂停估值。
  assert.equal(PERKS_CLAIM_YUAN.deepseek.once, undefined);
  assert.match(byId.get("deepseek").description, /官方未公开说明/);

  // 千帆新户券已于 11-30 结束，归档且不进入可领估值。
  assert.equal(byId.get("qianfan").retired, true);
  assert.equal(PERKS_CLAIM_YUAN.qianfan.once, undefined);
});

test("门禁挡住编造信号", () => {
  const cases = [
    ["缺排序品牌名", GOOD_ROW.replace(/\n\s*"sortNames": \["ACME AI"\],/, "")],
    ["空排序品牌名", GOOD_ROW.replace('["ACME AI"]', '[]')],
    ["小写排序品牌名", GOOD_ROW.replace('["ACME AI"]', '["acme ai"]')],
    ["中文未经全拼转换", GOOD_ROW.replace('["ACME AI"]', '["中文"]')],
    ["缺 sourceUrl", GOOD_ROW.replace(/\n\s*"sourceUrl": "https:\/\/acme\.example\/pricing"/, "")],
    ["缺 checkedAt", GOOD_ROW.replace(/,\n\s*"checkedAt": "2026-10-31"/, "")],
    ["相对时间措辞", GOOD_ROW.replace("注册后每日登录领 100 积分。", "注册后今晚登录领 100 积分。")],
    ["中文日期缺年份", GOOD_ROW.replace("2026-11-30", "11 月 30 日")],
    ["邀请链串到别家", GOOD_ROW.replace('"hasInvite": false', '"hasInvite": true,\n  "inviteUrl": "https://evil.example/acme"')],
    ["hasInvite 与 inviteUrl 不一致", GOOD_ROW.replace('"hasInvite": false', '"hasInvite": false,\n  "inviteUrl": "https://acme.example/go"')],
    ["badgeType 越界", GOOD_ROW.replace('"badgeType": "blue"', '"badgeType": "rainbow"')],
    ["category 越界", GOOD_ROW.replace('"category": ["free_tier"]', '"category": ["unlimited"]')],
    ["http 来源", GOOD_ROW.replace("https://acme.example/pricing", "http://acme.example/pricing")]
  ];
  for (const [label, rowText] of cases) {
    assert.notEqual(rowText, GOOD_ROW, `${label}：fixture 替换没命中，测的是空操作`);
    const res = run(rowText);
    assert.equal(res.status, 1, `${label} 本应被门禁挡住，却通过了：${res.out}`);
  }
});

test("门禁对合规的邀请链与同主域放绿", () => {
  const res = run(
    GOOD_ROW.replace(
      '"hasInvite": false',
      '"inviteUrl": "https://www.acme.example/go?aff=ABCD",\n  "inviteCode": "ABCD",\n  "hasInvite": true'
    )
  );
  assert.equal(res.status, 0, res.out);
});

test("checkedAt 过期只提醒不判红", () => {
  const res = run(GOOD_ROW.replace("2026-10-31", "2020-01-01"));
  assert.equal(res.status, 0, res.out);
  assert.match(res.out, /已超过 30 天/);
});

test("门禁挡住重复条目（同一官网主机出现两次）", () => {
  const dupe = `${GOOD_ROW},
${GOOD_ROW
  .replace('"id": "acme"', '"id": "acme-intl"')
  .replace('"name": "Acme AI"', '"name": "Acme AI 国际站"')}`;
  const res = run(dupe);
  assert.equal(res.status, 1, res.out);
  assert.match(res.out, /officialUrl 主机/);
});