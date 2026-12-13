// 排行榜「按账号排名 + 设备展开」契约（站主 2026-12-13）。
//
// 账号行与设备行此前有三处撕裂：读侧把两类行一起排名（一个账号 N 台设备占
// N+1 个名次）、SQL cron 设备行的成本取了恒零的 hourly 列（¥377/¥0.00 对不上
// 账号行 ¥48,549）、local-backend 的 cleanup 每 10 分钟删掉边缘函数写的账号行
// （榜单闪烁）。这组断言把三者都钉死：
//   * 读侧只排账号行，设备行作为 devices 子数组随账号行下发；
//   * 设备行由 refresh 边缘函数的设备支路用同一 computeRowCost 路径计价；
//   * local-backend 不再回收账号行，且可用环境开关让位给边缘写器。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const migrationName = "20261213120000_leaderboard-account-first.sql";
const hostedMigrationName = "20261213120000_leaderboard_account_first.sql";
const migration = read(`migrations/${migrationName}`);
const hostedMigration = read(`supabase/migrations/${hostedMigrationName}`);
const manifest = read("scripts/self-host/manifest.cjs");
const refreshEdge = read("dashboard/edge-patches/tokentracker-leaderboard-refresh.ts");
const listEdge = read("dashboard/edge-patches/tokentracker-leaderboard.ts");
const writer = read("scripts/self-host/local-backend.cjs");
const page = read("dashboard/src/pages/LeaderboardPage.jsx");

test("the account-first migration is part of the installable self-host manifest", () => {
  assert.ok(manifest.includes(migrationName), "a migration not in manifest.steps() never reaches a real instance");
  assert.match(manifest, /37-leaderboard-account-first/);
});

for (const [label, sql] of [["self-host", migration], ["hosted", hostedMigration]]) {
  test(`${label} reader ranks account rows only and hands devices to the UI`, () => {
    // 设备行不占名次：visible 只取 device_id = '' 的账号行。
    assert.match(sql, /AND s\.device_id = ''/);
    // 名次只在账号行内连续编号。
    assert.match(sql, /ROW_NUMBER\(\) OVER \(\s*ORDER BY s\.total_tokens DESC NULLS LAST, s\.user_id\s*\)/);
    // entries 显式 allow-list 必须带设备展开所需的三件套。
    assert.match(sql, /'devices', p\.devices/);
    assert.match(sql, /'device_count', p\.device_count/);
    assert.match(sql, /'device_label', d\.device_label/);
    // 汇总数仍由设备计数聚合而来。
    assert.match(sql, /'active_device_count', \(SELECT COALESCE\(SUM\(device_count\), 0\) FROM visible\)/);
  });

  test(`${label} device sub-rows are priced through the refresh pricing path`, () => {
    // 设备行 RPC 与账号行机器支路同口径（簇去重 / 撤销设备排除 / 账号级来源排除）。
    assert.match(sql, /NOT \(h\.source = ANY\(cfg\.account_sources\)\)/);
    assert.match(sql, /d\.revoked_at IS NULL/);
    assert.match(sql, /leaderboard_pricing_tier\(h\.model, h\.hour_start\)/);
    // pack 线格式与解码端约定一致（TS 侧用双引号，放宽引号匹配）。
    assert.match(sql, /'leaderboard-usage-device-v1'/);
    assert.match(refreshEdge, /"leaderboard-usage-device-v1"/);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS device_label text NOT NULL DEFAULT ''/);
  });
}

test("the retired SQL device cron cannot come back", () => {
  assert.match(migration, /cron\.unschedule\(''tokentracker-leaderboard-devices''\)/);
  assert.match(migration, /DROP FUNCTION IF EXISTS public\.leaderboard_device_snapshot_refresh\(\)/);
  // 旧行的成本口径已废弃（hourly 求和 ≈ 0），必须整体重建。
  assert.match(migration, /DELETE FROM public\.tokentracker_leaderboard_snapshots WHERE device_id <> ''/);
});

test("refresh prices device rows with the same computeRowCost mirror as accounts", () => {
  assert.match(refreshEdge, /leaderboard_usage_compact_by_device/);
  assert.match(refreshEdge, /function decodeCompactLeaderboardUsageByDevice/);
  // 同一代次：stale 清理（generated_at < 当前代次）顺带剪掉消失的设备行。
  assert.match(refreshEdge, /is_public: accountRow\.is_public,\s*generated_at: generatedAt,/);
  // 计价必须走内嵌价格表，而不是 hourly 的恒零列。
  // Device rows price through computeRowCost, except TRAE CN: it bills in
  // credits, so repricing its tokens at API list rates invents spend.
  assert.match(refreshEdge, /entry\.agg\.estimated_cost_usd \+= row\.source === "trae-cn" \? 0 : computeRowCost\(row\)/);
  // fail-soft：设备支路失败只记事件，不拖垮账号行。
  assert.match(refreshEdge, /event: "device_rows_failed"/);
  assert.match(refreshEdge, /event: "device_rows_completed"/);
  // 匿名账号不下发设备行（设备名是贴着假名排名的稳定机器标识）。
  assert.match(refreshEdge, /metadataMap\.get\(row\.user_id\)\?\.leaderboard_anonymous\) continue/);
});

test("the me-row lookup cannot be captured by a device row", () => {
  assert.match(listEdge, /\.eq\("device_id", ""\)/);
  // total 周期两个窗口并存时优先含账号行的窗口（'' 排最前）。
  assert.match(listEdge, /\.order\("device_id", \{ ascending: true \}\)/);
});

test("local-backend stops recycling account rows and yields to the edge writer", () => {
  // 旧 cleanup 会删掉 refresh 边缘函数每小时写的账号行（榜单闪烁根源）。
  assert.ok(!writer.includes("WHERE d.user_id = s.user_id AND d.period = s.period AND d.device_id <> ''"),
    "the account-row recycling cleanup must stay deleted");
  // 环境开关：边缘写器在场的实例关掉本地快照写器（徽章保留）。
  assert.match(writer, /TOKENTRACKER_LOCAL_BACKEND_LEADERBOARD_SNAPSHOTS === "0"/);
  // 零用量清理保留；设备行的 summary 计价路径对无边缘实例保留。
  assert.match(writer, /DELETE FROM tokentracker_leaderboard_snapshots WHERE total_tokens = 0/);
  assert.match(writer, /const summaryCost = async \(fromDay, toDay, deviceId\)/);
});

test("the dashboard renders devices as expandable sub-rows, never as ranked rows", () => {
  assert.match(page, /const \[expandedAccounts, setExpandedAccounts\] = useState\(\(\) => new Set\(\)\)/);
  assert.match(page, /function LeaderboardDeviceSubRow/);
  assert.match(page, /leaderboard\.devices_expand_aria/);
  assert.match(page, /leaderboard\.devices_collapse_aria/);
  assert.match(page, /leaderboard\.devices_count/);
  // 桌面与移动两个渲染路径都要接上展开状态。
  assert.match(page, /devicesExpanded=\{Boolean\(entry\?\.user_id\) && expandedAccounts\.has\(entry\.user_id\)\}/);
  // 子行点击进设备粒度的资料弹窗（device_id 为真实设备 UUID）。
  assert.match(page, /onOpenProfile\(accountEntry\.user_id, deviceId\)/);
});

test("the devices copy ships in the base table and every locale", () => {
  const base = read("dashboard/src/content/copy.csv");
  for (const key of ["leaderboard.devices_count", "leaderboard.devices_expand_aria", "leaderboard.devices_collapse_aria"]) {
    assert.ok(base.includes(`${key},`), `copy.csv missing ${key}`);
    for (const lang of ["zh", "zh-TW", "de", "ja", "ko"]) {
      const pack = JSON.parse(read(`dashboard/src/content/i18n/${lang}/marketing.json`));
      assert.ok(pack[key], `${lang} missing ${key}`);
    }
  }
});
