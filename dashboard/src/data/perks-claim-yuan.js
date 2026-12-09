// 每张卡「每周期单次领取」的核算价值（¥）——审计表 perks-value-audit.md 的
// 机器可读版（2026-11-30 站主定谳口径）。站主 2026-11-13 拍板：**我们的
// 审计定价是标准**，AIHOT 的 yuan 不再是唯一依据（他们 2026-11-13 的快照 56 条
// deal 只剩 17 条带 ¥ 换算，且恰好我们映射的卡全被摘价）。
//
// 计价规则（与审计表一致）：
//   - daily 周期 = 单日领取价值（审计表「X/日」，没有明写的用「月合计 ÷ 30」）；
//   - monthly 周期 = 单次月领价值（只计该周期独有的权益，与日签同池的不重复计价）；
//   - once 周期 = 一次标记对应的整体价值（永久免费卡记审计表月价值，一次性券记券面）；
//   - 区间估计一律取保守下限；轻量免费/纯付费/无单价（如七牛超大额）不入表 = 0。
// 改价必须先改审计表，再同步这张表——审计表是唯一真源。
import { yuanForTokens } from "../lib/perks-units.mjs";

export const PERKS_CLAIM_YUAN = {
  // 🟡 amber
  // 27 亿/周（3亿×4 + 5亿×3）÷7 × ¥0.101/M ≈ ¥38.96（站主口径保留 once 周期，保留 27 亿算术修正）。
  zcode: { once: yuanForTokens(2_700_000_000 / 7, 0.101) },
  zcode_intl: { once: yuanForTokens(2_700_000_000 / 7, 0.101) },
  // 三档 Token × 输入牌价保守下限 ¥1.5/M（DeepSeek V4.1 Flash $0.30 +
  // GLM-5.3-Flash $0.15 混合，只按输入计）。100 万 Token = ¥1.50，不是 ¥150
  // ——旧表整体放大了 100 倍（2026-12-05 修正）。新人 2,500 万拆分进 mobileclaw_once。
  mobileclaw: {
    daily: yuanForTokens(1_000_000, 1.5),
    monthly: yuanForTokens(10_000_000, 1.5),
  },
  mobileclaw_once: {
    once: yuanForTokens(25_000_000, 1.5),
  },
  spark: { once: 596 },             // Spark-X2.6 送 10 亿 Token ≥¥596（一次性）
  // 🔴 rose
  loomy: { daily: 19.9 },           // 票面每日 5,000 积分仍值 ¥19.9；2026-11-30 因仅剩 2 款星火模型，档位保守降 rose
  teleagent: { daily: 1.15, monthly: 34.5 }, // 日签 100 分=¥1.15/日 + 月礼 3,000 分=¥34.50/月（不含邀请上限 30,000）
  teleagent_once: { once: 34.5 },   // 首登赠礼 3,000 积分 ≈¥34.50（3 个月有效）
  agentrouter: { daily: 102.88 },   // $25 × 56.9% 官牌算力 ≈¥102.88/日（审计 §1）
  qoder_cn: { daily: 7.2 },         // ¥216/月 ÷30（2026-11-19 起仅付费/试用期可领；历史领取照旧计）
  qoder_cn_gift: { once: 28 },      // 新户礼品卡活动（10 元天猫卡+18 元咖啡卡，两项叠加，至 2026-12-21）
  qoder: { daily: 7.2 },            // 同上（国际版 2026-11-19 10:00 新加坡时区起收紧）
  amd_token_factory: { once: 216 }, // ≈¥216/月（永久免费直连）
  doubaowork: { daily: 6.48 },      // 200 额度 × ¥0.03238（审计 §5 直给）
  workbuddy: { daily: 4.95, monthly: 24.75 },       // 日签 100 分 × ¥0.0495；月 500 基础分
  workbuddy_intl: { daily: 1.49, monthly: 4.95 },   // 日签 30 分；月 100 基础分
  google_ai_studio: { once: 180 },  // ≈¥180/月（永久免费）
  trae_cn: { daily: 5.0, monthly: 25.0 },           // 日 100 分 × ¥0.05；月 500 分
  cerebras: { once: 33.34 },        // 注册赠 $5 × 6.6683；需绑卡，不推荐
  // 免费档（体验版/轻享版）日签 50 分 × ¥0.049/分 = ¥2.45/日。旧表用站主
  // 付费档的 100 分/日，并把畅享版 ¥98 月费当成「每月免费领取」——两者都
  // 不是免费档权益（2026-12-05 修正；付费套餐权益不计入免费账本）。
  huawei_codearts: { daily: 2.45 },
  huawei_codearts_new: { once: 14.7 },     // 新户 300 积分 × ¥0.049/分
  huawei_codearts_student: { once: 196 },  // 学生认证 4,000 积分 × ¥0.049/分（至 12-31）
  qiniu: {},                        // 超大额（每日 1 亿 Token 活动），无单价不入表
  // 🟣 purple
  minimax_code: { daily: 3.56 },    // ¥106.88/月（含周期加码）÷30
  tuanjie_cowork: { daily: 2.57 },  // ¥77.18/月 ÷30
  sensenova: { once: 60 },          // ≈¥60/月（永久免费）
  deepgram: { once: 1334 },         // 注册送 $200 永久额度 × 6.6683（审计表美元券口径）≈¥1,334（一次性，2026-11-23 官网核实）；档位按保守月化（12 个月摊 ≈¥111/月）归 purple，站主可改
  reducto: { once: 1000 },          // 新户 $150 × 6.6683（美元券口径）≈¥1,000（一次性，2026-11-23 官网核实）；档位同 deepgram 先例归 purple
  telnyx: { once: 167 },            // 预试用 $25 × 6.6683 ≈¥167（一次性，2026-11-23 官方支持页核实）
  assemblyai: { once: 333 },        // 新户 $50 × 6.6683 ≈¥333（一次性，2026-11-23 官网核实；官页未写过期条款）
  // opencode：2026-11-30 官方当前限免名单已轮换，保守按 ¥6/日估算。
  // 旧 once ¥30 只给 AIHOT limited deal 用；估算器已把 daily 卡上的 limited
  // deal 归到 daily，once 成了不可领取的孤立周期，2026-12-05 移除。
  opencode: { daily: 6 },
  opencode_go: {},                  // 纯付费渠道，无免费额度
  autoclaw: { daily: 1.0 },         // 站主折扣口径 ≈¥30/月 ÷30（新户礼数额不锚定，不入单次）
  autoclaw_intl: { daily: 1.2 },    // ≈¥36/月 ÷30
  bigmodel: { once: 30 },           // ¥30–60，取保守下限
  qwen: { once: 60 },               // 在架模型 ≈1 亿 Token/90 天 ≈¥60
  // 🔵 blue
  modelscope: { once: 45 },         // 日签 250 魔粒 ≈¥1.5/日，月 ¥45（卡为 once 周期）
  groq: { once: 35 },               // ≈¥35/月（永久免费）
  intern_inkstone: { monthly: 25 }, // ¥25–50，10% 常态口径取保守下限
  cloudflare_workers_ai: { once: 23.76 }, // 每日 10,000 neurons ≈¥23.76/月
  nvidia_nim: { once: 15 },         // ¥15–30 取下限
  cola: { once: 15 },               // ¥15–20 取下限
  tokenrhythm: { once: 18 },        // 实名送 ¥18 代金券
  siliconflow: { once: 16 },        // 每邀 1 人 ¥16
  minimax: { once: 15 },            // 注册送 ¥15
  raccoon: { daily: 0.48 },         // 每日 300 分 × ¥0.001596（§7 直给）
  apigoto: { once: 10 },            // 月 1000 万 TCredits = ¥10
  longcat: { once: 10 },            // ¥10–30/次 取下限
  ant_ling: { monthly: 10 },        // 每月 1 日自动发 ¥10 券
  // 🟢 success
  scnet: { once: 6 },               // 新户 1,000 万 Token（30 天）≈¥6
  agnes_web: { daily: 0.3 },        // ¥9–18/月 取下限 ÷30
  trae: { monthly: 7.2 },           // 免费档每月 $1 额度
  joycode: { monthly: 6.8 },        // 月 10,000 积分 = ¥6.80
  deepseek: {},                     // 公开渠道查无官方赠额出处（AIHOT 11-16 已移除）；暂停估值，不把孤证当已核实（2026-12-05）
  juflowai: { once: 5 },            // 实名领 ¥5 体验金
  unisound_maas: { once: 4 },       // ¥4–8 取下限
  volcengine: { once: 1.2 },        // ≈¥1.20/月（永久免费）
  qwen_work: { daily: 1 },          // 日签 100 分 ≈ ¥1（邀请奖励不入领取账）
  qwen_work_once: { once: 10 },     // 新户 1,000 分 ≈ ¥10（已拆独立卡）
  catpaw: { monthly: 1 },           // ¥1–2 取下限
  // —— AIHOT 2026-11-13 吸收的新卡（估值按我方口径保守下限，待站主复核）——
  officeace: { daily: 2 },         // 100 积分/日 × ¥0.02/分（果办无公开单价，保守）
  meoo: { daily: 2 },              // 2000 积分/日，单价未公开 → 保守 ¥2/日
  tencent_ima: { daily: 0.5 },      // 50 算力/日；算力无公开购价 → 保守锚 1 算力 ≈ ¥0.01（2026-11-14）
  tencent_ima_once: { once: 5 },    // 新人 500 算力（3 个月有效），同一算力锚
  ace_music: { daily: 0.15 },      // 官方免费档 10 积分/日（2026-11-30 核），每次 2 积分出 2 版
  astudio: { daily: 0.4 },         // 100 积分/日 × ¥0.004/分
  wps_lingxi: { daily: 0.5 },      // 100 智点/日（第 7 天起 200）
  wenxin: { daily: 0.5 },          // ERNIE 5.5 Flash 共享 50 次/日
  qianfan: {},                     // 新户 20 元代金券活动已于 2026-11-30 结束（2026-12-05）
  monkeycode: { daily: 0.4 },      // 每日签到 100 点（¥19.9/5000 分口径 ≈¥0.4/日；邀请奖励不入领取账）
  monkeycode_once: { once: 20 },   // 新户 5,000 积分 ≈¥20（已拆独立卡）
  rime: { monthly: 333 },          // $50/月 × 官方汇率 6.6683 ≈ ¥333
  drex: { monthly: 33 },           // $5/月 ≈ ¥33
  livekit: { monthly: 17 },        // $2.5/月 ≈ ¥17
  edgeone: { monthly: 0.3 },       // 50 万 Token/月 ≈ ¥0.3
  tencent_adp: { monthly: 2 },     // 1.5 万 PU/月，PU 无公开价 → 保守
  elevenlabs: { monthly: 5 },      // 1 万积分/月，语音积分保守
  zed: { monthly: 67 },            // 学生 $10/月 ≈ ¥67（试用 $5≈¥33 并入卡面）
  tokenhub: { once: 2.4 },         // 100 万 Token/新户 ≈ ¥2.4
  wechat_miniprogram: { once: 200 }, // 10 亿 Token 单次但限云开发场景，保守 ¥200（待核）
  devin: {},                       // 限时免费模型，无单价
  minicpm_ocr: {},                 // 免费 API，无单价
  stepaudio: {},                   // 限时预览模型，无单价
  somark: {},                      // 免费解析 API，无单价
};