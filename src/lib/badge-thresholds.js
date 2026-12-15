"use strict";

/**
 * Single authoritative source of TT-plus achievement badge thresholds.
 *
 * Ordered [bronze, silver, gold, diamond].
 * `podium` is lower-is-better (best rank <= threshold).
 */
const THRESHOLDS_VERSION = "ttplus-v1";

const LOCAL_BADGE_THRESHOLDS = Object.freeze({
  project_hopper: [3, 5, 10, 20], // distinct projects
  project_devotion: [1000000, 10000000, 100000000, 1000000000], // max tokens in one project
  night_owl: [4, 12, 36, 90], // active half-hour buckets between 00:00–03:59 local
  early_bird: [4, 12, 36, 90], // active half-hour buckets between 05:00–08:59 local
  around_the_clock: [6, 12, 18, 24], // distinct local hour-of-day buckets (0–23) with any activity
  sprinter: [100, 150, 200, 250], // output tokens per second within one task
  cache_alchemist: [50000000, 500000000, 5000000000, 50000000000], // lifetime cached-input tokens (reads + cache writes)
  deep_thinker: [1000000, 5000000, 20000000, 60000000], // lifetime reasoning output tokens
  real_money: [5, 50, 500, 5000], // lifetime tracked cost, USD
  session_marathon: [3600000, 14400000, 28800000, 43200000], // longest single-session active time, ms (1/4/8/12h)
  frugal_architect: [50000000, 500000000, 2000000000, 10000000000], // lifetime free/zero-cost tokens
  closed_source_loyalist: [10000000, 100000000, 1000000000, 10000000000], // lifetime openai/gpt tokens (hidden badge)
  offgrid_sovereign: [1000000, 10000000, 50000000, 200000000], // lifetime local/offline tokens (hidden badge)
  megacontext_voyager: [200000, 1000000, 5000000, 20000000], // peak hour input/context tokens
  cache_miser: [5, 25, 100, 300], // active hours with high cache hit ratio (>=80%)
  code_cannon: [100000, 500000, 2000000, 10000000], // peak output tokens
  buzzer_beater: [5, 20, 60, 150], // active intervals at hour/day margins
  zen_balancer: [1, 4, 12, 26], // active weeks with zero weekend tokens
  swarm_commander: [5, 20, 60, 150], // active hours with >= 2 distinct sources
  terminal_purist: [7, 30, 90, 180], // active days with >= 90% CLI tokens
  refactor_titan: [2, 6, 15, 30], // most active weeks invested in a single project
  zhipu_sage: [10000000, 100000000, 1000000000, 10000000000], // lifetime glm/zhipu/codegeex tokens
  moonshot_voyager: [10000000, 100000000, 1000000000, 10000000000], // lifetime kimi/moonshot tokens
  minimax_abyss: [10000000, 100000000, 1000000000, 10000000000], // lifetime minimax/abab/m3.1 tokens
  gemini_gemma: [10000000, 100000000, 1000000000, 10000000000], // lifetime google gemini tokens
  hyperspeed_grok: [10000000, 100000000, 1000000000, 10000000000], // lifetime xai grok tokens
  qwen_dynasty: [10000000, 100000000, 1000000000, 10000000000], // lifetime qwen/tongyi tokens
  flash_immortal: [50000000, 500000000, 2000000000, 10000000000], // lifetime flash model tokens
  seedance_master: [10000000, 100000000, 1000000000, 10000000000], // lifetime bytedance/seed/seedance/doubao tokens
  token_arbitrageur: [5, 10, 18, 26], // distinct arbitrage & free/check-in platforms used
  meituan_longcat: [10000000, 100000000, 1000000000, 10000000000], // lifetime meituan longcat tokens
  jd_joy_brother: [500000, 5000000, 50000000, 500000000], // lifetime jd yanxi/joycode/joycoder tokens
  hunyuan_master: [10000000, 100000000, 1000000000, 10000000000], // lifetime tencent hunyuan tokens
  stepfun_voyager: [10000000, 100000000, 1000000000, 10000000000], // lifetime stepfun tokens
  mistral_westwind: [3000000, 30000000, 300000000, 3000000000], // lifetime Mistral/Devstral/Magistral/Pixtral tokens
  nemotron_spiral: [3000000, 30000000, 300000000, 3000000000], // lifetime NVIDIA Nemotron tokens
  phi_disciple: [3000000, 30000000, 300000000, 3000000000], // lifetime Microsoft Phi tokens
  spark_alpaca: [3000000, 30000000, 300000000, 3000000000], // lifetime Meta Llama / Muse Spark weights
  open_commons: [30000000, 300000000, 3000000000, 10000000000], // lifetime open-weight tokens
  iflytek_spark: [10000000, 100000000, 1000000000, 10000000000], // lifetime iFlytek Spark tokens
  sensenova_daily: [10000000, 100000000, 1000000000, 10000000000], // lifetime SenseTime SenseNova tokens
  xiaomi_mimo: [10000000, 100000000, 1000000000, 10000000000], // lifetime Xiaomi MiMo tokens
  dragon_heir: [1, 3, 5, 7], // distinct domestic model families used
  kill_line: [50, 60, 70, 80], // DeepSeek share of lifetime tokens, %
});

const CLOUD_PARITY_BADGE_THRESHOLDS = Object.freeze({
  token_titan: [100000000, 1000000000, 10000000000, 100000000000], // total tokens
  big_day: [10000000, 100000000, 500000000, 3000000000], // best UTC day
  wordsmith: [5000000, 25000000, 100000000, 300000000], // cumulative output tokens
  marathoner: [7, 30, 100, 365], // active days
  streak: [3, 7, 30, 100], // longest consecutive-day run
  weekend_warrior: [5, 20, 50, 100], // Sat/Sun active days (UTC)
  momentum: [2, 6, 15, 40], // best adjacent-week growth (prev week >= 10M floor)
  polyglot: [6, 18, 40, 80], // distinct models
  multitool: [3, 6, 12, 20], // distinct sources
  veteran: [30, 90, 180, 365], // days since the first recorded day
  phoenix: [7, 14, 30, 90], // longest return gap between two active days
  iron_month: [10, 20, 26, 29], // most active UTC days in one calendar month
  full_blast: [50000000, 500000000, 2500000000, 15000000000], // heaviest ISO week
  deep_diver: [1, 2, 3, 5], // distinct models with lifetime >= 1B tokens
  multitool_day: [2, 4, 6, 8], // most distinct sources in one active UTC day
  heart_model: [50, 70, 85, 95], // favorite model's share of lifetime tokens, % (needs >= 5 models)
  claude_survivor: [1000000, 10000000, 100000000, 1000000000], // lifetime claude-family tokens (hidden badge)
  wishing_well: [10000000, 100000000, 1000000000, 10000000000], // lifetime deepseek-family tokens (hidden badge)
  trendsetter: [2, 5, 10, 20], // models first used within 7 days of debut
  podium: [100, 30, 10, 3], // best local rank; lower is better
  pangu_dawn: [1000000, 100000000, 1000000000, 10000000000],
  tianyi_stargazer: [1000000, 100000000, 1000000000, 10000000000],
  ant_songbird: [1000000, 100000000, 1000000000, 10000000000],
  ernie_ink: [1000000, 100000000, 1000000000, 10000000000],
  jiutian_cloud_catcher: [1000000, 100000000, 1000000000, 10000000000],
  yuanjing_network: [1000000, 100000000, 1000000000, 10000000000],
  first_pass_days: [3, 10, 30, 90],
  skill_toolbox: [2, 5, 10, 20],
  grand_slam: [5, 12, 25, 40], // diamond-tier badges, grand_slam itself excluded
});

const ALL_LOCAL_BADGE_THRESHOLDS = Object.freeze({
  ...LOCAL_BADGE_THRESHOLDS,
  ...CLOUD_PARITY_BADGE_THRESHOLDS,
});

const LOWER_IS_BETTER_BADGES = new Set(["podium"]);

module.exports = {
  THRESHOLDS_VERSION,
  LOCAL_BADGE_THRESHOLDS,
  CLOUD_PARITY_BADGE_THRESHOLDS,
  ALL_LOCAL_BADGE_THRESHOLDS,
  LOWER_IS_BETTER_BADGES,
};
