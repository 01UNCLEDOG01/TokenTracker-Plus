# TokenTracker-Plus 福利与排行榜专项整改报告

日期：2026-12-05  
基线：main @ 19518aefb2fba626a0adf303a529203f3e38d3b2  
整改分支：fix/perks-privacy-accuracy-2026-12-05  
提交：f497438e（P0）、64aaa3de（同步与统计）、2f226f18（权益拆分与排行榜统计）、最新提交（服务端旧客户端兼容与截图）

## 一、问题确认表

| 编号 | 问题 | 级别 | 是否实际存在 | 证据位置 | 状态 |
|---|---|---|---|---|---|
| P0-1 | 公开榜单读取未按 is_public 过滤，先分页/计数再过滤 | P0 | 存在 | tokentracker-leaderboard.ts 旧实现 select("*") + range，count 含私密行 | 已修复：RPC 在查询内过滤、排序、分页、计数 |
| P0-2 | 用户详情以「快照里出现过」作为公开依据 | P0 | 存在 | tokentracker-leaderboard-profile.ts 旧 privacy gate | 已修复：改为实时 leaderboard_public，非本人且关闭即 404 |
| P0-3 | 匿名模式仍可能返回真实显示名/头像/GitHub/设备标识 | P0 | 存在 | 快照/详情/徽章/嵌入 SVG | 已修复：RPC 与详情双重脱敏；徽章/嵌入查实时设置 |
| P0-4 | 自托管快照生成器忽略 leaderboard_public / leaderboard_anonymous | P0 | 存在 | scripts/self-host/local-backend.cjs | 已修复：读取实时设置、写 is_public、匿名化名称与头像 |
| P0-5 | MobileClaw 估值放大 100 倍 | P0 | 存在 | perks-claim-yuan.js 旧值 150/1500/3750 | 已修复为 1.50/15/37.50，并补单位换算测试 |
| P0-6 | ZCode「17 亿/周」算术错误 | P0 | 存在 | perksData.js、perks-value-audit.md | 已修复为 27 亿/周，重算月度值，并改为 daily |
| P0-7 | CodeArts 把付费畅享版 ¥98 月费当免费月估 | P0 | 存在 | perks-claim-yuan.js 旧值 monthly: 98 | 已删除免费月估，免费档按 50 分/日计 |
| P0-8 | DeepSeek ¥6 赠额缺少官方出处 | P0 | 存在 | perks-claim-yuan.js、perksData.js | 暂停估值，卡片保留「未证实」说明 |
| P0-9 | SCNet 截止日被统一写成 11-30 | P0 | 存在 | perksData.js、测试 | 改为主活动 12-31、0.1 元商品分商品截止，且不计免费 |
| P1-1 | 福利卡把多个权益压成一条，无法独立领取 | P1 | 存在（首批 7 家） | perksData.js | 已拆 24 个 offer；其余 81 家待后续批次 |
| P1-2 | 精确截止时间丢失（Devin 02:00） | P1 | 存在 | perksData.js、album-data.js | 已支持带时区 ISO；Devin 改为 2026-12-05T02:00:00+08:00 |
| P1-3 | 顶部金额像「实际到账」，已结束/未核实优惠进入今日可领 | P1 | 存在 | PerksPage.jsx 旧 aihotSums | 已改为纯函数估算器，改文案并排除结束/付费/未 counted |
| P1-4 | pushClaimsToServer 在请求中直接丢弃后续写入 | P1 | 存在 | PerksPage.jsx 旧 claimsSyncBusy | 已改为持久化单飞队列 + 合并 + 退避重试 |
| P1-5 | 排行榜用户数/设备数/费用/社区总量口径不清 | P1 | 存在 | LeaderboardPage、CommunityStatsModal、use-community-stats | 已分离 entry/user/device，标注预估费用、UTC 口径、下界来源 |
| P2-1 | 福利校验固定 45 天，缺 offer 结构与公式校验 | P2 | 存在 | validate-perks-data.cjs | 已分 7/14/30 天；新增 offer、枚举、日期、估值、孤立周期校验 |
| P2-2 | 88 张卡缺少可追溯的核对清单 | P2 | 存在 | 无生成式清单 | 已生成 docs/PERKS-AUDIT.md（88 行、24 offers、证据状态） |

## 二、修改文件清单

**隐私与排行榜服务端**

- migrations/20261205120000_leaderboard-public-privacy-gate.sql：新增 is_public 列（自托管补齐）与 leaderboard_public_page RPC，实时过滤、连续排名、分页/计数、匿名脱敏、唯一用户/设备计数。
- migrations/20261205120100_leaderboard-public-privacy-grants.sql：RPC 权限（托管迁移使用）；动态 SQL 避免自托管安装器解析顺序问题。
- dashboard/edge-patches/tokentracker-leaderboard.ts：改用 RPC；校验 JWT 后才给 self 行；匿名行脱敏；返回 unique_user_count / active_device_count / generated_at_is_stale；迁移缺失时 503 fail-closed。
- dashboard/edge-patches/tokentracker-leaderboard-profile.ts：实时 leaderboard_public 门禁；匿名查看者无 device 作用域、无 user_id/avatar/GitHub、heatmap/daily_trend/badges 置空；rank 使用公开坐标。
- dashboard/edge-patches/tokentracker-badge-svg.ts、tokentracker-embed-svg.ts：查实时设置，不再信任快照 is_public。
- dashboard/edge-patches/tokentracker-public-visibility.ts：领取记录写入前做服务端合并，旧客户端不能删除新 offer 记录。
- scripts/self-host/local-backend.cjs：快照写入 is_public/anonymous，匿名名称/头像/设备后缀处理。
- scripts/self-host/manifest.cjs：注册隐私迁移步骤 34。
- dashboard/src/lib/dashboard-preload.js、dashboard/src/components/settings/useAccountProfileSettings.js：隐私切换后清空排行榜预加载缓存。
- docs/PRIVACY.md：补充服务器端隐私语义、自托管默认值说明。

**福利金额、权益与领取账本**

- dashboard/src/lib/perks-units.mjs：万/百万/千万/亿与 ¥/百万 Token 换算，无法换算返回 null。
- dashboard/src/data/perks-claim-yuan.js：MobileClaw/ZCode/CodeArts/DeepSeek/Qianfan/opencode 修正；MobileClaw 与 ZCode 使用换算函数。
- dashboard/src/data/perksData.js：首批 7 家 24 个 offer；ZCode 27 亿与 daily；SCNet/Devin/Qianfan/Cerebras/Drex 修正。
- dashboard/src/lib/perks-claims.mjs：offer 作为独立领取目标；旧 provider 记录折叠到对应 offer；保留历史周期；offer 感知的 isPerkClaimed/streak。
- dashboard/src/lib/perks-estimates.mjs：纯函数估算器；排除结束/付费/邀请/未 counted/stale/未映射；只对无特殊资格门槛的 offer 计入今日可领。
- dashboard/src/lib/perks-sync-queue.mjs：持久化单飞队列、合并、退避、账号隔离、冲突合并。
- dashboard/src/lib/perks-time.mjs：北京时间自然日与带时区 ISO 解析，不依赖浏览器时区。
- dashboard/src/pages/PerksPage.jsx：接入队列与估算器；offer 级领取；缓存失效。
- dashboard/src/pages/perks/PerkCard.jsx、AlbumCards.jsx、album-data.js：offer 行、状态/资格/截止展示、同步状态、精确倒计时。
- dashboard/src/data/perks-value-audit.md：金额修正、权益拆分、TeleAgent/证据状态说明。
- docs/PERKS-AUDIT.md、scripts/report-perks-audit.cjs、package.json：自动生成 88 卡清单。
- scripts/validate-perks-data.cjs：分级时效、offer 结构/枚举/日期/来源/估值/孤立周期校验。

**排行榜展示**

- dashboard/src/pages/LeaderboardPage.jsx：UTC 口径说明、用户/记录/设备计数、移动端更新时间、过期提示、0 与未知费用区分、预估费用文案。
- dashboard/src/components/LeaderboardSummaryCard.jsx：百分位按去重用户数。
- dashboard/src/hooks/use-community-stats.js、dashboard/src/components/leaderboard/CommunityStatsModal.jsx：社区总量下界、来源与更新时间、去重用户。
- dashboard/src/components/leaderboard/LeaderboardProfileModal.jsx：Estimated API Cost，null 显示未知。

**测试与证据**

- test/leaderboard-privacy.test.js：PGlite 数据库级隐私门禁。
- test/perks-claims-server-merge.test.js：旧客户端写入不能删除 offer 记录。
- test/perks-sync-queue.test.js、perks-estimates.test.js、perks-claims-compat.test.js、perks-data.test.js：金额、单位、周期、冲突、历史兼容。
- test/leaderboard-read-error-response.test.js、self-host-leaderboard-device-rows.test.js：错误响应与设备作用域适配。
- docs/screenshots：整改前后桌面/手机、明/暗截图，以及 MobileClaw/Qoder CN offer 细节。

## 三、数据库与接口变更

**新增 RPC**：public.leaderboard_public_page(p_period, p_from_day, p_to_day, p_limit, p_offset, p_blocked_user_ids, p_focus_user_id)。

- 在 visible CTE 中 JOIN tokentracker_user_settings，条件为 leaderboard_public IS TRUE；使用实时设置，不用快照 is_public。
- ROW_NUMBER 在过滤后生成连续公开名次；LIMIT/OFFSET 与 COUNT 都基于 visible。
- 返回 total_entries、unique_user_count、active_device_count、focus_rank、entries。
- 匿名行在 SQL 层就返回 user_id=null、display_name=Anonymous、device_id=''、avatar/GitHub=null，edge 再做一次脱敏。
- 函数缺失时 edge 返回 503 LEADERBOARD_PRIVACY_GATE_MISSING，不回退到不安全的旧查询。

**接口响应新增字段**

- 榜单：unique_user_count、active_device_count、generated_at_is_stale。
- 详情：user.rank_scope（public/global）；匿名非本人时 user_id=null、device_id=null、heatmap=[]、daily_trend=[]、badges=[]。
- 社区统计：entryCount、uniqueUserCount、activeDeviceCount、tokenIsLowerBound、tokenSource、generatedAt。

**领取记录协议**

- 本地/云端仍是 schema 3 的 providers 映射；offer 记录以 offerId 作为 providers 的键，provider 旧键保留为历史兜底。
- normalizePerkClaims 会把旧 provider 周期折叠到第一个匹配 offer，计数不丢；未知/已移除周期仍保留在账本中但不计入已删除权益的金额。
- 云端写入改为服务端合并：旧客户端只认识 provider 键时，不会删除 offer 键；显式 null 仍表示用户清空。
- 无数据库删除、无表重命名；回滚只需恢复 edge 函数/前端，RPC 可保留（is_public 为附加列）。

**部署顺序（必须）**

1. 托管库执行 20261205120000、20261205120100 与 20261205120200 两个迁移。
2. 部署 edge：tokentracker-leaderboard、tokentracker-leaderboard-profile、tokentracker-badge-svg、tokentracker-embed-svg、tokentracker-public-visibility。
3. 构建并发布 dashboard。
4. 自托管：安装器执行步骤 34；权限迁移仅托管侧执行（安装器的 REVOKE 解析限制已在 manifest 注释说明，函数本身仍做脱敏）。

## 四、福利准确性报告

**已取得官方/端内证据并本次修正**

- MobileClaw：¥1.50/日、¥15/月、¥37.50/新人；三档 offer；每日 100 万、每月 1,000 万、新人 2,500 万 Token；活动至 12-31，领取后 30 天。
- ZCode 双端：27 亿/周（3×4 + 5×3），¥38.96/晚，月度 ¥1,168.71；端内实测属部分证据，官方文档未收录；保留 amber。
- CodeArts：免费档 50 分/日=¥2.45；新户 300 分、学生 4,000 分、赛事 5,000 分为独立 offer；付费套餐不计免费账本。
- Qoder CN：新户礼品卡 28 元（至 12-21）独立生效；每日 Credits 仅付费/试用；HungerG 11-30 结束。
- QwenWork：新户 1,000、日签 100、邀请、MiniMax 限免（已结束）分开。
- MonkeyCode：新户 5,000、日签 100、邀请分开。
- TeleAgent：日签 100（¥1.15）+ 月礼 3,000（¥34.50）+ 首登 3,000（¥34.50）；邀请上限不再计入默认可领；稳定月 ¥69、首月约 ¥103.50。
- SCNet：主活动 12-31 23:59；部分 0.1 元商品 12-15；0.1 元为付费商品，不计免费。
- Devin：2026-12-05T02:00:00+08:00 精确截止。
- Qianfan：20 元券 11-30 结束，归档、移出可领金额。
- DeepSeek：¥6 赠额无官方出处，暂停估值。
- Cerebras：$5 一次性、需绑卡；说明绑卡不等于自动扣费。
- Drex：官方页面存在 $5/$25 冲突，标为待核实，按保守 $5 展示。

**88 卡核实状态**

自动清单：docs/PERKS-AUDIT.md（由 npm run report:perks 生成）。当前汇总：

- 88 家、24 个独立 offer、77 家有金额表。
- 证据状态：verified-recent 20、verified-cycle 33、stale 13、third-party-only 16、archived 6。
- 13 张 stale 与 16 张只有 AIHOT 参考来源的卡没有在本轮重新取得官方页面，不能称为「已官方复核」；清单逐条列出。
- 本轮只对首批 7 家做了权益拆分；其余 81 家仍是单条记录，未冒充已拆分。

**未确认事项**

- Drex 的 $5/$25 适用产品与资格。
- Rime 官方定价页（当前来源仍是 AIHOT 参考）。
- ZCode 晚间加码的官方公告/结束日期（只有端内实测）。
- 其余 16 张 AIHOT-only 卡片的官方一手来源。
- 部分卡片 checkedAt 已超过 7/14/30 天分级阈值；CI 只警告，不阻断。

## 五、排行榜隐私报告

**规则实现**

- 公开开启：公开榜可见；他人可看详情；本人可看。
- 公开关闭：公开榜、总数、名次均不包含；他人详情 404；本人详情仍可看（JWT 验证）。
- 公开 + 匿名：列表保留为匿名聚合；他人详情只返回聚合统计，无 user_id/device/avatar/GitHub/heatmap/daily_trend/badges；本人仍可看自己。

**验收证据**

PGlite 数据库测试（test/leaderboard-privacy.test.js，5 个用例全部通过）覆盖：

1. A 公开、B 私密、C 匿名；公开页只有 A/C，排名连续 1/2/3，总数 4 条记录/3 位用户/4 台设备。
2. B 的快照 is_public=true 但实时设置为 false：不出现在列表、count、focus_rank。
3. 封禁 A 后：总数、排名重算，focus_rank 正确。
4. 公开用户 focus_rank 与列表一致。
5. 静态门禁：reader/profile/badge/embed/self-host writer 均使用实时 consent。

错误响应测试：RPC 报错时不泄露 SQL 细节，返回固定错误码。

**缓存失效**

设置页切换公开/匿名后调用 invalidateLeaderboardPreloadState，清空排行榜预加载；下次进入不会显示旧身份。

**自托管**

同一 edge 函数在自托管运行；快照写入 is_public，匿名不写设备后缀；RPC 在 SQL 层脱敏。自托管仍要求登录后读榜（原有私有实例策略），因此「未登录访问公开榜」只在托管/公开实例成立；这是既有产品边界，未擅自放宽。

## 六、测试报告

执行命令与结果（本机 macOS，Node 22.23.4）：

| 命令 | 结果 |
|---|---|
| npm test | 5033 个测试，5009 通过，24 跳过，0 失败（首次全量有 1 个未复现的偶发失败，后续全量 0 失败） |
| npm --prefix dashboard run test | 171 个文件，1536 个测试全部通过 |
| npm --prefix dashboard run typecheck | 通过 |
| npm --prefix dashboard run lint | 通过 |
| npm --prefix dashboard run build | 通过 |
| npm run validate:fast | 11/11 通过 |
| npm run validate:perks | 88 行结构通过；13 条时效提醒（不判红） |
| npm run report:perks | 生成 88 行清单、24 个 offer |
| node --test test/leaderboard-privacy.test.js | 5/5 |
| node --test test/perks-claims-server-merge.test.js | 1/1 |

未执行：生产/托管库迁移、edge 部署、真实云端多设备并发、真实手机设备截图。原因是没有生产凭据，且任务要求不擅自部署；这些属于剩余验收项。

## 七、视觉验收记录

截图位于 docs/screenshots。环境为 Vite 开发服务器；开发态的「实例连接配置不完整」提示在截图时被隐藏，它不是本次 UI。

**福利指南**

- 修改前桌面明色：screenshots/before-perks-desktop-light.png
- 修改后桌面明色：screenshots/perks-desktop-light.png
- 修改后桌面暗色：screenshots/perks-desktop-dark.png
- 修改后手机明色：screenshots/perks-mobile-light.png
- 修改后手机暗色：screenshots/perks-mobile-dark.png
- MobileClaw 三档 offer：screenshots/perks-mobileclaw-desktop-light.png（暗色同名 dark）
- Qoder CN 新户礼品卡/付费日签/已结束 HungerG：screenshots/perks-qoder-cn-desktop-light.png

**排行榜**

- 修改前手机明色：screenshots/before-leaderboard-mobile-light.png（只有「全部」，本轮前没有用户/记录/设备计数与更新时间）
- 修改后桌面明色/暗色：screenshots/leaderboard-desktop-light.png / leaderboard-desktop-dark.png
- 修改后手机明色/暗色：screenshots/leaderboard-mobile-light.png / leaderboard-mobile-dark.png

验收点：手机端可见「0 位用户 · 0 条榜单记录 · 0 台活跃设备」、UTC 口径说明、更新时间位置；福利页三档金额文案与同步状态可见；offer 状态/资格/截止/金额分行显示。

## 八、剩余问题清单

1. **托管部署未执行**：迁移与 edge 函数需要在目标实例部署；未部署时新榜单接口会 fail-closed 返回 503，这是有意的安全选择。
2. **88 卡未全量官方重核**：13 张 stale、16 张 AIHOT-only。需要逐张补官方 URL 与 checkedAt，不能把清单当已核实。
3. **权益拆分只完成首批 7 家**：其余 81 家仍是单条记录；后续按同一 offer 结构迁移。
4. **自托管默认公开**：self-host schema 的 leaderboard_public 默认 true（历史兼容）。若要改为默认私密，需要一次产品决策与迁移；本轮未擅自改变。
5. **旧客户端**：服务端合并可防止旧客户端删除 offer 记录，但旧客户端不会显示 offer 行；这是安全降级，不是完整兼容。
6. **数量口径**：托管榜单当前为账号级快照，自托管可按设备拆行；active_device_count 在托管侧通常等于用户数，不能当成真实设备统计。
7. **社区总量**：开发环境无生产聚合数据，截图显示 0；生产上若权威聚合不可用，会显示「≥ 抽样下界」，不会伪装成实时总量。
8. **24 个跳过测试**：属于仓库既有 CI/环境跳过，不是本次删除。

## 九、提交记录

- f497438e fix(privacy): enforce leaderboard consent server-side and correct perk math
- 64aaa3de fix(perks): queue claim sync, merge device conflicts, and separate estimates from cash
- 2f226f18 feat(perks): split first-batch offers and make leaderboard counts explicit
- 7d052fcf fix(perks): merge claim blobs server-side and document the remediation
- c631d7b8 docs: record the final test count
- 190e01fb fix(privacy,perks): close review findings A-I
- aed6b6be fix(sync): converge new-row CAS and protect the next account
- f2330b07 fix(perks): isolate account ledgers and harden CAS/revisions
- 最新提交（报告落盘）：final CI gate commit
- 分支已推送：origin/fix/perks-privacy-accuracy-2026-12-05
- PR：https://github.com/01UNCLEDOG01/TokenTracker-Plus/pull/10

回滚建议：按提交逆序 revert 即可；数据库迁移可保留（附加列与只读 RPC），edge 函数回滚后旧接口仍可工作，但会失去实时隐私门禁，不建议在隐私修复后回滚 P0。
## 十、第二轮审查补修（A–I）

本节对应 PR #10 独立审查意见；只做定向补修，没有扩大其余 81 家福利的结构改造。

| 编号 | 根因 | 修复文件 | 回归测试 |
|---|---|---|---|
| A | 弹窗内 onToggleOffer 用了作用域外变量 item，点击独立权益会 ReferenceError | PerksPage.jsx 改为 previewItem | PerksPage.test.jsx「弹窗内独立权益可领取」：真实打开 MobileClaw/CodeArts 弹窗并点击领取 |
| B | mergeClaimEntry 只在双方 cleared 相同时保留撤销，单设备领取→取消被服务器旧记录抹掉 | perks-claims.mjs、perks-sync-queue.mjs、tokentracker-public-visibility.ts：entry 增加 updatedAt，按最新状态决定 cleared；旧记录回退到日期比较 | perks-sync-queue.test.js 取消/再领取；perks-claims-server-merge.test.js 单设备取消 |
| C | backfill 只做并集，撤销被下一轮/旧客户端重新加回 | perks-claims.mjs 升级 schema 2（cards/removed/revisions）；客户端与服务端都做 tombstone 合并 | 补录→同步→撤销→同步→重新登录测试；旧 v1 客户端不能复活 |
| D | 超大/非法 perks_claims 被归一化为 null，可能清空账本 | tokentracker-public-visibility.ts：非法返回 400，超大返回 413，只有显式 null 才清空 | perks-claims-server-merge.test.js 三个非法载荷 + 超大载荷 + 显式 null |
| E | 先读、应用层合并、再 upsert 存在并发覆盖窗口 | tokentracker-public-visibility.ts 改为 CAS：UPDATE ... WHERE updated_at=读到的版本，失败重读合并重试（最多 6 次） | 两个 POST 从同一 updated_at 并发提交不同权益，最终两者都在；读取次数证明败者重试 |
| F | 卡册按 provider id 查 claims，offer 卡永远显示未领取，翻牌/连击/筛选错误 | perks-claims.mjs 新增 getPerkCycleClaimState；PerksPage 卡册使用它；flip key 固定为 provider:cycle | 真实弹窗领取 MobileClaw 日/月/新人；两次 CodeArts 一次性权益；翻牌与「已领取/待领取」筛选断言 |
| G | RPC 用 to_jsonb(p) 输出整行，匿名响应仍含 id/period/live_*/models 等内部字段 | 迁移 SQL 改为显式 jsonb_build_object 字段白名单 | leaderboard-privacy.test.js 断言允许字段集合，禁止 id/period/live_*/models/is_public |
| H | 请求中只靠内存 pending，关闭页面会丢；账号切换可能重放 | perks-sync-queue.mjs 持久化 state=inflight，确认成功才清除；owner 隔离；页面重载 resend | 发送中重载恢复；账号 A 的 pending 不会发给账号 B |
| I | 审计脚本只看 category/offers，漏了显式 claimCycles，ZCode 显示 — | report-perks-audit.cjs 合并 claimCycles + category + offers | 重新生成清单，ZCode 行显示 daily |

**补充测试结果**

- npm test：5033 个测试，5009 通过，24 跳过，0 失败
- dashboard 测试：171 个文件、1536 个测试全部通过
- typecheck / lint / build / validate:fast 11/11 / validate:perks 全部通过

**仍需部署验证**

- 托管库必须先执行 20261205120000、20261205120100 与 20261205120200，再部署 edge；否则榜单 reader 会 fail-closed 503。
- 自托管安装器步骤 34 已注册；权限迁移仍只用于托管侧。
- CAS 的并发测试是在内存 mock 上验证协议与重试路径；生产多设备并发仍建议在部署后做一次真实双设备冒烟。
- 匿名字段白名单已在 PGlite 数据库层验证；托管 PostgREST 的实际响应建议部署后再抓一次。
## 十一、第三轮审查补修（J–M）

| 编号 | 根因 | 修复 | 回归测试 |
|---|---|---|---|
| J | 领取账本/补录使用全局 localStorage 键，切换账号会把前一账号的本地数据带入新账号 | 按稳定用户 ID 命名空间：claims/backfill 使用 user:<id> 键；未登录使用 anonymous；旧全局键只做匿名归档，不归属登录账号；PerksPage 在账号切换时重置内存状态与基线；迟到请求不再更新新账号状态 | 真实 React A→退出→B→A 流程；本地存储隔离单测；旧全局键保留且只进入 anonymous |
| K | 补录合并把新增事件的 revisions 改成补录日期零点 | 合并保留获胜事件的真实 revision；normalize 用 revision 与删除时间比较，而不是补录日期；删除/重加/旧客户端重复提交均保持最新操作 | 客户端 merge；真实 edge handler 的 add→sync→remove→sync→re-add→旧客户端重复；normalize revision |
| L | 首次创建 settings 行仍用 upsert，可能覆盖另一台设备刚插入的数据；updated_at 同毫秒无法区分 | settings 增加 claims_revision bigint；CAS 按 revision 条件更新；首次创建改 insert-only，23505 冲突重读后 CAS；同毫秒写入由 revision 区分 | 首次创建双方插入；同 updated_at 并发不同权益；顺序反转；并发重试用尽 |
| M | 队列只有一个全局 key，B 的任务可能覆盖 A 的未同步任务 | 每个账号独立队列键（user:<id> / anonymous）；legacy owner=null 任务不认作当前账号；停止的控制器不能清下一个账号的队列 | A 离线 pending → B 正常同步 → A 恢复；发送中重载；断网重试；延迟成功；账号切换 |

**J–M 关键实现位置**

- dashboard/src/pages/perks/album-data.js：perkClaimsStorageKey / perkBackfillStorageKey、旧全局键 anonymous 归档、owner 读写。
- dashboard/src/pages/PerksPage.jsx：claimsOwner、账号切换重置、迟到请求 guard、owner 读写。
- dashboard/src/lib/perks-claims.mjs：backfill schema 2 tombstone + revision 比较。
- dashboard/src/lib/perks-sync-queue.mjs：perksSyncQueueKey + inflight 持久化。
- dashboard/edge-patches/tokentracker-public-visibility.ts：claims_revision CAS、insert-only 首次创建、revision 合并。
- migrations/20261205120200_claims-revision.sql：claims_revision 列（独立迁移，避免改动已安装步骤的 checksum）。

**第三轮测试结果**

- npm test：5033 个测试，5009 通过，24 跳过，0 失败
- dashboard：171 个文件、1536 个测试全部通过
- typecheck / lint / build / validate:fast 11/11 / validate:perks 通过
- CI（5959a561）：test + validate + build、Windows build、CodeQL / Analyze 四项全绿。

**跨账号迁移说明**

- 旧全局 `tokentracker.perks.claims.v3` 与 `tokentracker.perks.backfill.v1` 不删除；首次读取时复制到 anonymous 命名空间，登录账号不会读取它们。
- 登录账号首次没有自己的 scoped 键时从空账本开始，随后与自己的云端记录合并；不会把旧全局键或另一个账号的 scoped 键合并进来。
- 旧 `tokentracker.perks.sync.v1` 队列键保留但不再被登录账号认领；新队列按账号分别写入 `tokentracker.perks.sync.v2:user:<id>`。
## 十二、第四轮审查补修（N）

**根因**：`normalizeItemClaims()` 把旧 provider 记录折叠进新 offer 时，`mergeLegacyEntry()` 仍按「count 大者获胜 + 双方 cleared 相同才保留」处理；旧 provider 的历史 count 通常更大，会覆盖新 offer 较新的 `cleared`/`updatedAt`/领取日期。

**修复**（dashboard/src/lib/perks-claims.mjs）：

- 显式 offer 状态默认优先；旧 provider 只补足历史 count 和 month 计数，不覆盖操作状态。
- 只有旧 provider 带**严格更新**的 `updatedAt` 时才赢操作状态（版本时间判断）。
- `last` 取最新日期但 `cleared` 只来自获胜状态；`count` 仍取最大值，不重复累计。
- 同日重新领取（offer 较新的 updatedAt、无 cleared）不会被旧 provider 的 cleared 复活。

**回归测试**（test/perks-claims-compat.test.js）：

1. 同一服务商同时有旧 provider 与新 offer；新 offer 取消后云端重新下载 normalize，cleared 保留，count/month 取旧历史。
2. 真实 `togglePerkClaim` 取消 → 下载 → normalize → 同日重新领取 → 再下载 normalize，cleared 不复活。
3. 多设备 merge 后取消仍在、count 不翻倍。
4. 旧 provider 带更新 updatedAt 时仍可按版本时间获胜。
5. re-normalize 幂等。

**额外发现并修复**：沙箱实际 POST 首次领取返回 500，原因是自托管 settings 表没有 `perks_claims` 列。`20261205120200_claims-revision.sql` 现在同时补 `perks_claims jsonb`；修复后首次领取 200、revision=1。

**测试结果**：npm test 5033 个测试，5009 通过，24 跳过，0 失败；dashboard 171 文件/1536 tests；typecheck/lint/build/validate:fast/validate:perks 通过。

**预发布**：见 docs/PRE-RELEASE-CHECKLIST.md。当前没有托管预发布实例凭据，托管备份/迁移/Edge 发布/真实双设备步骤标记 BLOCKED；沙箱实际 HTTP/DB 结果已记录，生产未改动。
## 十三、发布门禁修复（2026-12-05 复审）

### 1. 排行榜授权迁移签名

**根因**：`20261205120000` 创建的 RPC 是 `(text,date,date,integer,integer,uuid[],uuid)`，最后参数为 `uuid`；`20261205120100` 四条授权语句写成 `uuid[], uuid[]`，在真实 PostgreSQL 上授权会找不到函数。

**修复**：四条 `REVOKE/GRANT` 全部改为 `text, date, date, integer, integer, uuid[], uuid`。

**验证**：

- PGlite 回归测试：应用 120100 后 `pg_get_function_identity_arguments` 以 `p_focus_user_id uuid` 结尾；`anon`/`authenticated` EXECUTE=false，`project_admin` EXECUTE=true。
- **真实 PostgreSQL 18.7** 独立实例（非 PGlite）依次执行三个迁移文件：全部 `MIGRATION_OK`；签名、权限和 RPC 返回均验证通过。
- 物理备份/恢复：迁移前复制数据目录（40MB）；恢复副本后函数不存在、新列为空；恢复迁移后数据目录后函数/权限恢复。

### 2. 安全回滚方案

**根因**：旧清单建议回滚到 PR 前排行榜 Edge，但旧 reader 没有实时隐私过滤，旧 badge/embed 只看快照 `is_public`，会重新暴露私密用户。

**修复**：清单明确**禁止**回滚到 PR 前 Edge。安全方案：

- 方案 A：保留当前 5 个隐私版 Edge，只关闭前端入口/路由 503；
- 方案 B：保留隐私版 Edge，RPC 替换为只返回空页的 fail-closed stub（或 DROP → reader 503）；
- 完整回退也只能回到上一版**隐私版** Edge，并在回滚前后验证：公开榜不含私密用户、他人看私密详情 404、本人 200、匿名无 user_id、私密 badge/embed 403。
- 沙箱实际删除 RPC 后返回 `503 LEADERBOARD_PRIVACY_GATE_MISSING`。

### 3. 首次 settings 行 CAS revision

**根因**：首次 insert 成功后仍 `continue` 到下一轮 CAS，第一次成功领取被第二次 update 推到 revision=2。

**修复**：insert 成功直接返回本地 merge，首次写入 revision 精确为 1；只有唯一键冲突才重读并 CAS。

**测试**：

- settings 行不存在：HTTP 200，`claims_revision=1`；
- settings 行已存在且 revision=0：HTTP 200，`claims_revision=1`；
- 两台设备同时首次插入：仍都保留各自不同权益（最终 revision=2）。

### 测试结果

- npm test：5033 个测试，5009 通过，24 跳过，0 失败
- dashboard：171 个文件、1536 个测试全部通过
- typecheck / lint / build / validate:fast 11/11 / validate:perks 通过
- 真实 PostgreSQL 18.7：三个迁移成功；anon/authenticated 无 EXECUTE；project_admin 有 EXECUTE；公开榜返回 Alice + Anonymous，匿名行 user_id=null。
