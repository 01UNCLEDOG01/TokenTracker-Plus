# W4-R2｜Cursor 解耦与 TRAE 正 Token 覆盖收口

日期：2026-12-13 18:41（Asia/Shanghai）
基线：`63447c783`；隔离分支；未部署生产、未推 main、未改版本。

## 1. R01-Cursor：统计与设备归属解耦

### 合同

1. 同一账号/时间桶/模型，读取所有设备副本，按原有账号级全行 MAX 选一条完整记录；不 SUM、不逐字段 MAX。
2. owner 仅决定设备展示归属：从全部历史选择最早有 Cursor 记录的活跃设备，`ORDER BY created_at, device_id`，不受 week/month/total 限制。
3. 无活跃 owner：账号行保留，设备归属 NULL，不伪造。
4. 全行 MAX 是历史兼容规则，不宣称无损会话去重。

### 代码差异

- `leaderboard_canonical_hourly`：`cursor_rows` 删除“原始行必须来自 owner”的过滤；保留账号级 DISTINCT ON 与固定 owner 归属。
- `account_usage_grouped`（step40 覆盖）：Cursor 分支删除 `h.device_id = owner`；请求设备集合包含 owner 时返回账号级全部 Cursor，不包含 owner 的单设备查询不返回 Cursor；`p_device_ids=[]` 的显式账号回退继续有效。
- 调用方核对：`tokentracker-account-devices` 按设备逐个查询，owner 设备卡得到全部 Cursor、非 owner 为 0，设备卡求和 = 账号总额，不会因合并而重复；`accountSources` 当前为空。没有调用方把“包含 owner 的多设备子集”并行相加。

### C01–C08

| 编号 | 场景 | 结果 |
|---|---|---|
| C01 | PC 6月1000 + Mac 12月500 | total 1500；12月 500；展示 owner 固定 PC |
| C02 | 同桶两设备 1000+1000 | 1000 |
| C03 | 同桶 1000+1500 | 1500，完整采用 1500 行 |
| C04 | 同总量、不同分项 | 只保留一条完整行（1000/0 或 600/400），不拼接 |
| C05 | owner 与上传设备不同 | total 1500；账号含全部；非 owner 单设备查询 0；展示 owner 固定 |
| C06 | owner 撤销 | 历史仍 1500；展示 owner 切换下一活跃设备 |
| C07 | 无活跃 owner | 账号 1000；设备归属 NULL；设备行 0 |
| C08 | week/month/total | owner 始终同一设备 |

测试：`test/leaderboard-w4r2-cursor-trae.test.js` C01–C08 全过；C01 同时调用真实 `account_usage_grouped` 与排行榜规范函数对拍。

## 2. R03：零 Token 账单不能覆盖有效 Token

### 四处修改

1. `cloud_ingest_usage` 对已存储 TRAE CN 的覆盖检查：`tc.total_tokens > 0`。
2. `cloud_ingest_usage` 对同 batch TRAE CN 的覆盖检查：`tc.total_tokens > 0`。
3. `account_usage_grouped` span guard：`tc.total_tokens > 0`。
4. `leaderboard_canonical_hourly` span guard：`tc.total_tokens > 0`。

同时，被排除的旧 TRAE 行新增 `total_tokens <= 0` 保留分支：零 Token 的旧 TRAE 元数据不因“存在 CN 行”被删除。用户范围、模型大小写、一小时跨度、其他跨来源保护不变。

### Z01–Z08（真实 HTTP ingest → 真实 SQL）

| 编号 | 场景 | 结果 |
|---|---|---|
| Z01 | 同批 旧TRAE 1000 + CN 0/10credits/¥2 | 两条都写入；账号/榜单保留 1000 |
| Z02 | 先 CN 0，后旧TRAE 1000 | SQL 不拒绝后者；保留 1000 |
| Z03 | 先旧TRAE 1000，后 CN 0 | 读取仍 1000 |
| Z04 | 旧TRAE 1000 + CN 正 Token 1000 | 旧记录被覆盖，结果 1000 |
| Z05 | 大小写/半小时偏移 + CN 0 | 旧记录保留 |
| Z06 | CN 0/0/0 | 旧记录保留 |
| Z07 | 不同账号 | 不跨账号排除 |
| Z08 | 真实 ingest 后账号与榜单 | 均 1000 |

测试：`test/leaderboard-w4r2-cursor-trae.test.js` Z01–Z08 全过；未直接插表冒充 ingest。

### 历史恢复调查

- 本机 queue：旧 TRAE 2,657 行、TRAE CN 3,296 行；零 Token 有积分/账单的 CN 337 行。
- queue 中与零 Token CN 同模型/一小时跨度重叠的旧 TRAE：**3 行（精确 Token 已迁本地私有档案）**。
- 当前生产小时表：零 Token CN 34 行；与正 Token 旧 TRAE 重叠的受影响行 **0**。
- 结论：**UNKNOWN**。3 条候选可能曾被旧 SQL 拒绝，也可能从未上传/已被其他规则处理；没有直接上传失败证据，不宣称生产已发生历史丢失。
- 恢复方案（未执行）：仅对这 3 条候选做定向核验，确认上传状态后再决定是否重放；禁止全量重置 cursor、清同步状态或从账单反推 Token。

## 3. 迁移与产物

- step39 修订（Cursor 解耦 + canonical span guard）；step40 新增（ingest/account 覆盖）。两者均未上线、未登记。
- 未修改 step36/37/38；校验和不变：

| step | SHA-256 |
|---|---|
| 36 | `c3a0be92e3586f584415acc329412ec1494b48a834226e269da87735cdf7b860` |
| 37 | `112be9341fc070c85c47b62e4f002630b683d1db1d97aad7c5dbec19aa4493ea` |
| 38 | `5c67646ee605e0682f1e016382b67b3df02b6610b6e33a1de95dde715b9705ed` |

- step39：self-host `e8877649adf3deeb418f901b0385f6b0707d0114e9bb504f498a556b9605f2ef`；hosted `581c860a70146d53a5289f16789d70e2ddfe22e59249e76f1d95838380f1ec51`。
- step40：两轨道同体 `473b26e75f18e782a890406962c66e9400e18c0afb7bdbb7f6cb9208961d310d`（无角色差异）。
- 自托管/托管忽略换行后一致；step40 已进 manifest 与重新生成的 init。
- 未 force-push。

## 4. 回归

| 测试 | 结果 |
|---|---|
| W4-R2 定向（C/Z + canonical + parity + trae + account-first） | **60/60 pass** |
| 相关回归（dedup/rollup/cluster/device/privacy/profile/wire/pricing/trae-fold） | **99/99 pass** |
| 自托管安装器幂等 | **22/22 pass** |
| validate:fast | **11/11 pass** |
| git diff --check | exit 0 |

## 5. 未解决限制

- Cursor 全行 MAX 是历史兼容，不保证未来官方会话修订能被正确表达。
- 包含 owner 的多设备子集查询会返回全部账号级 Cursor；调用方不得把重叠子集相加。当前调用方为逐设备/全设备，安全。
- 零 Token 旧 TRAE 元数据保留；但历史 3 条候选是否曾丢失仍 UNKNOWN。
- W5 未开始；TRAE CN 金额归零临时代码保留。
- M01/M02 生产治理未执行。

## 6. 状态

**W4 FINAL CANDIDATE READY FOR BUSINESS REVIEW**
