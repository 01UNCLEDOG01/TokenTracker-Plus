# TokenTracker Plus Supabase 一键自部署指南

本指南帮助开源用户用 **1 个免费版 Supabase 项目** 托管 TokenTracker Plus 云端后端（PostgreSQL + Auth + Edge Functions），无需自己购买服务器、无需软路由公网 IP 或内网穿透。

> **双后端兼容**：仓库继续原生兼容既有 **InsForge** 自部署（`scripts/self-host/`，如 J2900 实例），同时也原生支持 **Supabase**（自动识别 `.supabase.co` / `.supabase.in` 域名、`sb_publishable_*` 密钥或 `cloudProvider: "supabase"`，Edge Functions 路径自动走 `/functions/v1/<slug>`）。

---

## 1. 创建免费版 Supabase 项目

1. 注册并登录 [Supabase](https://supabase.com)，新建 1 个免费项目（国内用户建议区域选择 **Singapore (ap-southeast-1)** 或 **Tokyo (ap-northeast-1)**）。
2. 在 **Project Settings → API / API Keys** 记录以下两个公开信息：
   - **Project URL**：例如 `https://<your-ref>.supabase.co`
   - **Publishable / Anon Public Key**：例如 `sb_publishable_...`（或旧版 `eyJ...` 中 `role=anon` 的密钥）
   - ⚠️ 切勿将 `sb_secret_...` / `service_role` 密钥填进前端或公开配置。

---

## 2. 初始化数据库与部署全部 Edge Functions

在仓库根目录执行：

```bash
# 如改动过 migrations/ 或 dashboard/edge-patches/，先重新生成 Supabase 产物
npm run supabase:build

# 登录你的 Supabase 账号（需在交互式终端中按回车打开浏览器完成一次授权）
npx --yes supabase login

# 推送数据库表结构、RLS 安全策略、聚合与排行榜 RPC（无需本机 Docker）
npx --yes supabase db push --remote=<your-ref> --yes

# 设置浏览器端设备授权跳转地址（纯桌面端用户填 http://localhost:7680，有网页端则改为线上域名）
npx --yes supabase secrets set --remote=<your-ref> --yes TOKENTRACKER_DASHBOARD_URL=http://localhost:7680

# 批量云端打包并部署全部 25 个 Edge Functions（无需本地 Docker，自动关闭网关 HS256 限制）
npx --yes supabase functions deploy --remote=<your-ref> --use-api --no-verify-jwt --jobs=4 --yes
```

> **提示**：如果你只是跑在桌面端本地面板（无外部托管网页），不部署前端网页也能直接通过登录/设备授权流同步数据。
>
> **全新安装与既有环境升级入口区分**：
> - **全新 Supabase 实例**：使用 `npm run supabase:build` 生成的全新初始化产物（如 `supabase/migrations/20261209000000_tokentracker_init.sql`、`20261209000100_*`、`20261209000700_*` 等）并通过 `supabase db push` 部署；该初始化产物与已经应用的历史增量迁移文件（`supabase/migrations/` 下后续按时间戳提交的增量迁移）严格区分，冻结的 `20261209000000_tokentracker_init.sql` 仅在 step 39/41 保留历史 CRLF 校验兼容。
> - **既有已安装环境升级**：只应用尚未执行的新增增量迁移文件，**严禁**对已有环境重复执行历史全量初始化 SQL；`node scripts/self-host/reconcile-ledger.cjs` 仅用于其明确支持的历史漏登记步骤（step 36–38）补账，不作为通用升级工具。自部署 InsForge 入口为 `scripts/self-host/install.cjs`。可使用 `npm run check:edge-generated` 与 `npm run check:migrations-generated` 验证生成一致性。
> - **既有 Supabase 实例跟进自部署清单的新步骤**：清单 `scripts/self-host/manifest.cjs` 新增步骤后，`npm run supabase:build` 只把该步骤的安装块（`DO $install$ … END $install$;`）并入冻结的初始化文件，已有步骤的字节不变。初始化文件已登记在 `supabase_migrations.schema_migrations`，`supabase db push` 不会重放它，所以升级时**只执行新步骤的安装块**：从 `supabase/migrations/20261209000000_tokentracker_init.sql` 取出该步骤的 `DO $install$` 块，在 Dashboard SQL Editor 执行，或 `npx --yes supabase db query --remote=<your-ref> --yes -f <step>.sql`。安装块自带幂等判断（该步骤已登记则跳过）和校验和登记（`public.tokentracker_self_host_installations`），已登记步骤的校验和不一致会直接报错，不会悄悄改写。

---

## 3. 配置登录方式（邮箱 / GitHub / Google）

在 Supabase 控制台 **Authentication → URL Configuration** 中设置：

- **Site URL**：你的看板地址（如 `https://<your-dashboard-domain>` 或本地 `http://localhost:7680`）
- **Redirect URLs**：至少加入：
  - `https://<your-dashboard-domain>/auth/callback`
  - `https://<your-dashboard-domain>/reset-password`
  - `http://localhost:7680/auth/callback`
  - `http://127.0.0.1:17680/auth/callback`
  - `tokentracker://auth/callback`（桌面端深链回调）

如需 GitHub / Google 登录，在 **Authentication → Providers** 填入对应 OAuth Client ID/Secret 即可。

---

## 4. 连接桌面端 / CLI / 自建网页

### 方式 A：命令行（CLI & Windows 桌面端共享配置）

将公开 `anon / publishable` 密钥存入本地只读文件（例如 `supabase.anon.key`），执行：

```bash
tracker init \
  --base-url https://<your-ref>.supabase.co \
  --anon-key-file ./supabase.anon.key \
  --dashboard-url https://<your-dashboard-domain>

tracker device-login
tracker sync
```

之后桌面端会通过本地回环代理无缝接入你的 Supabase 实例，后台每 10 分钟增量同步并在托盘/网页显示跨设备账户统计与福利领取同步。

### 方式 B：静态网页端（Vercel / Cloudflare Pages / Netlify）

部署 `dashboard/` 时配置以下环境变量：

```bash
VITE_SUPABASE_URL=https://<your-ref>.supabase.co
VITE_SUPABASE_ANON_KEY=sb_publishable_...
# 可选：控制登录卡片展示哪些 OAuth 按钮，默认 github,google
VITE_SUPABASE_OAUTH_PROVIDERS=github,google
```

---

## 5. 架构与安全说明

- **为什么前端只写公开密钥？** 所有隐私表（`tokentracker_hourly`、`tokentracker_devices`、`tokentracker_user_settings` 等）全部开启 RLS 并对 `anon` / `authenticated` 撤销直接访问权，仅 Edge Functions 内部使用 Supabase 注入的 `SUPABASE_SERVICE_ROLE_KEY` 并在服务端严格校验用户身份（通过 `supabaseAdmin.auth.getUser(jwt)`，同时兼容 `ES256`/`RS256`/`HS256` 及令牌吊销）或设备 `device_token` 的 SHA-256 哈希。
- **免费版配额参考**：个人多设备 + 数位朋友日常开机挂后台，典型 Edge Functions 月调用在数万次级别（免费额度 `500,000 次/月`），数据库几十 MB（免费额度 `500 MB`），出站流量 1–3 GB（免费额度 `5 GB + 5 GB`）。
