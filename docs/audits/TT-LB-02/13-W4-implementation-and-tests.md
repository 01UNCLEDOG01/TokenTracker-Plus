# W4 实施与测试记录

日期：2026-12-13 17:48（Asia/Shanghai）
基线：`d7aea8546`；本阶段未部署生产、未推 main、未改版本。

## 1. 新增/修改文件

| 文件 | 作用 |
|---|---|
| `migrations/20261213180000_leaderboard-canonical-usage.sql` | 新增 `leaderboard_canonical_hourly`；重写 v2 账号聚合与设备聚合 |
| `supabase/migrations/20261213180000_leaderboard_canonical_usage.sql` | 托管轨道同体（仅 `project_admin`→`service_role`） |
| `scripts/self-host/manifest.cjs` | 新增 step 39 |
| `supabase/migrations/20261209000000_tokentracker_init.sql` | 由 manifest 重新生成，含 step 39 |
| `test/leaderboard-canonical-usage.test.js` | 新增 W4 场景测试 |
| `test/leaderboard-trae-cn-hourly-source.test.js` | 改为 T02/T03 机器簇语义 |
| `docs/audits/TT-LB-02/06,07,08,09,README` | W3 勘误、金额裁定降级、公开脱敏 |
| `docs/audits/TT-LB-02/12,13,14` | W4 合同、实施记录、W5 设计 |

未修改任何既有迁移文件（step 36/37/38 校验和见下）。

## 2. 实现摘要

- 新内部函数 `leaderboard_canonical_hourly`：一次扫描，按来源产出规范行。
- 账号 `leaderboard_hourly_dedup_v2`：同签名重写，`SUM` 规范行。
- 设备 `leaderboard_usage_compact_by_device`：同签名重写，按规范行的 `device_id` 聚合；TRAE CN 不再整体排除；Cursor/Agent2API 归 owner device。
- 保留 `cache_observed_input_tokens/credits/cost_cny` 在规范行中，W5 可直接使用。
- 保留旧 TRAE span guard、Agent2API/Antigravity 守卫、Cursor 账号级去重、撤销设备语义。
- W4 不删除 `trae-cn ? 0` 金额临时代码。

## 3. RED → GREEN

### RED（改前/新合同测试）

- `test/leaderboard-trae-cn-hourly-source.test.js` 旧断言：两台设备同桶 1000+1000 期望 1000；新 v2 返回 **2000**（独立机器应相加）。
- 证据：`'2000' !== '1000'`，持续 194 ms。
- 这证明 step 38 的跨设备 MAX 与 P1 裁定冲突。

### GREEN

| 测试集 | 结果 |
|---|---|
| W4 定向（canonical 11 + trae 4 + account-first 12） | **26/26 pass** |
| 相关回归（dedup/rollup/cluster/device rows/privacy/profile/wire/pricing/trae-fold） | **99/99 pass** |
| 自托管安装器重复执行 `self-host-backend` | **22/22 pass** |
| `validate-fast` | **11/11 pass** |
| `git diff --check` | exit 0 |

W4 场景覆盖：T01 单设备、T02 同机器簇去重、T03 独立机器相加、T04 非重叠保留、T05 零 Token 积分、T06/T07 旧 TRAE 重叠（大小写/半小时偏移）、T08 Agent2API 双设备同元组、T09 Antigravity 重叠、T10 Agent2API 独有、T11 Cursor 账号级、T12 跨用户不去重、T13 撤销设备、T15 账号/设备一致、T16 会话状态不叠加。T14 隐私由既有 `leaderboard-privacy` 覆盖。

## 4. 账号行与设备子行对拍

T15 合成数据：两台独立机器，TRAE CN 1000 + 600。

- 账号行：`1600`
- 规范设备行之和：`1600`
- `leaderboard_usage_compact_by_device` 解包 `leaderboard-usage-device-v1`：`1600`

同机器簇两 device_id 1000+1000：账号 `1000`（T02）。
Cursor 两设备副本 1000+1000：账号 `1000`，设备行归属最早 owner（T11）。

## 5. 迁移与产物一致性

### 既有迁移校验和（未变）

| step | SHA-256 |
|---|---|
| 36 | `c3a0be92e3586f584415acc329412ec1494b48a834226e269da87735cdf7b860` |
| 37 | `112be9341fc070c85c47b62e4f002630b683d1db1d97aad7c5dbec19aa4493ea` |
| 38 | `5c67646ee605e0682f1e016382b67b3df02b6610b6e33a1de95dde715b9705ed` |

`git diff --exit-code -- <36/37/38>` → exit 0。

### 新迁移

| 文件 | SHA-256 |
|---|---|
| self-host | `d62041dc91f960c4b85bc8936cbfb9a0e0f704d49d5787bad12ee5a4d3bcc6c2` |
| hosted | `b6e0cd83f714db32948652d849d1dd703a33edb16834d616cb4d10078500bb0e` |

- 两条轨道仅授权角色不同：`diff <(sed 's/TO service_role/TO project_admin/g' hosted) self-host` → 无差异。
- step 39 已进入 manifest 与重新生成的 init。
- W4 未改 Edge 函数；`supabase/functions` 无变更。

## 6. rollup 预研（W4-D）

同一 UTC 截点 `2025-06-23` ~ `2026-05-11`：

| 来源 | 小时表 | daily rollup | 天数 |
|---|---:|---:|---:|
| cursor | `[REDACTED_TOKENS]`（相等） | `[REDACTED_TOKENS]`（相等） | 10 / 10 |

- daily 只有 10 天不是覆盖缺失；没有用量的日期本来没有行。
- total rollup 与 daily rollup 精确一致（精确数值已迁本地受控私有档案）。
- 两层 rollup 仍无 `cache_observed_input_tokens/credits/cost_cny`；W5/W6 需扩展。
- 本轮未重建生产 rollup、未改 through 水位。

## 7. 未解决问题与限制

- 旧历史仍无法无损拆成“官方会话/本地独有”；本实现按机器簇/设备语义保留，属兼容口径，不宣称身份治理完成。
- 会话状态表保留但排行榜不读；官方会话向下修订/模型/时间桶修正不会进入排行榜旧历史。
- Cursor/Agent2API 无活跃 owner 时，账号行保留、设备行无归属；未伪造设备。
- M01 迁移登记、M02 cron 退役均未执行生产；方案保留。
- 金额仍为 W3 的临时归零，W5 才恢复 fold；本轮不改变金额。

## 8. 状态

**W4 CANDIDATE READY FOR BUSINESS REVIEW**
