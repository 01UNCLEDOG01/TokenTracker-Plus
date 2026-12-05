# 预发布验收清单（2026-12-05）

> 当前环境**没有可用的托管预发布实例**：`.env.local` 的 `INSFORGE_BASE_URL` 为空，机器上也没有 Docker/PostgreSQL 服务。因此：隔离自托管沙箱（真实 HTTP handler + PGlite 数据库）已实际执行；托管预发布/生产步骤标记 **BLOCKED（缺少实例凭据）**，命令保留，生产未改动，等待批准。

## 执行状态总表

| # | 步骤 | 状态 | 证据 |
|---|---|---|---|
| 1 | 数据库备份与恢复验证 | BLOCKED（无预发布库） | §1 |
| 2 | 执行 20261205120000 / 120100 / 120200 | 沙箱 PASS；托管 BLOCKED | §2、§7 |
| 3 | 发布 Edge 函数到预发布 | 沙箱构建 PASS；托管 BLOCKED | 21 个私有函数构建通过 |
| 4 | 公开/匿名/私密排行榜 | 沙箱 PASS | §4 实际 JSON |
| 5 | 全新账号首次领取 | 沙箱 PASS | §5 HTTP 200 + DB revision=1 |
| 6 | 真实双设备并发 + 跨账号隔离 | 沙箱 HTTP 并发 PASS；真机双设备 BLOCKED | §6、React A→退出→B→A |
| 7 | 旧版领取记录迁移 | 沙箱 PASS | §7 normalize 输出 |
| 8 | 回滚 | 沙箱 fail-closed PASS；托管恢复 BLOCKED | §8 |

## 1. 数据库备份和迁移验证

```bash
export STAGING_DATABASE_URL='postgres://...'
mkdir -p backups
pg_dump --format=custom --no-owner --file=backups/pre-n-$(date +%Y%m%d%H%M).dump "$STAGING_DATABASE_URL"
pg_restore --list backups/pre-n-*.dump | head
createdb tt_restore_check
pg_restore --no-owner --dbname=tt_restore_check backups/pre-n-*.dump
psql tt_restore_check -c 'select count(*) from public.tokentracker_user_settings;'
dropdb tt_restore_check
```

验收：备份文件存在、`pg_restore --list` 可读、临时库行数与预发布一致。  
当前：**BLOCKED — 没有预发布数据库连接**；沙箱是内存 PGlite，不能声称完成真实备份演练。

## 2. 执行三个迁移（严格按顺序）

```bash
psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/20261205120000_leaderboard-public-privacy-gate.sql
psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/20261205120100_leaderboard-public-privacy-grants.sql
psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/20261205120200_claims-revision.sql
```

验证 SQL：

```sql
SELECT to_regprocedure('public.leaderboard_public_page(text,date,date,integer,integer,uuid[],uuid)');
SELECT column_name, data_type FROM information_schema.columns
 WHERE table_schema='public' AND table_name='tokentracker_user_settings'
   AND column_name IN ('perks_claims','claims_revision','leaderboard_public');
SELECT has_function_privilege('anon',
  'public.leaderboard_public_page(text,date,date,integer,integer,uuid[],uuid)', 'EXECUTE');
```

沙箱实际结果：函数存在；`claims_revision bigint`、`perks_claims jsonb` 存在；`anon` 无 EXECUTE 权限。  
**沙箱暴露并已修复**：自托管 settings 表原先没有 `perks_claims` 列，CAS 保存会 500；120200 现在同时补该列。

## 3. 发布 Edge 函数

需要发布/更新：tokentracker-leaderboard、tokentracker-leaderboard-profile、tokentracker-badge-svg、tokentracker-embed-svg、tokentracker-public-visibility。

```bash
node scripts/self-host/build-functions.cjs /tmp/tt-pre-release
# 21 private self-host functions built
```

托管发布按实例现有 CLI/控制台流程；发布后确认 5 个函数均为最新源，且 JWT_SECRET / INSFORGE_SERVICE_ROLE_KEY 已注入。  
当前：**沙箱构建 PASS；托管 BLOCKED**。

## 4. 公开/匿名/私密排行榜

沙箱实际 HTTP 响应：

```
PUBLIC_LIST 200
{"names":["Alice","Anonymous"],"ranks":[1,2],"total":2,"users":2,
 "anon":{"rank":2,"user_id":null,"display_name":"Anonymous","is_anonymous":true}}

ANON_LIST 200
{"names":["Alice","Anonymous"],"ids":["<alice-uuid>",null]}

PRIVATE_PROFILE 404 200   # A 看私密 B=404；B 看自己=200
```

托管还要检查 total_entries == unique_user_count（单设备账号）、无空白尾页、切换公开/匿名后缓存失效。  
当前：**沙箱 PASS；托管 BLOCKED**。

## 5. 全新账号首次领取

沙箱实际请求/数据库：

```
FIRST_CLAIM 200
DB: claims_revision=1
DB: perks_claims.providers["mobileclaw-daily"].daily.count=1
```

托管命令：

```bash
curl -sS -X POST "$STAGING_URL/functions/tokentracker-public-visibility" \
  -H "Authorization: Bearer $USER_JWT" -H "Content-Type: application/json" \
  -d '{"perks_claims":{"schema":3,"providers":{"mobileclaw-daily":{"daily":{"last":"2026-12-05","count":1}}}}}'
psql "$STAGING_DATABASE_URL" -c "select claims_revision, perks_claims from public.tokentracker_user_settings where user_id='<uuid>';"
```

验收：HTTP 200；revision 从 1 开始；第二次领取 revision=2；不产生重复账号行。

## 6. 真实双设备并发与跨账号隔离

沙箱实际并发请求（同一账号，两个不同 offer，同时 POST）：

```
CONCURRENT_CLAIMS 200 200
DB revision=2
DB providers=codearts-daily,qwenwork-daily
```

CAS 以 claims_revision 为版本；两个写入最终都保留；同毫秒 updated_at 不影响。  
跨账号隔离在真实浏览器测试 A→退出→B→A 中通过：A/B 的 localStorage 键分别为 tokentracker.perks.claims.v3:user:<uuid>，B 的本地与云端不包含 A 的记录；旧全局键只归档到 anonymous。  
托管仍需两台真实设备/两个 JWT 同时 POST，并查询最终 revision 与两个 offer 都在。

## 7. 旧版领取记录迁移（N）

沙箱实际：云端同时有 mobileclaw.daily（旧 provider，count=10）与 mobileclaw-daily.daily（新 offer，cancel，updatedAt 更新）。客户端 normalize 后：

```json
{"last":"2026-12-05","count":10,"cleared":"2026-12-05",
 "updatedAt":"2026-12-05T03:00:00.000Z","monthKey":"2026-12","monthCount":8}
```

即：旧记录只补足 count/month；新 offer 的取消状态保留；同日重新领取会去掉 cleared，旧记录不会复活。测试同时覆盖多设备 merge 和 re-normalize 幂等。

## 8. 回滚

沙箱实际：删除 leaderboard_public_page 后，榜单接口返回：

```
ROLLBACK_FAIL_CLOSED 503 LEADERBOARD_PRIVACY_GATE_MISSING
```

托管回滚顺序：

1. 回滚 5 个 Edge 函数到上一版本（先恢复旧 reader，避免 503 面向用户）。
2. `DROP FUNCTION public.leaderboard_public_page(...);`
3. 可选：`ALTER TABLE public.tokentracker_user_settings DROP COLUMN claims_revision;`（先确认旧 Edge 不再读取）。
4. is_public 与 perks_claims 为附加列，可保留；如需完全回退，从 §1 备份恢复。
5. 回滚后跑公开榜/详情/首次领取冒烟，确认旧接口恢复。

当前：**沙箱 fail-closed PASS；托管回滚未执行（BLOCKED）**。

## 结论

- 代码、迁移和沙箱实际 HTTP/DB 验收通过；
- N 的旧 provider/新 offer 取消状态回归测试通过；
- 托管预发布与真实双设备验收因缺少实例凭据 **未执行**，不能声称已经完成；生产未改动。
