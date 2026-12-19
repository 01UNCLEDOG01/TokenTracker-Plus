# TT-PRECISION-V1 P04 — 云端 / 跨设备精度一致性

## 1. 事实核验（只读）

在 `origin/main@673555c5` 上检索云端相关模块：

```
src/lib/cloud-account.js        usage_precision: 0 处
src/lib/cloud-usage-reset.js    usage_precision: 0 处
src/lib/upload-throttle.js      usage_precision: 0 处
src/lib/cloud-sync-prefs.js     usage_precision: 0 处
src/lib/astudio-cloud-sync.js   usage_precision: 0 处
src/lib/cloud-device-token.js   usage_precision: 0 处
```

即：上传链路会把队列行原样送云，但云端聚合函数（`tokentracker-account-summary` / `-model-breakdown`）不消费精度字段，返回的聚合体也不含精度。**云端聚合必然丢失精度**，且当前无版本号可用于区分。

## 2. 本专项采取的处置（不改协议、不部署）

精度数据走独立路由 `/functions/tokentracker-usage-precision`（`computeUsagePrecisionReport`）：

| 场景 | 行为 |
| --- | --- |
| 本机（`account` 缺省） | 按 `exact/reported/estimated/unknown` 聚合 `totals`、`by_day`、`by_source`、`by_model`，并给出 `cost_precision`；`scope:"local"` |
| `?account=1` | 直接返回 `{ available:false, scope:"cloud", cloud_verified:false, reason:"cloud_precision_unavailable" }`，**不推测**云端分项 |
| `/usage-summary`、`/usage-daily`、`/usage-model-breakdown` | **完全不改**（E3-D 冻结基线 `d5c4c83b` 保持 0 差异） |
| 数值字段 | 不新增、不改写；精度端点只做分类，不改总数 |

前端 `describePrecisionNotice` 对 `scope === "cloud"` 一律显示"云端汇总，精度未校核"。

## 3. 为什么不做协议升级

启动令要求"云端协议如需变更，先完成版本兼容与回滚设计，正式部署另行申请准入"。本阶段判定：

1. 云端聚合服务不在本仓库可控范围，改协议需发布侧协同；
2. 云端一旦开始消费 `usage_precision`，旧客户端上传的行（36 个 adapter 无标记）会被云端归档为 `unknown`——这一写入是**不可回滚的历史回填**，必须由总控单独准入；
3. 当前"客户端降级为 unknown"已能阻止"跨设备总量被误认为完整实测"，满足可信展示的最低要求。

## 4. 后续准入条件（建议，需总控批准）

1. **协议版本化**：上传行与聚合响应各带 `precision_schema_version`；缺省视为 v0（无精度）。
2. **只读不改写**：云端仅透传分项，不重算、不回填历史行。
3. **回滚设计**：旧客户端读新聚合 → 缺字段按 `unknown`；新客户端读旧聚合 → 已验证（本次实现即此路径）。
4. **多设备防重复**：分项与总量同源同桶累加，精度分项之和必须等于该桶 Token 总量（契约 `measured_tokens` 校验），不一致即拒绝入库并降级 `unknown`。
5. **准入验收**：至少两台设备交叉验证 + 一台旧版本客户端读取新负载的降级测试。

## 5. 遗留风险

- 云端未携带精度时，跨设备视图**只能**给出"未校核"标识，无法给出精确/估算比例——这是数据事实，不是实现缺陷。
- 多设备重复合并的精度漂移目前只能靠"分项之和 == 总量"这一读侧校验发现，缺少服务端强制。