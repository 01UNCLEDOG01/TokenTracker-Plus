# Agent Instructions

**This file is the single source of truth for how agents work in TT-plus.** It overrides `CLAUDE.md` for fork workflow, documentation, gates, deployment, and working-tree rules. [CLAUDE.md](./CLAUDE.md) is the upstream architecture/conventions/release reference: use it for code-level detail, but when it conflicts with this file on fork workflow or docs, follow `AGENTS.md`.

## Read order for this fork

> **2026-11-01 公开前清扫**：HANDOFF / FORK_STATUS / KNOWN_ISSUES / GATE_REGISTRY 四份内部台账已随 filter-repo 从 git 历史+HEAD 移除，本机继续在仓库根维护（`.gitignore` 挡提交，留底在仓库外归档区）。clone 本仓库看不到这四份文件——本机 AI 协作流程照旧，对外仓库不携带。原内部详细 CHANGELOG 一并退库，仓库里的 `CHANGELOG.md` 是重建的对外版（用户面要点）。
> **2026-11-20 台账瘦身**：新增第五份内部台账 `RELEASE_LEDGER.md`（发版流水账，自 GATE_REGISTRY 尾部迁出）；四台账只留现役内容，历史段落归档到仓库外归档区（mac `~/TT-ledger-archive/`，Windows 机沿用本机归档区），见下方「台账卫生」。

| 顺序 | 文件 | 用途 |
|---|---|---|
| 0 | [HANDOFF.md](./HANDOFF.md) | **接手先读这页**：现役一轮交接（终态、剩余任务与判据；历史交接在归档区，不入库） |
| 1 | [README.md](./README.md) | 对外定位、安装/构建、隐私与许可 |
| 2 | [FORK_STATUS.md](./FORK_STATUS.md) | 当前 HEAD、部署状态、门禁摘要（内部台账，不入库） |
| 3 | [KNOWN_ISSUES.md](./KNOWN_ISSUES.md) | 未完成项、待拍板、已知限制；闭环条目压成一行索引（内部台账，不入库） |
| 4 | [GATE_REGISTRY.md](./GATE_REGISTRY.md) | 提交/部署前必须跑的门禁（内部台账，不入库） |
| 5 | `RELEASE_LEDGER.md` | 发版/跟打/Publish 逐轮流水账：tag、SHA-256、Release id、网络事故（内部台账，不入库；2026-11-20 起发版记账只写这里，不进 GATE_REGISTRY/HANDOFF/KNOWN_ISSUES） |
| 6 | [CHANGELOG.md](./CHANGELOG.md) | 对外版变更日志（2026-11-01 重建入库）；详细内部台账已退库 |
| 7 | [CLAUDE.md](./CLAUDE.md) | 上游架构、代码约定、发布流程参考；fork 规则以本文件为准 |

## Fork-specific working rules

- **Development happens on branch `main` as of 2026-12-10**（此前为 `standalone`；旧 `standalone` 已并入 main，不要继续往旧分支提交。推 `origin/main`；2026-10-29 起 `usage-desk-135` 已作废）。主开发机 = Windows `D:\TokenTrackerPlus\repo`；**2026-11-09 站主购入 mac 立项第二开发机**（clone 在 `~/Projects/TokenTracker-Plus`，Node 22 tar 包装 `~/tools/node22`），mac 上也推同一主线。
- **This fork ships the Windows package + macOS package + source** (**2026-11-09 owner order supersedes the 2026-10-28 Windows-only rule**: the owner bought a Mac and ordered the macOS client). The macOS client evolved twice: a webview shell first (2026-11-10, now legacy — `TokenTrackerMac/Sources/` + `package-macos-legacy.sh`, kept for reference only), then the upstream `TokenTrackerBar` native SwiftUI app vendored wholesale into `TokenTrackerMac/TokenTrackerBar/` (2026-11-11). **Native chain is the shipping one**: built with `xcodebuild` against the committed `TokenTrackerBar.xcodeproj` (**requires full Xcode**; xcodegen is not installed on the build machine, so `project.yml` is documentation-only), release chain `TokenTrackerMac/scripts/bundle-node.sh` → `package-macos.sh` (runs `scripts/verify-macos-package.cjs` on the assembled bundle before any dmg/zip) → install smoke. **2026-11-11 owner re-order**: keep the native form, replace its upstream content with TT-Plus's (branding, 6 locales, fork pets, limits semantics, dashboard page entries, settings contract, quota window) — batches B1–B4 landed; the vendored WidgetKit appex now ships (2026-11-12: restored NSExtension com.apple.widgetkit-extension + sandbox entitlement + ad-hoc signing + embedded via package-macos.sh; no App Group, which would need a paid provisioning profile; registration proved with pluginkit). Do not re-add cross-platform parity gates: the mac client and the Windows shell have no shared implementation to compare against. `scripts/native-qa-server.cjs` + `native-qa-auth.cjs` stay in `scripts/`.
- **CI shape: two jobs, no Linux/macOS client.** `ci.yml` fires only on push/PR to `main`. It runs `test + validate + build` on `ubuntu-latest` (the fast cross-platform Node CLI + dashboard gate, ~2.5 min measured 2026-11-02 — a test runner, **not** a Linux client) and `windows-build` on `windows-latest` (the real packaging gate, ~11 min; the bundled-Node22 suite inside it runs on main pushes only, PRs skip that second ~3.5 min pass). Docs-only pushes (`**.md`, `docs/**`, `.gitignore`) skip both workflows. The repo has been public since 2026-11-01, so standard GitHub-hosted runners are free; the `if: github.event.repository.private == false` guard on `windows-build` stays as a paid-minutes tripwire if it ever goes private again. Do not add macOS/Linux client jobs — there are no clients to compare — and do not widen the triggers.
  - **2026-11-02 correction:** the old "inherited linux suite has permanent platform reds" premise is dead — leftover runner-only divergences are explicit `process.env.CI` skips (KI-055) and the Ubuntu gate is green. `continue-on-error` was removed from that job (it had let a job red hide behind a green run-level badge), so a red there now fails the workflow and mails the owner.
- **Hot-mirroring the installed app is one command: `npm run mirror:installed`** (Windows). On macOS the equivalent refresh is `TokenTrackerMac/scripts/bundle-node.sh` + `package-macos.sh`; the mac app bundles its own EmbeddedServer copy, so server-side changes on mac go through re-bundling, not mirroring. Either platform: do not hand-run GATE_REGISTRY §4 — on 2026-10-27 a bare `dashboard:build` without `TOKENTRACKER_BUILD_PET=1` shipped a tree with no `pet.html`/`quota.html`, and the desktop pet rendered the server's 404 body ("Not Found"). Both packaging chains (bundle-node.ps1 / bundle-node.sh) force the PET build themselves and verify enforces pet/quota as sentinels.
- The legacy worktree/object store (`D:\tt-rebase` / `D:\tt-fork`) was deleted on 2026-10-26 after the one-week keep; the same-disk bare mirror `backup` (`D:\TokenTrackerPlus\archive\tt-fork-backup.git`) was deleted on 2026-10-27 — one disk protects against nothing, and with dual push a bad push would have mirrored anyway. Pre-rewrite history is preserved in private off-repo backups only (read-only archive bundles); it is not reachable from this repository — do not fetch, restore or re-push it. `origin` (TokenTracker-Plus) is the daily push target: push `standalone` → `origin/main`; never push to the upstream author's repo (xiufengsun/TokenTracker).
- After a work batch: update `FORK_STATUS.md` (current state), append to the internal detailed ledger (本机维护、不入库), and add/remove `KNOWN_ISSUES.md` entries. The ledger files are local-only since 2026-11-01 — never commit them.
- **台账卫生（2026-11-20 站主批准的瘦身制）**：内部台账（HANDOFF / FORK_STATUS / KNOWN_ISSUES / GATE_REGISTRY / RELEASE_LEDGER）只留现役内容——HANDOFF 只保最新一轮交接，FORK_STATUS 状态表与「当前验收」必须反映实测现状（曾停在 v1.19.2 六版不纠偏就是反面教材），KNOWN_ISSUES 闭环条目压成一行索引，GATE_REGISTRY 不收发版流水账（写 `RELEASE_LEDGER.md`）。完成的日期段落即时归档到仓库外归档区（mac：`~/TT-ledger-archive/<日期>-<主题>/`，先逐字节 `cp -p` 留底再动正文），不许靠删历史省事。
- Never commit secrets. Put local overrides in `.env.local` (gitignored); `.env.example` is the template. Do **not** create `.dev.vars` (Cloudflare Workers convention, not used here).
- Merging upstream: any commit that changes pricing/billing semantics must be reconciled against local totals before and after. The upstream `-free` → zero-price rule is permanently rejected in this fork.
- Before claiming a UI feature is delivered, read the rendered text/DOM, not only the server endpoint.
- **新增 UI 必须复用原版组件与版式，不许自制一套**（2026-10-28 站主明确要求）。具体到限额页：行 = 标签列（`--tt-limits-label-w`）+ `h-1.5` 圆角轨道 + 右侧百分比列；配色只用 `barColor()` 的 emerald/amber/red；悬浮一律用 `HoverTooltip`（深色玻璃卡），**禁止原生 `title`**；行上要有 `cursor-pointer`；明细只放悬浮提示里，正文不重复；`limit_credits = 0` 的窗口不占行。新增卡片、行类型、图例都按这条走。
- **福利指南统一 A–Z 排序**（2026-11-03 站主明确要求）：`perksData.js` 的 `sortNames` 写中文品牌名全拼与英文品牌名（大写），取较靠前的名称排序；通用描述 AI/MaaS 不单独当品牌。`perks-sort.mjs` 在读取端排序，中英文界面使用同一顺序；新增卡片必须补排序名并通过 `validate:perks`，不可再把可用服务商追加沉底。
- **福利标记按周期判断**（2026-11-03 站主要求）：`daily_claim` 每个北京时间自然日、`monthly_claim` 每月 1 日重置提示；混合卡片两个独立按钮，其他卡片一次性标记。以 `perks-claims.mjs` 为准，v2 存各周期日期，迁移时保留 v1；分类筛选按对应周期，全部分类须整卡所有周期已标记，不能再按旧记录是否存在判断领取状态。
- **福利卡片设计/拆分/周期调整必须先经站主明确同意**（2026-12-09 站主明确规定；起因：2026-12-05 未经站主同意擅自将多周期活动折叠为单卡 `offers` 叠层、改掉 `zcode`/`zcode_intl` 的 `once` 周期并移除 `huawei_codearts` 的 `monthly_claim`）：同一服务商存在多种权益时，按 `tencent_ima` / `tencent_ima_once` 先例拆分为独立卡片或显式保留周期按钮，不得未经站主明确同意擅自重组卡册架构、合并/更改权益周期或改变既有领取键归属。
- **上游吸收建议必须先逐条对照本仓已有能力**（2026-10-30 站主裁定；起因：WorkBuddy CN/AI 拆分本仓早已实现，AI 仍当作可吸收的新功能上报，且不是第一次）。流程：写上游动态报告前，先读 `FORK_STATUS.md` 的能力段与 `src/lib/*-limits.js`、`src/lib/rollout.js` 的来源/卡片清单，对每条上游改动标注「本仓已有 / 部分有（差什么）/ 没有」；没有这一列的报告不许交付。
- **吸收候选按「开源项目其他用户可能用到」评估，禁止按站主个人是否使用来过滤**（2026-11-17 站主第五次重申并要求写入本文件；起因：上游侦察又拿「站主用不用 T3 Code / Muse」当不吸收理由）。本 fork 是开源软件，公开用户的工具面就是覆盖面；站主没用到的工具只要品类对口（编码工具的用量/限额/定价），就按正常候选评估报给站主圈定。已有能力对照（上一条）照旧执行；「先查自家覆盖」与「开源覆盖」两条同时生效，前者防重复造轮子，后者防覆盖面收窄成站主个人工具箱。
- **面向站主的汇报里，专业名词后面必须跟括号大白话解释**（2026-11-17 站主要求，从「拍板事项」扩展到所有回复）。规则：第一次出现的术语/代号/上游编号，后面紧跟括号用一句大白话说清它是什么；同一条回复里同一名词只在首次解释。例：「#1505 worktree 项目归组（worktree=同一仓库的平行工作目录，开发者常用来并行开分支；归组=把这些目录里的用量算回主仓库的名下）」。
- **错误台账（2026-12-10 双入口核对）**：Trae CN 会话开工先读 `C:/Users/Administrator/.trae-cn/memory/trae-cn-error-ledger.md` 的对应项目节与「模式清单」，新错误追加到该文件；ZCode 项目原台账 `~/.zcode/cli/memories/projects/tokentrackerplus-3e2c50a567892288/memory/tt-plus-error-ledger.md` 保留给 ZCode，最后核对停在 2026-12-09，**不要再把它描述成全工具唯一实时文件**。两边都遵守「新日期小节、末尾追加、只增不改」；若跨工具同步同一条教训，各自追加并注明来源，不复制覆盖对方文件。
- **修复凡涉及客户端持久化状态（localStorage、WebView2 缓存、`~/.tokentracker` 下的缓存/快照文件），必须自带迁移或版本失效**（2026-10-30 站主裁定；起因：宠物勾选、榜单图标两次被旧缓存咬，"修好了"在用户端看不到）。验收标准：`mirror:installed` 重启后新行为立即可测，交付说明里不允许出现"请清缓存/请重装"。数据形状变更 → 升 schema/版本号并让旧数据被拒读；新增映射 → 映射放读取端，不许把判定结果烤进快照。
- **读取现役采集游标使用 `src/lib/cursor-store.js` 的 `readCursorStateSummary()`**：大数据模式下 `cursors.json` 是冻结的兼容副本；统计对账与备份必须包含 `cursor-store-v2` 的现役代次，不能把兼容副本当作当前真源。

## 与站主沟通 + 发版凭据（2026-11-12 站主明确要求）

- **要站主拍板的事，必须用大白话写清楚**，否则站主看不懂、无法定夺。规则：①一句话说清「现在什么情况」；②列出可选项（一般 2–3 个），每个只写「对你意味着什么 / 代价 / 风险」；③明确给出我的推荐和理由；④不要用内部代号（B2b、P1、task-7…）当标题，也不要要求站主读代码或台账才能决策。
- **GitHub 发版 token** 存在本机 `.env.local`（`GH_TOKEN` / `GITHUB_TOKEN`，已 gitignore，禁止提交/入库）。发版收尾用它建草稿 Release 并上传 dmg/zip：直接调 REST API（`api.github.com` + `uploads.github.com`）。token 若在聊天或日志里出现过，发版后提醒站主轮换。
- **Supabase 运维凭据同理，先读文件再问人**（2026-12-12 站主令）：`SUPABASE_ACCESS_TOKEN`（`sbp_…`，用于 `supabase link` / `functions deploy`）与 `SUPABASE_DB_PASSWORD`（直连 pooler 跑运维 SQL）都放在 `.env.local` 末尾的「AI / CI 运维凭据」区块。接手时先读该文件；只有值确实为空时才请站主补一次，补完由 AI 写回文件，**不要每个会话重新索要**。每次 `supabase login` 会在控制台生成一个新的 `cli_…` LEGACY 令牌，所以优先用已落盘的 `SUPABASE_ACCESS_TOKEN`，不要反复登录制造垃圾令牌。
## 接手他人已提交交付的验收（2026-12-12 站主反馈后补充）
- **验收前先取「已交付基线」**：他人已推的提交就是基线，`git fetch` 后对它单独验收，不要把自己的改动混进同一批测试再归因。
- **共享 helper 的多条调用路径要分别验**：别人的修复常只覆盖其中一条（例如凭据刷新的 Supabase 路修了、通用路没修）。探针复现原缺陷后再看是否真闭环——**代码「看起来修了」不等于修好**，必须让原症状探针重跑一次。
- **性能/超时类根因必须分段测量再下结论**：先拆成各环节耗时（本地读 / 外部请求 / 共享等待），再说「主要成本是 X」；未测量的归因按「未确认」写。
- **测试红先复跑单文件再归因**：全量红可能来自工作区里他人的在途改动；工作区干净后单文件复跑仍红，才是基线问题。归因给复跑结果，不给推测。
- **合并前处理未跟踪文件与补丁失效**：与上游同名的未跟踪文件会挡住 `git merge --ff-only`；他人提交后自己旧补丁的上下文已变，先对齐基线再在新版上重新施加改动，不硬套旧补丁。
## 推送纪律（2026-11-12 站主确认）
- 按变更影响选门禁：日常改动跑受影响用例和检查，高风险跑模块回归。发布、共享运行时/跨模块变更或定向测试覆盖不足时扩大范围；项目要求的最终全量用同一提交或等效载荷的本地或 CI 证据即可，避免重复跑。合并后先检查新增 diff，重点覆盖冲突、改动入口与受影响回归；载荷等效时复用已有结果。安装产物、热更和实际运行态仍按相应验收项核验。

> 起因：2026-11-11 深夜两个会话在一小时内向 main 推了 8 个提交，撞上 `ci.yml` 的 main 串行 concurrency，导致多个提交的 CI 永远停在 queued（被后来的 push 顶掉，且 GitHub 拒绝重跑），看起来像「GitHub Actions 很慢」，实际是排队规则 + 推送节奏。

1. **一轮改动只推一次**：能合并的先合并，攒成一个 commit 再推；不要一小时内对同一分支推多次。
2. **推之前先对齐**：`git fetch origin` → 确认 `git rev-list --left-right --count origin/main...HEAD` 为 `0 0` 或先 `git rebase origin/main`；禁止在落后时直接推。
3. **禁止 force-push 共享分支**（`main`/`standalone`）；历史只能通过 rebase 前进，不能回退或重写别人的提交。当前有另一个 DSH 会话会并发改仓库，按 origin 为准。
4. **tag 与 Release 只由发版者一个节奏推**：tag 必须指向「已推且 CI 可验证」的提交；发版期间不要插功能提交，发完再继续。
5. **CI 排队时不要再推**：main 的 CI 是串行的（`concurrency: group: ci-<ref>`，只有 PR 会取消旧 run），上一条 CI 还没开始跑就推下一条，会让旧提交永远停在 queued。需要精确验证某个提交时，等队列空再单独 re-run，不要靠连推刷新。
6. **推完自检**：`git status -sb` 确认 ahead/behind 为 `0 0`，`git log --oneline origin/main -1` 与本地 HEAD 一致，再同步台账。
## 版本与发版规则（semver，2026-10-26 起所有接手 AI 必须遵守）

1. **按内容定版本，不按感觉**。每次要出安装包时，先盘点「自上个安装包以来累计的热更」，再选号：
   - 只有 bug 修复、无新功能 → **PATCH**（如 1.0.1）；
   - 含任何新功能（新卡片 / 新来源 / 新页面 / 新交互 / 新数据迁移）→ **MINOR**（如 1.0.1 → 1.1.0：WorkBuddy 配额卡、OMP 会话、速率口径下拉、模型统一、README 六语）；
   - 破坏性变更（数据格式不兼容、移除用户依赖的功能）→ **MAJOR**，且必须先问站主。
2. **单一版本轨**：根 `package.json` 是唯一真源。**现役受管版本文件只有两个**——`package.json` + `TokenTrackerWin/TokenTrackerWin.csproj`（见 `scripts/version-files.cjs` 的 `VERSION_FILES` 数组，只有这 2 条）。macOS 壳不带独立版本文件——`package-macos.sh` 打包时从 `package.json` 注入 Info.plist，`verify-macos-package.cjs` 校验两处一致。`package-lock.json` 的 `version` 字段由 npm 自动同步，不受管；dashboard 的 lock 不含本包版本。**2026-10-28 平台裁剪前的 `TokenTrackerBar/project.yml` 与 `TokenTrackerLinux/*` 五个 manifest 已随目录删除，不要再按旧清单去同步不存在的文件。** 改完必跑 `npm run validate:versions`（两个文件都应为 vX.Y.Z 才放行）。
3. **发版节奏（2026-11-24 站主改定，废除「每日收工一版」）**：**站主让发就发**——发版时机由站主随口一句话触发（含「打包」「发布」「发版」等指令），无固定节奏、不攒批、不等收工；任何会话接到站主发版指令即按第 4 条链路出当批内容的一版（tag 与版本号照常按第 1 条推荐——注释 tag `vX.Y.Z` 指向已推且 CI 可验证的 main 提交，纯修复=PATCH、含新功能=MINOR、破坏性=MAJOR 先问站主）。**mirror（热更）必然跟发版**：`mirror:installed` 热更两棵安装副本后，同一批改动**必须接着走完整发版链**打出安装包——热更是发版的前半段，不是终点，不允许出现「已热更未发版」的挂账状态（2026-11-24 站主明确：「我都说了 mirror 是肯定要发版的」）。macOS 包随批由 mac 会话附到当日最新版（Latest 双端资产齐）。历史节奏存档：2026-11-01 MINOR 批次收尾必发版、2026-11-09 PATCH 同发、2026-11-14 改「每日收工一版」——**该节奏已于 2026-11-24 废除**。
4. **发版链固定顺序**（详见内部台账 GATE_REGISTRY §4，本机维护不入库，坑点已写在注释里）：版本号 → `bundle-node.ps1`（**自带 PET dashboard 构建**——2026-10-31 起不再手工先跑，防陈旧 dist；2026-11-13 起 dist 指纹与构建输入一致时跳过重建，Node 包从国内镜像取并持久缓存、SHA-256 与官方一致才用——旧版直连 nodejs.org 且每次删缓存，实测一次打包 36 分钟全部耗在下载） → `dotnet publish -c Release -r win-x64 --self-contained true`（**三个参数缺一不可**——2026-11-09 FDD 误包事故：漏 `-r` 与 `--self-contained` 会产出无 .NET runtime 的载荷（1029 文件/133MB vs 正确 1266 文件/278MB），壳启动即死且源一致性比对拦不住） → EmbeddedServer 换装进 publish（**robocopy /MIR**；PowerShell `Copy-Item src/*` 通配有「容器→叶项」坑，直接 Copy 会嵌套，1.0.1 首包事故） → `verify-windows-package.cjs`（版本号必须正确、matchedInputs>0、**self-contained 哨兵 coreclr/hostfxr/hostpolicy 缺失即红**——2026-11-09 补，不过不准进 ISCC） → `dotnet test` → `MSYS_NO_PATHCONV=1 ISCC /DMyAppVersion=X.Y.Z`（Git Bash 下 `/D` 会被 MSYS 吃、`$env:` 会被展开——写死 ISCC 路径） → 停 app → `/VERYSILENT` 安装 → FileVersion/端点/哈希冒烟（**包体对账：Setup 应 ≈88.8MB、packageFiles ≈1260**，41.8MB=FDD 废包特征） → 大小 + SHA-256 记账。
   **macOS 行（2026-11-10 起）**：版本号 → `TokenTrackerMac/scripts/bundle-node.sh`（自带 PET 构建 + pinned Node 22.22.2 darwin-arm64 SHA-256 校验） → `TokenTrackerMac/scripts/package-macos.sh`（swiftc → .app → ad-hoc codesign → dmg+zip） → `scripts/verify-macos-package.cjs`（node 二进制 + pet/quota 页哨兵、dist 指纹、Info.plist 与 package.json 版本一致） → `npm test` → 装 `/Applications` 实机冒烟（菜单栏/三窗/端点/退出进程树） → dmg 双开验证单实例 → 大小 + SHA-256 记账。坑：mac 的 npm 在 node_modules/.bin 塞符号链接，bundle-node.sh 已删（运行时不需要，且 verify 的无符号链接断言会红）；打包后不要再动 .app 内文件（会废掉 ad-hoc 签名）。
5. **tag 与推送**：注释 tag `vX.Y.Z`（2026-10-29 独立仓库起取消 `plus-` 前缀——本仓库已无上游 tag 可冲突）；只推本仓库的 `origin`（同盘备份裸库已退役，不恢复双推）。GitHub Release 先建**草稿**（draft）。站主明确要求收尾包含 Publish 时，AI 在测试、一次对抗审查、文件/运行态同步和 push 完成后，核对 tag、附件 SHA-256 与 CI，直接 Publish 并按版本设置 Latest，无需重复请求确认。未获得 Publish 指令时保留草稿。**Publish 前守卫（2026-11-14）**：核对草稿唯一（同秒重复草稿首犯 v1.32.1=445137952）；建草稿后若重切 tag，必须重绑 Release 的 tag_name 再 Publish——v1.32.1 曾一度 untagged-* 致下载 404（1.27.0 旧坑再现）。
6. **发版完成的定义**：内部台账四处（RELEASE_LEDGER 发版流水账 / FORK_STATUS 版本行与门禁表 / HANDOFF 版本行 / GATE_REGISTRY runbook 版本引用）同步更新即算完成——台账均本机维护、不入库，对外仓库只随 `CHANGELOG.md` 对外版同步用户面要点。**2026-11-20 起发版流水账只写 `RELEASE_LEDGER.md`**，GATE_REGISTRY 保持纯 runbook（只记命令与当前版本引用），HANDOFF/KNOWN_ISSUES 不再追加发版记账段。**对外计数门禁（2026-11-15 站主令）**：README 六语中的福利指南家数 / 限额来源数 / AI 工具数由 `test/readme-sync.test.js` 与代码真值绑死（改计数必须连同代码真值同批提交，措辞重写需同步改门禁正则）；Publish 前 PATCH 仓库 About 描述（计数同源），截图引用文件存在性也在同一门禁内。
7. **队列迁移纪律**（发版相关，2026-10-25 事故教训）：任何要改写 `queue.jsonl` 的脚本，对账必须模拟**读取端语义**（`createAsyncQueueReader` 的 last-wins/resolve），不能对原始行求和；先备份、先 dry-run、断言失败拒绝写入。

<!-- INSFORGE:START -->
## InsForge backend

This project uses [InsForge](https://insforge.dev): an all-in-one, open-source Postgres-based backend (BaaS) that gives this app a database, authentication, file storage, edge functions, realtime and an AI model gateway.

- **No project backend exists.** The fork is local-first: cloud features require the user to self-host an InsForge instance and configure it explicitly. The upstream instance (`srctyff5`) is retired and hard-blocked in `src/lib/runtime-config.js` (`LEGACY_INSFORGE_HOSTS`) — persisted installs pointing at it fall back to "no cloud".
- **Skills:** these InsForge skills are installed for supported coding agents. Reach for them before implementing any InsForge feature instead of guessing the API:
  - `insforge`: app code with the `@insforge/sdk` client (database CRUD, auth, storage, edge functions, realtime, AI, email).
  - `insforge-cli`: backend and infrastructure via the `insforge` CLI (projects, SQL, migrations, RLS policies, storage buckets, functions, secrets, schedules, deploys).
  - `insforge-debug`: diagnosing failures (SDK/HTTP errors, RLS denials, auth and OAuth issues) and running security or performance audits.
  - `insforge-integrations`: wiring external auth providers (Clerk, Auth0, WorkOS, Better Auth, etc.) for JWT-based RLS.
  - `find-skills`: discovering additional skills on demand.
- **Credentials:** app code reads keys from `.env.local`; the CLI reads `.insforge/project.json`. Never hardcode or commit keys.

Key patterns:

- Database inserts take an array: `insert([{ ... }])`.
- Reference users with `auth.users(id)`; use `auth.uid()` in RLS policies.
- For storage uploads, persist both the returned `url` and `key`.
<!-- INSFORGE:END -->
