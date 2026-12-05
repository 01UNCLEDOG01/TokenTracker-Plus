import { comparePerks } from "./perks-sort.mjs";

/**
 * 服务商福利指南数据源
 * 包含各个可以免费试用、领取初始额度、每日刷新、签到或具备邀请福利的 AI 服务商与客户端。
 * 每个卡片均配备「专属邀请/优惠注册」与「官网直达」双链接。
 * sortNames 记录中文全拼与英文品牌名（大写）；取较靠前的名称统一按 A-Z 排序。
 *
 * 每行必须带 checkedAt（核对日期）与 sourceUrl（该轮核对所依据的页面），
 * 由 `npm run validate:perks` 校验结构与时效措辞。查不到官方公开口径的数字
 * 一律写「以站内为准」，不许编造具体额度。
 *
 * badgeType = 福利价值等级。2026-11-12 站主定谳并复核（统一量纲 = 单月 30 天
 * 稳定可白嫖的等效人民币价值；一次性按面额走同档门槛）：
 *   neutral 灰   纯本地网关 / 纯付费订阅 / 需绑卡且不推荐，无常规免费额度
 *   success 绿   < ¥10/月（或单次 < ¥10）：轻量额度、$1 级免费档
 *   blue    蓝   ¥10–49/月（或单次 ¥10–29）：免费模型月估、小代金券、日签积分小户
 *   purple  紫   ¥50–149/月（或单次 ¥30–99）：日签积分主力、1 亿 token 一次性、中转站折算
 *   rose    粉   ¥150–499/月（或真一次性 ≥ ¥100 且 ≤ 90 天用完）：日 1 亿 token 连日、积分日签大户
 *   摊月规则（2026-11-13 补则）：年付/全年有效的券一律摊到月再对档（¥300/年 ≈ ¥25/月 → blue 级）；
 *   「单次」锚点只适用于真一次性额度（90 天内用完的 token 包）。
 *   amber   琥珀 ≥ ¥500/月（或单次 ≥ 5 亿 token）：每晚 3 亿 token 级、每日 ¥20+ 算力
 * 折算口径：真金白银取 AIHOT 官方折算；积分按厂商官方购价；免费模型按月用量估算。
 * 全量核算与逐卡归属见 dashboard/src/data/perks-value-audit.md（2026-12-01 修订）。
 * Qoder 国内/国际版：每日 100 Credits 仅付费/试用期可领；HungerG 限免至
 *   2026-11-30 24:00（UTC+8），结束后按届时系数计费，不能把临时限免当常态。
 * Loomy：积分票面约 ¥597/月，但端内仅剩 2 款星火模型，2026-11-30 起按受限实用性保守降为 rose。
 * Agent Router：日签 $25 站内额度，额度含金量约 56.9%（同 token 量站内扣费为
 *   OpenAI 官牌的 1.76 倍，$25 折官牌算力 ≈¥102.88/日，与模型质量无关）；
 *   平台有多次宕机史——站主 2026-11-12 拍板归 rose（粉），不升琥珀。
 */

export const PERK_CATEGORIES = [
  {
    "id": "all",
    "label": "全部服务商"
  },
  {
    "id": "featured",
    "label": "主力推荐"
  },
  {
    "id": "permanent_free",
    "label": "长期免费"
  },
  {
    "id": "gateway",
    "label": "聚合平台"
  },
  {
    "id": "daily_claim",
    "label": "每日可领取积分"
  },
  {
    "id": "monthly_claim",
    "label": "每月福利"
  },
  {
    "id": "big_quota",
    "label": "赠送大额额度"
  },
  {
    "id": "client",
    "label": "客户端/工作台"
  },
  {
    "id": "personal",
    "label": "个人 AI 助手"
  }
];

export const PERK_PROVIDERS = [
  {
    "id": "agent2api",
    "name": "Agent2API (开源本地网关)",
    "sortNames": [
      "AGENT2API"
    ],
    "provider": "agent2api",
    "category": [
      "gateway",
      "client"
    ],
    "badge": "开源本地网关 · 多端账号聚合 · 自动签到打卡",
    "badgeType": "neutral",
    "tags": [
      "开源自建",
      "本地聚合网关",
      "自动签到打卡",
      "转OpenAI接口"
    ],
    "description": "开源免费的本地 AI 逆向代理与多 Agent 聚合网关（GitHub: aimod-cc/Agent2API）。专为打通割裂的 AI 客户端而设计：1. 自动签到打卡：内置定时任务与补签中心，可集中托管 WorkBuddy、小浣熊、AutoClaw、Qoder CN 等平台的每日签到与额度刷新，省去每天手动逐个打开客户端领积分的繁琐；2. 统一转 API：将各平台分散的免费额度与登录态集中聚合，转换为本地标准的 OpenAI 兼容接口（127.0.0.1 端口），供 Cursor、Cline、Cherry Studio、NextChat 等任意第三方开发或对话工具自由调用。",
    "tips": "支持 Windows/macOS 桌面客户端（Tauri）与 Docker 本地部署；凭证与 Token 均保存在本地机器不上传云端，适合搭配各家白嫖额度构建自己的个人私有聚合 API 池。",
    "officialUrl": "https://github.com/aimod-cc/Agent2API",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://github.com/aimod-cc/Agent2API"
  },
  {
    "id": "agentrouter",
    "name": "Agent Router",
    "sortNames": [
      "AGENT ROUTER"
    ],
    "provider": "agentrouter",
    "category": [
      "big_quota",
      "daily_claim",
      "gateway"
    ],
    "badge": "2026-11-12 实测：每日签到 $25 站内额度可用（额度含金量约 56.9%，日等效 ¥100+ 官牌算力；平台有宕机史）",
    "badgeType": "rose",
    "tags": [
      "实测已恢复",
      "美元赠额",
      "多模型路由",
      "海外网络"
    ],
    "description": "**2026-11-03 站主账号实测已恢复：模型状态页 3/3 可用**（gpt-6.1-sol 正常 97.81%、gpt-6-astra 正常 98.13%、gpt-5.6-sol 降级 96.13%，近 24h 可用率 97.76%），此前「无流量」状态解除。**gpt-6-astra 已下线，站主 2026-11-17 端内实测模型侧只剩 2 款可用（gpt-6.1-sol、gpt-5.6-sol，与官方公告口径一致）**（2026-11-17 官方公告；请切换其他可用模型，官方预告后续上新）。签到入口不受影响，每日签到得 **$25**（站内计价口径、非官方美元价，实际可用量以站内为准；签到积分有效期以端内为准）。历史注册与签到额度按官方说法保留。**每成功邀请得 $100** 用量额度，公开价目仅列 gpt-5.6-sol / gpt-6-astra / gpt-6.1-sol / claude-opus-5-5（后者限 svip/test 组）。历史：2026-10-31 站内实测曾显示「无流量」、调用空回（分账号/分节点现象，非全站故障）；2026-11-02 复查官方侧正常——站点与 API 正常响应，公告称折扣倍率已恢复标准价、将按使用规范持续补足额度，但当日模型列表仍显示「无流量」。",
    "tips": "此前流传的「注册送 $125 / 每日签到 $25」每日签到 $25 实测可得（站内计价口径、非官方美元价，实际可用量以站内为准）；一律以官方公告与站内额度页为准；官方 2026-11-17 公告建议尚未绑定邮箱的用户绑定常用邮箱（找回密码防丢号，重要提醒走邮件）。⚠️ 第三方中转聚合站：请求经其服务器转发，勿发送密钥/隐私/敏感代码；Key 用独立账号注册并可随时吊销。",
    "inviteUrl": "https://agentrouter.org/register?aff=tt0I",
    "officialUrl": "https://agentrouter.org",
    "inviteCode": "tt0I",
    "hasInvite": true,
    "checkedAt": "2026-11-17",
    "sourceUrl": "https://agentrouter.org/api/status"
  },
  {
    "id": "agnes",
    "name": "Agnes AI",
    "sortNames": [
      "AGNES AI"
    ],
    "provider": "agnes",
    "category": [
      "permanent_free"
    ],
    "badge": "自研文本/图像/视频免费档",
    "badgeType": "success",
    "tags": [
      "免费档模型",
      "免费 10 RPM",
      "长上下文",
      "多模态"
    ],
    "description": "自研免费档模型换代：文本主力为 agnes-3.0-flash（旧版 agnes-2.5-flash 将于 2026-11-30 下线）；生图 agnes-image-2.0 / 2.1 / 2.5-flash；视频 Agnes Video 2.5 Flash（720p）。官方 2026-09-23 公告把免费档与企业档速率各下调 50%，现为免费 10 RPM、企业 20 RPM。中国站 agnes-ai.cn 与国际站 www.agnes-ai.com 双站可用，均无邀请活动；每日登录领积分的网页版另见「Agnes AI 网页版」卡片。",
    "tips": "早期注册赠送 $0.10 余额，现行是否仍赠未核实，以站内额度为准；选自定义服务商填端点即可接入。",
    "officialUrl": "https://agnes-ai.cn",
    "officialUrlAlt": "https://agnes-ai.com",
    "officialUrlLabel": "中国站直达",
    "officialUrlAltLabel": "国际站直达",
    "hasInvite": false,
    "checkedAt": "2026-11-22",
    "sourceUrl": "https://wiki.agnes-ai.com/zh-Hans/docs/pricing"
  },
  {
    "id": "agnes_web",
    "name": "Agnes AI 网页版",
    "sortNames": [
      "AGNES AI WANGYEBAN",
      "AGNES AI WEB"
    ],
    "provider": "agnes-web",
    "category": [
      "daily_claim"
    ],
    "badge": "每日 600 时效积分（过期清零·不叠加）",
    "badgeType": "success",
    "tags": [
      "网页版",
      "每日600·过期不叠加",
      "谷歌/苹果登录",
      "时效/永久分账"
    ],
    "description": "Agnes AI 的网页版对话工作台（app.agnes-ai.com），需谷歌或苹果账号登录。实测每日登录免费领 600 时效积分——**2026-11-03 复测确认：当日 600 当日有效，过期清零、多日不叠加**（11-01 发的 600 已于 11-03「积分过期 -600」清零、同日再发新的 600，连续登录也只有当日 600 可用，攒不了积分）；永久积分另计（普通新号通常为 0，以端内为准）。无邀请活动。",
    "tips": "时效积分过期清零、多日不叠加，领了尽快用；与永久积分分开核算，消耗顺序以站内为准；网页版与 API 平台（另见「Agnes AI」卡）账号互通、福利互不相干。",
    "officialUrl": "https://app.agnes-ai.com",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://app.agnes-ai.com"
  },
  {
    "id": "qwen",
    "name": "阿里百炼 (通义千问 Qwen)",
    "sortNames": [
      "ALIBAILIAN",
      "QWEN"
    ],
    "provider": "alibaba",
    "category": [
      "featured",
      "big_quota"
    ],
    "badge": "在架模型各送 100 万 Tokens（90天）",
    "badgeType": "purple",
    "tags": [
      "阿里大厂",
      "多模型独立送",
      "旧版三方已下架",
      "用完即停安心模式"
    ],
    "description": "阿里云大模型一站式服务平台。按官方规则每个模型均有独立免费额度（通常 100 万 Tokens、90 天有效，不跨模型合并）；2026-10-29 官方下架清单同时涵盖第三方系列（DeepSeek、Kimi、智谱 GLM、MiniMax 等）与 Qwen 旧版本/快照（qwen-max、qwen-plus、qwen3 系列快照等），清单内模型新用户不再获赠、已发放给老用户的额度仍可继续使用，后续新上线模型仍会发放免费额度。",
    "tips": "免费额度默认在华北2（北京）地域实时推理生效；各模型额度相互独立不混用，建议在控制台开启「免费额度用完即停」开关，避免额度耗尽后产生按量扣费。",
    "officialUrl": "https://bailian.console.aliyun.com",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://help.aliyun.com/zh/model-studio/new-free-quota"
  },
  {
    "id": "amd_token_factory",
    "name": "AMD Token Factory (Radeon Cloud)",
    "sortNames": [
      "AMD TOKEN FACTORY",
      "RADEON CLOUD"
    ],
    "provider": "amd",
    "category": [
      "permanent_free",
      "gateway"
    ],
    "badge": "15 款免费模型 API 免费直连（站点共 18 款）",
    "badgeType": "rose",
    "tags": [
      "AMD 官方",
      "OpenAI 兼容 /v1",
      "DeepSeek/Qwen/GLM",
      "国内手机号可注册"
    ],
    "description": "AMD Radeon Cloud 的 Token Factory（BETA）：登录 AMD 开发者账号领取 Key，即可直接调用「Public Free Model APIs」15 款免费模型（站点共 18 款）——DeepSeek-V4.1-Flash-1017 / DeepSeek-V4-Flash-0731、GLM-5.3-Flash、Qwen3.8-Flash-Next / Qwen3.8-27B、Gemma-4-31B-IT、MiMo-V2.6-Flash、MiniCPM-V-4.7 系列与 d3 / d3-flash 决策模型等（2026-11-03 站主端内实测）。接口为 OpenAI 兼容 /v1 双协议，填入任意兼容客户端即可；支持国内手机号注册、国内可直连。模型卡片带实时负载条（Busy/Idle），免费档限速与用量以站内为准。",
    "tips": "BETA 阶段免费模型列表与限时活动可能随时变动，以官网页面为准；调用前先看模型负载与余量，Busy 时段可能排队；不含邀请活动。",
    "officialUrl": "https://developer.amd.com.cn/radeon/modelapis",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://developer.amd.com.cn/radeon/modelapis"
  },
  {
    "id": "ant_ling",
    "name": "蚂蚁百灵 (Ant Ling)",
    "sortNames": [
      "MAYIBAILING",
      "ANT LING"
    ],
    "provider": "ant-ling",
    "category": [
      "monthly_claim"
    ],
    "badge": "每月 1 日自动发 10 元券（实测已到账）",
    "badgeType": "blue",
    "tags": [
      "蚂蚁集团",
      "OpenAI兼容",
      "月度抵扣券",
      "按量计费"
    ],
    "description": "蚂蚁集团百灵大模型开放平台，OpenAI 兼容地址 api.ant-ling.com/v1，API 按量计费。原每日 50 万 Tokens 免费额度已于 2026-10-31 停止按日发放；改为每月 1 日向新计费平台账户自动发放 1 张 10 元 Token 抵扣券（适用于全部模型，2026-11-01 实测到账，账内显示有效期至 2026-11-30）；历史计费账户完成升级另得一次 20 元 Token 消费券（自实际到账之日起 60 天内有效，适用于全部模型）；券仅可抵扣模型调用消费，不可提现或转让。",
    "tips": "到账查看：百灵计费平台 → 财务管理 → 账户充值 → 赠送额度（悬停可见每张券的适用模型/剩余/有效期）；额度按金额抵扣、与原 Token 数量口径不可直接换算。Ling-3.2-flash 的前两周免费活动已结束，当前按量计费；官方现有 Ling-3.1-flash、Ling-3.0-flash 等限时折扣，属于付费优惠而非免费额度。",
    "officialUrl": "https://developer.ant-ling.com",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "apigoto",
    "retired": true,
    "retiredActivityCount": 1,
    "retiredDeal": {"label": "实名赠会员", "detail": "2026-11-01 订阅制改版同时取消「上线后实名赠送会员」活动——此前实名即赠 1 个月会员（含多并发与全模型直连）。该福利已绝版下线，现仅存 FREE 档每周 250 万 TCredits（≈¥10/月）。"},
    "name": "APIGOTO",
    "sortNames": [
      "APIGOTO"
    ],
    "provider": "apigoto",
    "category": [
      "featured",
      "big_quota",
      "gateway"
    ],
    "badge": "订阅制改版：PLUS 约6折 / PROX10 约5折",
    "badgeType": "blue",
    "tags": [
      "聚合网关",
      "DeepSeek官方token",
      "订阅制",
      "邀请返利"
    ],
    "description": "模型聚合网关平台，订阅套餐走 DeepSeek 官方 token 直连，实测速度快、量大。2026-11-01 起订阅制改版（已订阅用户不受影响）：FREE 并发 2、每周约 2,500,000 TCredits、订阅总额度 10,000,000 TCredits（价值约 ¥10）；PLUS ¥29.9 得约 ¥50 额度（约 6 折，并发 5、每周约 12,500,000）；PROX5 ¥142.00 得约 ¥250（约 55 折，并发 10、每周约 62,500,000）；PROX10 ¥255.6 得约 ¥520（约 5 折，并发 30、每周约 130,000,000）。同日起取消「上线后实名赠送会员」活动；有厂商折扣的模型订阅按 125% 比例计算（厂商已有 80% 折扣，再叠订阅折扣属重复折扣，现修正），OpenAI 整体厂商倍率调整为 0.4X 抵消订阅折扣重复计算。邀请计划：日结佣金 8%（被邀请人每日资金消费折算）+ 每日返利 TCredits 消费 1% / Credits 消费 10%（次日自动发放），推广积分 1,000,000 = ¥1，收益有效期自绑定起一年。",
    "tips": "TokenTracker 已内置 APIGOTO 额度卡实时对照；套餐档位与订阅入口在站内「订阅」页，厂商折扣模型的 125% 计费比例以站内模型价目为准，推广收益与提现细则以站内「推广信息」页为准。",
    "inviteUrl": "https://www.apigoto.com/UNCLEDOG",
    "officialUrl": "https://www.apigoto.com",
    "inviteCode": "UNCLEDOG",
    "hasInvite": true,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://www.apigoto.com"
  },
  {
    "id": "autoclaw",
    "name": "AutoClaw 国内版 (智谱 AutoGLM)",
    "sortNames": [
      "AUTOCLAW GUONEIBAN",
      "AUTOCLAW CN"
    ],
    "provider": "autoclaw",
    "category": [
      "client",
      "daily_claim",
      "big_quota",
      "featured"
    ],
    "badge": "新户领 2 亿 tokens（¥120）+ 每日签到 200 积分",
    "badgeType": "purple",
    "tags": [
      "智谱出品",
      "一键安装Agent",
      "注册领2亿tokens",
      "邀请积分风暴"
    ],
    "description": "智谱 AI 推出的零门槛一键安装本地版 OpenClaw 智能体客户端（国内版），内置 50+ 技能（Skills）与 AutoGLM 浏览器自动化。**新用户注册免费领 2 亿 tokens（价值 120 元）**；**2026-11-09 至 11-15 登录国内版每号可领一次 5,000 万 Tokens**（11-15 23:59 北京时间统一失效，仅限客户端内使用；2026-11-10 官方页核实）；**每日签到 200 积分**（2026-11-13 站主端内实测）；**Free 档 0 元/月、每周发放 2,500 积分**（公开资料核对）；受邀注册可得**最高 4,800 积分**，邀请好友双方享**积分风暴奖励**，可调 GLM-5.3 等主力大模型。",
    "tips": "国内版 autoclaw.zhipuai.cn、国际版 autoclaw.z.ai 两套安装互斥，只装一个；新用户在桌面端登录环节填写邀请码即可领奖励；端内积分福利以「我的积分」页实时为准。",
    "inviteUrl": "https://autoglm.zhipuai.cn/misc/autoclaw-invite?activity_id=autoclaw_fission&channel=fission&source_location=sidebar&target_app=autoclaw&target_app_version=2.1.0&os=win&IC=GX4HHVHS",
    "officialUrl": "https://autoclaw.zhipuai.cn",
    "inviteCode": "GX4HHVHS",
    "hasInvite": true,
    "checkedAt": "2026-11-13",
    "sourceUrl": "https://autoclaw.zhipuai.cn"
  },
  {
    "id": "autoclaw_intl",
    "name": "AutoClaw 国际版 (Z.AI)",
    "sortNames": [
      "AUTOCLAW GUOJIBAN",
      "AUTOCLAW INTERNATIONAL"
    ],
    "provider": "autoclaw",
    "category": [
      "featured",
      "client",
      "daily_claim"
    ],
    "badge": "国际版每日签到 400 credits",
    "badgeType": "purple",
    "tags": [
      "智谱出品",
      "一键安装Agent",
      "每日签到500",
      "国际版独立站"
    ],
    "description": "智谱 AI 推出的零门槛一键安装本地版 OpenClaw 智能体客户端的国际版，内置 50+ 技能（Skills）与 AutoGLM 浏览器自动化。**每日正常签到得 400 credits（2026-11-13 站主端内实测；2026-11-02 旧记录为 500，以端内为准），有效期 7 天**，且经常叠加活动；官网标注注册可领 200M tokens（价值 ¥120，2026-11-02 首页核对），GLM 5.3 限时可享 150% credit 加成，Coding Plan 按档每月首登赠积分（Lite 5,000 / Pro 10,000 / Max 26,000）。国内版与国际版无法共存，只装一个。",
    "tips": "国际版站点 autoclaw.z.ai 与国内版 autoclaw.zhipuai.cn 账号体系独立、安装互斥；国际版暂未核实有邀请活动，积分福利以端内为准。",
    "officialUrl": "https://autoclaw.z.ai",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://autoclaw.z.ai"
  },
  {
    "id": "bigmodel",
    "name": "智谱开放平台 (BigModel / Z.AI)",
    "sortNames": [
      "ZHIPU KAIFANG PINGTAI",
      "BIGMODEL",
      "Z AI"
    ],
    "provider": "zhipu",
    "category": [
      "featured",
      "permanent_free",
      "big_quota"
    ],
    "badge": "老 Flash 系列免费（至下架）+ 新户赠额 + GLM Coding Plan 7 天体验卡",
    "badgeType": "purple",
    "tags": [
      "国内大厂",
      "老Flash免费",
      "免翻直连",
      "兼容OpenAI",
      "编程订阅体验卡"
    ],
    "description": "手机号注册即可使用，无需复杂认证。**老 Flash 系列（GLM-4.7-Flash、GLM-4.5-Flash、GLM-4-Flash-250414 等）全系免费开放至下架**，官方承诺长期免费免 Token 费；新用户完成个人或企业认证另赠 **2,000 万 Tokens 初始额度**；**智谱 GLM Coding Plan（编程订阅）可免费领取 7 天体验卡，含 2,000 积分**（AIHOT 与 goodcase 双源 2026-11-23 核实）。",
    "tips": "国内站 bigmodel.cn、国际站 z.ai，两端均可调用 GLM Flash 免费系列；赠额可用于体验 GLM 主力付费模型；GLM Coding Plan 体验卡以官方活动页为准。",
    "inviteUrl": "https://www.bigmodel.cn/invite?icode=ZaL1bTUfl7pSnDADpfvDjHHEaazDlIZGj9HxftzTbt4%3D",
    "officialUrl": "https://bigmodel.cn",
    "officialUrlLabel": "中国站直达",
    "officialUrlAlt": "https://z.ai",
    "officialUrlAltLabel": "国际站直达",
    "inviteCode": "ZaL1bTUfl7pSnDADpfvDjHHEaazDlIZGj9HxftzTbt4=",
    "hasInvite": true,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://docs.bigmodel.cn/cn/guide/start/pricing.md"
  },
  {
    "id": "catpaw",
    "name": "美团妙手 (CatPaw)",
    "sortNames": [
      "MEITUAN MIAOSHOU",
      "CATPAW"
    ],
    "provider": "catpaw",
    "category": [
      "big_quota",
      "monthly_claim"
    ],
    "badge": "新户送 1,000 积分（1 年有效）+ 每月 200",
    "badgeType": "success",
    "tags": [
      "美团出品",
      "AI编程平台",
      "注册送1000积分",
      "每月赠200积分"
    ],
    "description": "美团推出的妙手 (CatPaw) AI 编程平台，积分制计费。**新用户注册奖励 1,000 积分（自发放起 1 年内有效）**；**基础积分每月发放 200（当月有效）**。积分可用于 AI 代码生成、智能补全与工程调试，余额在「用量管理」页查看。",
    "tips": "每月基础积分的发放日与有效期以端内为准；失效积分可在用量管理页切换失效积分查看。",
    "officialUrl": "https://credit.catpaw.meituan.com",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://credit.catpaw.meituan.com/#/usage"
  },
  {
    "id": "cerebras",
    "name": "Cerebras Inference",
    "sortNames": [
      "CEREBRAS INFERENCE"
    ],
    "provider": "cerebras",
    "category": [
      "big_quota"
    ],
    "badge": "注册赠 $5 · 需绑卡 · 不推荐",
    "badgeType": "neutral",
    "tags": [
      "晶圆级极速推理",
      "OpenAI 兼容",
      "Llama / GPT-OSS / Qwen",
      "需绑信用卡"
    ],
    "description": "Cerebras Inference：主打晶圆级引擎极速推理的海外平台。**2026-11-30 官方定价页与站主实测：注册仅赠 $5 一次性额度，且必须绑定信用卡后才能使用**。可调用 Llama、GPT-OSS、Qwen 等开源模型，OpenAI 兼容接口；但免费门槛低、需承担绑卡与海外访问成本，**不推荐作为常规免费福利**。**绑卡不等于自动扣费**：$5 用完后是否续费取决于账户的自动充值/账单设置，不开启就不会自动扣款。",
    "tips": "先确认是否愿意绑卡再注册；$5 为一次性额度，不按月刷新，用完后请求失败或转按量付费（以账户账单设置为准，不默认自动扣费）。国内访问需海外网络，免费档速率与模型以控制台为准。",
    "officialUrl": "https://cloud.cerebras.ai",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://www.cerebras.ai/inference"
  },
  {
    "id": "cloudflare_workers_ai",
    "name": "Cloudflare Workers AI",
    "sortNames": [
      "CLOUDFLARE WORKERS AI"
    ],
    "provider": "cloudflare",
    "category": [
      "permanent_free"
    ],
    "badge": "每日 10,000 neurons 免费算力",
    "badgeType": "blue",
    "tags": [
      "Cloudflare 官方",
      "每日刷新",
      "不绑卡",
      "海外网络"
    ],
    "description": "Cloudflare Workers AI：免费计划每天送 10,000 neurons（官方统一 AI 算力计费单位，按模型折算，**每天北京时间 08:00 重置、不累积**），覆盖 LLM（Llama 等）、图像、语音转写、嵌入等多类模型，REST / OpenAI 兼容方式调用；免费层超出后请求直接失败、不产生扣费。付费 Workers 计划（$5/月）同样含每日 10,000 neurons，超出部分按约 $0.011 / 千 neurons 计费。",
    "tips": "不同模型的 neurons 消耗差异很大，官方每个模型页标注每输入/输出的 neurons 数并有计算器可估算；免费层超量即停不扣费，适合小流量白嫖；国内访问需海外网络。",
    "officialUrl": "https://developers.cloudflare.com/workers-ai/",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://developers.cloudflare.com/workers-ai/platform/pricing/"
  },
  {
    "id": "huawei_codearts",
    "name": "华为 CodeArts Agent (华为云码道)",
    "sortNames": [
      "HUAWEI YUN MADAO",
      "CODEARTS AGENT"
    ],
    "provider": "codearts",
    "category": [
      "featured",
      "client",
      "daily_claim"
    ],
    "offers": [
      {
        "offerId": "codearts-new-user",
        "providerId": "huawei_codearts",
        "title": "新用户注册 300 积分",
        "titleEn": "300 new-user points",
        "kind": "new_user",
        "claimCycle": "once",
        "eligibility": "new_user",
        "amount": 300,
        "unit": "积分",
        "estimateYuan": 14.7,
        "validForDays": 30,
        "status": "active",
        "sourceUrl": "https://support.huaweicloud.com/offers-codeartsagent/codeartsagent_offers_0004.html",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "codearts-student",
        "providerId": "huawei_codearts",
        "title": "学生认证一次性 4,000 积分",
        "titleEn": "4,000 points after student verification",
        "kind": "student",
        "claimCycle": "once",
        "eligibility": "student",
        "amount": 4000,
        "unit": "积分",
        "estimateYuan": 196,
        "validForDays": 90,
        "endsAt": "2026-12-31T23:59:59+08:00",
        "status": "active",
        "sourceUrl": "https://support.huaweicloud.com/offers-codeartsagent/codeartsagent_offers_0004.html",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "codearts-daily",
        "providerId": "huawei_codearts",
        "title": "免费档每日签到 50 积分",
        "titleEn": "50 points on the free-tier daily check-in",
        "kind": "free",
        "claimCycle": "daily",
        "eligibility": "none",
        "amount": 50,
        "unit": "积分",
        "estimateYuan": 2.45,
        "status": "active",
        "sourceUrl": "https://support.huaweicloud.com/offers-codeartsagent/codeartsagent_offers_0004.html",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "codearts-contest",
        "providerId": "huawei_codearts",
        "title": "Skill 创新赛报名福利（2,000 + 新开通 3,000 积分）",
        "titleEn": "Skill contest signup (2,000 + 3,000 new-service points)",
        "kind": "contest",
        "claimCycle": "once",
        "eligibility": "contest",
        "amount": 5000,
        "unit": "积分",
        "estimateYuan": 245,
        "endsAt": "2026-12-05T23:59:59+08:00",
        "status": "active",
        "sourceUrl": "https://support.huaweicloud.com/offers-codeartsagent/codeartsagent_offers_0004.html",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "codearts-paid-plan",
        "providerId": "huawei_codearts",
        "title": "付费套餐积分（畅享版 ¥98/月 = 2,000 分）",
        "titleEn": "Paid plan credits (¥98/month = 2,000 points)",
        "kind": "paid_promotion",
        "claimCycle": "none",
        "eligibility": "paid",
        "amount": 2000,
        "unit": "积分",
        "estimateYuan": null,
        "status": "active",
        "sourceUrl": "https://support.huaweicloud.com/offers-codeartsagent/codeartsagent_offers_0004.html",
        "verifiedAt": "2026-12-05"
      }
    ],
    "badge": "新户 300 + 学生 4000 + 每日签到 50（免费档；付费档 100–150）",
    "badgeType": "rose",
    "tags": [
      "华为云",
      "代码智能体",
      "每日签到100",
      "学生认证4000"
    ],
    "description": "华为云推出的真实软件工程 AI 编码智能体（积分计费）。**2026-11-30 官方页与站主端内截图核对**：新用户注册送 **300 积分**（30 天有效）；完成学生认证一次性领 **4,000 积分**（90 天有效，活动至 2026-12-31）；每日签到按套餐分档：个人体验版/轻享版 **50 积分**，畅享版/优享版 **100 积分**，尊享版 **150 积分**，当日领取当日有效。**站主当前账号截图显示每日签到 100 积分、今日已领，但该账号属付费档；免费档按 50 分/日核算估值**（付费套餐权益不计入免费领取账本）。Skill 创新赛报名一次性 **2,000 积分**，报名后新开通服务再加 **3,000 积分**，赛期每日签到 **100 积分**，活动至 2026-12-05 23:59，积分有效至 2026-12-26。邀请奖励与历史套餐额度以端内积分明细为准。",
    "tips": "支持 IDE 插件、桌面端、网页端与小程序；每日签到为 50 / 100 / 150 三档（免费档 50、付费档 100–150），估值按免费档 50 分/日。签到入口在「活动福利」，当日领取当日有效；Skill 赛积分统一有效至 2026-12-26。",
    "inviteUrl": "https://devcloud.cn-north-4.huaweicloud.com/chat?source=dmzntgwlb&sourcead=dmzntgwlb1&invitecode=INV-taWTH2T2JcL8d0esH15UMseSLiQN99qbfeb5Gp50u21Mt01_mokNPORaI_CxM_LrKuoTZOJThp9prEXpEqLKxJIQWyMC6hxkWSbV1qmMNFT6eQVyw-81VuMzAonD1G1z-NMbHhOWdDYCrxKsgZHxDHIuFrDivfsf0lorAf7go8L-Ug",
    "officialUrl": "https://www.huaweicloud.com/product/codearts.html",
    "hasInvite": true,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://support.huaweicloud.com/offers-codeartsagent/codeartsagent_offers_0004.html"
  },
  {
    "id": "cola",
    "name": "Cola (AI 拍档)",
    "sortNames": [
      "COLA"
    ],
    "provider": "cola",
    "category": [
      "client"
    ],
    "badge": "受邀注册得 3 天会员 + 2,000 Auto 积分",
    "badgeType": "blue",
    "tags": [
      "AI拍档",
      "工具调用",
      "3天会员体验",
      "Auto积分"
    ],
    "description": "关心你、记得你、接得住工作和生活的 AI 拍档客户端。受邀新用户经邀请链接注册即得 3 天会员体验和 1,000 Auto 积分，在有效期内填写有效邀请码再得 1,000 Auto 积分（合计 2,000），均在注册后 3 天到期。",
    "tips": "Auto 积分自注册起 3 天到期，记得及时用；会员资格、积分余额与收支明细在站内「余额及用量」查看，也可用礼品卡兑换积分或套餐。",
    "inviteUrl": "https://colaos.ai/invite/6DVMGH",
    "officialUrl": "https://colaos.ai",
    "inviteCode": "6DVMGH",
    "hasInvite": true,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://colaos.ai"
  },
  {
    "id": "tuanjie_cowork",
    "name": "团结 Cowork (Tuanjie AI)",
    "sortNames": [
      "TUANJIE COWORK",
      "COWORK",
      "TUANJIE AI"
    ],
    "provider": "tuanjie-cowork",
    "category": [
      "client",
      "daily_claim"
    ],
    "badge": "每日签到 300 · 每周活动最高 +900",
    "badgeType": "purple",
    "tags": [
      "Unity中国",
      "游戏引擎AI",
      "每日打卡300分",
      "每周活动+900"
    ],
    "description": "Unity 中国官方打造的智能协作与编程助手。积分任务中心每日签到固定领 300 积分；**2026-11 新增每周活动**，三项各奖 300 积分、每周最高 +900：①连续 7 个活跃日（连续 7 天登录）；②每周三个活跃日（3 个不同自然日各完成 1 次完整对话）；③每周完成 10 个有效任务（一周内累计 10 次对话）。此前的新人注册礼包官网未公开说明，现行是否仍送以站内为准。",
    "tips": "登录网页端管理后台（codely.tuanjie.cn）进入积分任务中心签到并领取每周活动奖励；**每周活动每周一重置**（连续活跃日、活跃日计数与有效任务数都清零重算）；签到积分有效期为 8 天；签到中断一般不累计。",
    "officialUrl": "https://codely.tuanjie.cn",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://codely.tuanjie.cn"
  },
  {
    "id": "cursor",
    "name": "Cursor (AI 代码编辑器)",
    "sortNames": [
      "CURSOR"
    ],
    "provider": "cursor",
    "category": [
      "client",
      "monthly_claim"
    ],
    "badge": "免费档无限期 · 限量 Agent/Chat 额度",
    "badgeType": "success",
    "tags": [
      "Anysphere",
      "AI优先IDE",
      "免费档",
      "Agent编程"
    ],
    "description": "Anysphere 出品的 AI 优先代码编辑器，2026-10 起与 Grok/X 打包（三合一，订阅由 X Subscription Corp 出售）。免费（Free）档 $0/月、无时间限制，含有限额度的 Agent 与 Chat 请求；刷新周期口径不一：官方价格页现写「每周刷新」（原 Hobby 档的每月刷新与 Tab 补全表述已移除），但端内/接口显示按月重置（2026-11-02 站主面板实测 12/1 重置），以端内为准。2026-10 起新定价分层：Plus $8 / Premium $30 / Super $100 / Ultra $200 每月。",
    "tips": "免费档额度在站内用量页查看；定价分层细节以 cursor.com/pricing 实时为准。",
    "officialUrl": "https://cursor.com",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://cursor.com/pricing"
  },
  {
    "id": "deepseek",
    "name": "DeepSeek 官方开放平台",
    "sortNames": [
      "DEEPSEEK"
    ],
    "provider": "deepseek",
    "category": [
      "featured"
    ],
    "badge": "官方极低资费（新户赠额未证实）",
    "badgeType": "success",
    "tags": [
      "官方直达",
      "顶级推理",
      "低廉单价",
      "开源领军"
    ],
    "description": "DeepSeek 官方 API 开放平台，接口兼容 OpenAI 格式，输入定价以官方文档实时发布（缓存命中价远低于未命中价）。新用户是否赠送体验额度官方未公开说明，请以控制台额度中心的实时政策为准。AIHOT 2026-11-11 口径称首次登录 DSH 桌面端的新用户可得约 ¥6 体验额度（AIHOT 2026-11-16 已无声移除该条目，公开渠道查无官方出处）——该额度属 DSH 客户端，官方 API 文档只承认账户分「赠送余额 / 充值余额」两类并被优先扣减、未公布任何注册赠金数额，充值与赠额一律以控制台额度中心为准。",
    "tips": "官方不设第三方邀请机制，直接前往官网控制台注册即可；如遇官方充值或服务拥堵，可搭配第三方聚合路由作为高可用热备。",
    "officialUrl": "https://platform.deepseek.com",
    "hasInvite": false,
    "checkedAt": "2026-11-16",
    "sourceUrl": "https://api-docs.deepseek.com/zh-cn/quick_start/pricing"
  },
  {
    "id": "doubaowork",
    "name": "豆包工作 (Doubao Work)",
    "sortNames": [
      "DOUBAO GONGZUO",
      "DOUBAO WORK"
    ],
    "provider": "doubao",
    "category": [
      "featured",
      "client",
      "daily_claim"
    ],
    "badge": "30天体验包 + 签到领额度 + 活动 100 额度",
    "badgeType": "rose",
    "tags": [
      "字节大厂",
      "30天体验包",
      "每日签到",
      "活动领100额度",
      "邀请得重置"
    ],
    "description": "首次登录豆包电脑版新用户，可直接领取 **30 天免费体验套餐**（除生视频、Pro 模型外全功能可用，30 天内有效且优先消耗）。新老用户还可参与**每日签到：每天 200 额度、周一翻倍**，累计额度到 500 / 2,000 / 5,000 时再额外奖 200 / 500 / 1,300 额度；活动人人可领 100 额度，官方口径累计签到 30 天合计可得 **8,800 额度（非一次到账，含翻倍与阶梯奖励）**；**2026-11-12 站主实测：连签 19 天共 3,800 额度（每日恰 200），未见周一翻倍**，翻倍/阶梯是否在放以端内为准；签到额度**发放后 30 天有效**；邀请好友双方各得 1 次额度重置机会。",
    "tips": "活动口令经 AI Agent 公益实训营等官方活动渠道发放，以活动页与官方社群为准；下载客户端后通过左下角签到弹窗或头像侧边栏「免费用豆包」参与签到，签到额度立即生效且优先消耗，签到额度的有效期以端内签到页规则为准。",
    "inviteUrl": "https://www.doubao.com/pc/desktop-fission/pro-trial/invited?inviteCode=WIbgDM5zbX",
    "officialUrl": "https://doubao.com/work",
    "inviteCode": "WIbgDM5zbX",
    "hasInvite": true,
    "checkedAt": "2026-11-13",
    "sourceUrl": "https://doubao.com/work"
  },
  {
    "id": "google_ai_studio",
    "name": "Google AI Studio (Gemini)",
    "sortNames": [
      "GOOGLE AI STUDIO",
      "GEMINI"
    ],
    "provider": "google",
    "category": [
      "permanent_free"
    ],
    "badge": "免费 API Key 按模型限速",
    "badgeType": "rose",
    "tags": [
      "谷歌官方",
      "Gemini 系列",
      "免费层数据用于训练",
      "海外网络"
    ],
    "description": "Google AI Studio（Gemini 开发者平台）：谷歌账号登录即可免费领取 API Key，免费档按模型分列速率限制（RPM / TPM / RPD 各模型不同，以控制台 Rate limits 页为准），可零成本调用 Gemini 系列模型。注意：免费层数据可能被用于改进谷歌产品（含训练），介意隐私可选付费层；国内访问需海外网络。",
    "tips": "免费档限额与可用模型随时调整，以控制台显示为准；免费层与付费层数据政策不同，敏感内容走付费层。",
    "officialUrl": "https://aistudio.google.com",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://ai.google.dev/gemini-api/docs/rate-limits"
  },
  {
    "id": "groq",
    "name": "Groq",
    "sortNames": [
      "GROQ"
    ],
    "provider": "groq",
    "category": [
      "permanent_free"
    ],
    "badge": "免费档按模型限速、极速推理",
    "badgeType": "blue",
    "tags": [
      "LPU 极速",
      "Llama / GPT-OSS",
      "OpenAI 兼容",
      "海外网络"
    ],
    "description": "Groq：主打 LPU 极速推理的海外平台，注册即用免费档——无固定金额赠额，改为按模型分列速率限制（每分钟/每日请求数各模型不同，以控制台 Rate Limits 页为准），可免费调用 Llama、GPT-OSS 等开源模型，OpenAI 兼容接口直连客户端。",
    "tips": "免费档没有总金额、只有速率与每日请求数上限，跑量任务注意配额轮换；国内访问需海外网络。",
    "officialUrl": "https://console.groq.com",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://console.groq.com/docs/rate-limits"
  },
  {
    "id": "siliconflow",
    "name": "硅基流动 (SiliconFlow)",
    "sortNames": [
      "GUIJI LIUDONG",
      "SILICONFLOW"
    ],
    "provider": "siliconflow",
    "category": [
      "featured",
      "big_quota",
      "gateway"
    ],
    "badge": "实名送 ¥16 券（至 2026-12-31）· 每邀 1 人再得 ¥16",
    "badgeType": "blue",
    "tags": [
      "主流聚合",
      "送2000万Tokens",
      "极速推理",
      "小模型免费"
    ],
    "description": "聚合 DeepSeek、Qwen 等主流开源大模型，部分小参数模型长期免费开放并发调用。**实名认证专享礼（即日起至 2026-12-31 截止，2026-11-23 官方活动页核对）：新老用户首次完成实名认证，或活动前已通过实名认证者，均可在活动期间手动领取 1 张面值 ¥16 的全平台通用「认证奖励券」（自领取之日起 180 天内有效，逾期失效，每人限领 1 次）**；定价页标免费的模型（PaddleOCR-VL-1.5、BGE 向量/重排系列、Kolors 生图、SenseVoiceSmall 语音、XingChen ASR/GSR 系列、Hunyuan-MT-7B、Xing4.0-29B）**实名后 0 元调用；不含 Pro 版本及其他收费模型，按模型限速**。推荐官计划（2026-11-01 实测）：被邀请人完成注册及实名认证后，邀请人每邀 1 名再得 ¥16 代金券，人数与次数不设上限；注册端新户赠额以站内余额为准。",
    "tips": "代金券全平台模型与服务均可使用；注意使用期限，领取后尽快在有效期内消耗（剩余/有效期以站内「费用明细」为准）；额度支持各类第三方客户端接入，充值亦常设阶梯返赠（活动档位以站内公告为准）。",
    "inviteUrl": "https://cloud.siliconflow.cn/i/667oBtc0",
    "officialUrl": "https://cloud.siliconflow.cn",
    "inviteCode": "667oBtc0",
    "hasInvite": true,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://cloud.siliconflow.cn/me/campaigns/real-name"
  },
  {
    "id": "scnet",
    "name": "国家超算互联网 (SCNet)",
    "sortNames": [
      "GUOJIA CHAOSUAN HULIANWANG",
      "SCNET"
    ],
    "provider": "scnet",
    "category": [
      "featured",
      "big_quota",
      "gateway"
    ],
    "badge": "新户领 1000 万 Token（30 天）· 0.1 元秒杀为付费商品（分商品截止）",
    "badgeType": "success",
    "tags": [
      "国家级算力",
      "0.1元秒杀属付费",
      "批处理",
      "新客赠1000万GLM-5.3-Flash"
    ],
    "description": "国家级超算 MaaS 算力与模型聚合平台。**2026-12-05 按官方活动页与商品页复核：新客尝鲜为 1,000 万 Token 资源包，到账后 30 天有效，每号限领 1 次**（默认 GLM-5.3-Flash，实际发放模型以到账为准）。主活动页标注截至 **2026-12-31 23:59**；部分 **0.1 元秒杀 5,000 万 Tokens 商品**按商品页各自截止（其中一档为 2026-12-15），**属于付费特惠而非免费赠送**，每日库存有限、售完即止。不同商品截止日不同，不能统一写成 11-30 全部结束。",
    "tips": "免费新户礼按 1,000 万 Tokens 核算，档位 success；0.1 元资源包是付费商品，不计入免费领取金额，截止日看具体商品页。国家超算中心算力储备充沛，适合批处理与大规模推理。",
    "officialUrl": "https://www.scnet.cn",
    "hasInvite": false,
    "endsAt": "2026-12-31T23:59:59+08:00",
    "checkedAt": "2026-12-05",
    "sourceUrl": "https://www.scnet.cn/home/subject/maas/index.html"
  },
  {
    "id": "volcengine",
    "name": "火山方舟 (字节豆包大模型)",
    "sortNames": [
      "HUOSHAN FANGZHOU",
      "VOLCENGINE"
    ],
    "provider": "volcengine",
    "category": [
      "featured",
      "big_quota",
      "permanent_free"
    ],
    "badge": "新户每模型 50 万 · 个人每日单模型 200 万",
    "badgeType": "success",
    "tags": [
      "字节大厂",
      "多模型赠送",
      "每日限免额度"
    ],
    "description": "新用户注册火山引擎即获赠**每个模型 50 万 Tokens 推理额度**。个人认证权益升级为**每日单模型 200 万免费 tokens**；企业认证升级为**每日单模型 500 万免费 tokens**。开启安心体验模式后仅消耗赠送额度，超额自动暂停不扣费。",
    "tips": "在控制台创建推理接入点 (ep-xxx) 即可使用；赠额有效期与协作奖励档位变动频繁，领取前先看控制台「免费额度」页。",
    "inviteUrl": "https://volcengine.com/L/YPDTLsCOn8k/",
    "officialUrl": "https://www.volcengine.com/product/doubao",
    "inviteCode": "97QSJU7A",
    "hasInvite": true,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://docs.volcengine.com/docs/ark/model-pricing"
  },
  {
    "id": "spark",
    "name": "讯飞星火 (iFlytek Spark)",
    "sortNames": [
      "XUNFEI XINGHUO",
      "IFLYTEK SPARK"
    ],
    "provider": "spark",
    "category": [
      "featured",
      "permanent_free",
      "big_quota"
    ],
    "badge": "Spark Lite 长期免费 · Spark-X2.6 送 10 亿 Tokens",
    "badgeType": "amber",
    "tags": [
      "1024开发者节",
      "送10亿Tokens",
      "Spark Lite免费",
      "端侧0元"
    ],
    "description": "**自研轻量级模型 Spark Lite 官方永久/长期免费开放调用（0 元/Token，控制台创建应用即用，不占限时额度，支持文本与多轮对话）**。此外 1024 开发者节发布旗舰 Spark-X2.6（293B-A30B 稀疏 MoE、1M 上下文），新老用户实名认证后可在星辰 MaaS **免费领取 10 亿 Tokens 礼包**；端侧 **Spark-X2.6-4B 限时免费（0 元/百万 tokens）**。",
    "tips": "领取入口在星辰 MaaS 首页「Spark-X2.6 赋能开发者」或模型广场；礼包有效期与每人限领次数官网未列明细，领取弹窗为准。",
    "officialUrl": "https://xinghuo.xfyun.cn/spark",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://xinghuo.xfyun.cn/spark"
  },
  {
    "id": "intern_inkstone",
    "name": "书生·端砚 (Intern InkStone)",
    "sortNames": [
      "SHUSHENG DUANYAN",
      "INTERN INKSTONE"
    ],
    "provider": "intern-inkstone",
    "category": [
      "monthly_claim"
    ],
    "badge": "每月 10,000 墨点 · 模型改墨点折扣计费",
    "badgeType": "blue",
    "tags": [
      "上海AI实验室",
      "科研工作台",
      "每月领墨点",
      "墨点折扣计费"
    ],
    "description": "上海人工智能实验室打造的端到端科研工作台，**「墨点计划」每月可免费领取 10,000 墨点**（约合 5,000 万 Token 名义额度）。**免费直用已下线：2026-11-09 19:00 起原 4 款自研模型（Agents-A1、Atria-Dawn、Sage-A1.5、书生-S2）改为墨点折扣计费——2026-12-09 前按 1% 折扣扣墨点（等效 ×100），之后按 10% 折扣（等效 ×10）**（2026-11-13 站主官网核实），折扣到期后的常态化价值需按届时牌价复核。",
    "tips": "支持 OpenAI Chat / OpenAI Responses / Anthropic Messages 三种规范调用（书生-Decision-4B 走 SystemOne）；登录控制台领取当月墨点，各模型墨点单价与上下文长度以「可用模型」页实时为准；折扣政策见官方 Token 计划页（discovery.intern-ai.org.cn/token-plan）。",
    "officialUrl": "https://discovery.intern-ai.org.cn",
    "hasInvite": false,
    "checkedAt": "2026-11-13",
    "sourceUrl": "https://discovery.intern-ai.org.cn"
  },
  {
    "id": "joycode",
    "name": "JoyCode (京东智能编码)",
    "sortNames": [
      "JINGDONG ZHINENG BIANMA",
      "JOYCODE"
    ],
    "provider": "joycode",
    "category": [
      "client",
      "monthly_claim"
    ],
    "badge": "席位每月 10,000 免费积分",
    "badgeType": "success",
    "tags": [
      "京东云",
      "AI编程助手",
      "每月万点",
      "上下文引擎"
    ],
    "description": "京东云推出的一体化 AI 智能编码助手与开发环境，具备仓级上下文理解（CSR）与规约驱动编程能力。官方定价页现行口径为团队版限时免费、按席位发放 10,000 积分/月，用于代码预测续写、智能生成与问答。",
    "tips": "支持 VS Code / JetBrains 插件与桌面客户端；个人与团队档额度口径不同，领取前以官方定价页为准。",
    "officialUrl": "https://joycode.jd.com",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://joycode.jd.com/pricing/"
  },
  {
    "id": "tokenrhythm",
    "name": "基元律动 (TokenRhythm)",
    "sortNames": [
      "JIYUAN LVDONG",
      "TOKENRHYTHM"
    ],
    "provider": "tokenrhythm",
    "category": [
      "featured",
      "big_quota",
      "gateway"
    ],
    "badge": "实名送 ¥18 · 充值最高赠 50%",
    "badgeType": "blue",
    "tags": [
      "实名送18元",
      "有效期一个月",
      "充值最高赠50%",
      "模型特惠"
    ],
    "description": "实名认证即可获得 ¥18 额度（有效期一个月）。**2026-11-30 站主端内截图核对：当前充值福利为满 ¥10 赠 25%、满 ¥50 赠 50%，本金与赠额长期有效**；充值页提供 ¥10、¥50、¥99、¥199 等固定档位及 ¥10–¥100,000 自定义金额，实际赠额以充值页当期规则为准。",
    "tips": "登录后在「我的额度」查看实名赠额是否到账（有效期一个月）；充值前核对当前档位与到账额度，赠额比例和有效期以充值页规则为准。",
    "officialUrl": "https://tokenrhythm.studio",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://tokenrhythm.studio/"
  },
  {
    "id": "juflowai",
    "name": "飓流AI (JULIU AI)",
    "sortNames": [
      "JULIU AI"
    ],
    "provider": "juflowai",
    "category": [
      "featured",
      "gateway"
    ],
    "badge": "实名核验后领 ¥5 体验金 · 价格对齐官方",
    "badgeType": "success",
    "tags": [
      "国产大模型",
      "阿里云/腾讯云合作",
      "双协议兼容",
      "DeepSeek-Harness教程"
    ],
    "description": "国产大模型调用平台，一站式接入满血版国产大模型：阿里云/腾讯云模型合作伙伴，模型来源均调用自官方合作商，质量满血；OpenAI 与 Claude 双协议兼容，一分钟完成第一次调用。注册并自愿完成实名核验后领 5 元体验金，价格对齐上游官方；站内提供 DeepSeek-harness 一键接入教程、保姆级教程与工单客服。",
    "tips": "选自定义服务商填端点即可接入 TokenTracker；体验额度到账与各模型站内价以控制台实时为准。",
    "inviteUrl": "https://juflowai.com/sign-up?aff=UUlZ",
    "officialUrl": "https://juflowai.com",
    "inviteCode": "UUlZ",
    "hasInvite": true,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://juflowai.com/api/home_page_content"
  },
  {
    "id": "longcat",
    "name": "美团 LongCat",
    "sortNames": [
      "MEITUAN LONGCAT",
      "LONGCAT"
    ],
    "provider": "longcat",
    "category": [
      "big_quota"
    ],
    "badge": "每日 1000 万免费额度 · 上新老户有礼 · 邀请各 1000 万",
    "badgeType": "blue",
    "tags": [
      "美团大厂",
      "送千万Tokens",
      "实名互赠",
      "30天有效"
    ],
    "description": "官方页口径：**测试期每位用户每日 1,000 万 Token 免费额度（多模型叠加可达 5,500 万/日）**；端内另按新户礼包发放 1,000 万（2026-11-02 站主实测，两种口径以端内为准）；每次新模型上线再发上线福利：新用户 1000 万 tokens、老用户 500 万 tokens，自动到账（有效期 30 天，以端内为准），缓存命中持续免费。邀请活动（2026-11-02 端内确认在线）：每成功邀请 1 位新用户完成实名认证，双方各得 1000 万 Tokens，奖励自发放起 30 天内有效；另有拼团返现最高 50%。",
    "tips": "赠额单次发放、30 天内用完；平台仅限个人与企业正常体验，禁止批量脚本调用。API 侧另有按量付费与资源包口径。",
    "inviteUrl": "https://longcat.chat/platform/product?inviteCode=WABCQLL3",
    "officialUrl": "https://longcat.chat",
    "inviteCode": "WABCQLL3",
    "hasInvite": true,
    "checkedAt": "2026-11-13",
    "sourceUrl": "https://longcat.chat/platform/docs/zh/faq"
  },
  {
    "id": "loomy",
    "name": "讯飞 Loomy (桌面 AI 工作搭子)",
    "sortNames": [
      "XUNFEI LOOMY",
      "LOOMY"
    ],
    "provider": "loomy",
    "category": [
      "client",
      "daily_claim"
    ],
    "badge": "每日刷新5000 + 任务送1万 + 邀请送5000（每码限1人·每账号奖励上限6次）",
    "badgeType": "purple",
    "tags": [
      "科大讯飞",
      "桌面Agent",
      "任务1万积分",
      "邀请送5000",
      "每日5000积分",
      "仅自有模型",
      "仅2款模型"
    ],
    "description": "科大讯飞打造的桌面级 AI 工作搭子。实测新用户注册并完成任务可获得 10,000 积分，每日登录客户端自动刷新为 5,000 算力池（优先消耗）。**邀请规则（站主端内实测 2026-11-23）**：邀请码**每码限 1 人使用**，单个账号的邀请奖励**上限 6 次**，每次邀请双方各得 5,000 积分；站主专属邀请码为 E5UZR8（现每码限 1 人）。**模型范围变化（站主端内实测 2026-12-01 复核）**：端内第三方模型已全部下架，**仅剩讯飞星火自有 2 款模型可用（Spark X2.6 / X2.6 4B）**；官网首页营销文案仍写支持多款第三方模型，与端内现状不符，以端内为准；公开更新日志未记载下架日期。**档位调整（2026-12-01）**：积分票面仍约 ¥597/月，但可消费场景收窄到 2 款模型，按受限实用性从 rose 再降为 purple，不再列为顶配福利。",
    "tips": "客户端支持目录级隔离与本地数据隐私保障；复制邀请码后在客户端「设置 → 邀请码」处兑换生效（每码限 1 人、每账号奖励上限 6 次）；每日登录赠送积分次日刷新，不跨日累积。",
    "inviteUrl": "https://loomy.xunfei.cn",
    "officialUrl": "https://loomy.xunfei.cn",
    "inviteCode": "E5UZR8",
    "hasInvite": true,
    "checkedAt": "2026-12-01",
    "sourceUrl": "https://loomy.xunfei.cn/docs/user-guide/credits"
  },
  {
    "id": "minimax_code",
    "name": "MiniMax Code (智能编程助手)",
    "sortNames": [
      "MINIMAX CODE"
    ],
    "provider": "minimax-code",
    "category": [
      "featured",
      "client",
      "daily_claim"
    ],
    "badge": "每日登录送积分（第 4/7 天加码）",
    "badgeType": "purple",
    "tags": [
      "国产大厂",
      "M3系列模型",
      "每日签到400",
      "极速代码Agent"
    ],
    "description": "MiniMax 专为开发场景打造的桌面 AI 编程 Agent，搭载 MiniMax M3 与 M3.1-Flash 轻量极速模型。官方积分规则：每日签到得 400 积分，第 4 天与第 7 天各加码 1000，周累计上限 4000，到账积分 30 天内有效。另有限时活动：**H3 Image 图像生成限时免费 10 张（任意规格，用完后消耗积分额度，2026-11-13 AIHOT 核实）**。",
    "tips": "登录 MiniMax Code 客户端后在个人中心积分页每日打卡；新用户注册赠额是否仍发放以站内为准。",
    "officialUrl": "https://minimax.io",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://agent.minimaxi.com/about"
  },
  {
    "id": "minimax",
    "name": "MiniMax 开放平台",
    "sortNames": [
      "MINIMAX KAIFANG PINGTAI",
      "MINIMAX OPEN PLATFORM"
    ],
    "provider": "minimax",
    "category": [
      "big_quota"
    ],
    "badge": "注册送 ¥15 代金券（30 天）",
    "badgeType": "blue",
    "tags": [
      "国产大厂",
      "送15元代金券",
      "超逼真语音"
    ],
    "description": "国内自研大模型前沿厂商。此前实测新注册账户赠送 ¥15 代金券（自注册日起 30 天有效）；官方定价页与公开文档现行已无任何代金券规则字样（2026-11-02 核对），现行是否仍赠以站内为准。支持 MiniMax 全系列文本大模型与高拟真 Speech 语音合成 API。",
    "tips": "国内控制台已迁至 platform.minimax.cn；到账代金券请在费用中心查看有效期，逾期不补发。",
    "officialUrl": "https://platform.minimax.cn",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://platform.minimax.cn/docs/pricing/overview"
  },
  {
    "id": "modelscope",
    "name": "魔搭社区 (ModelScope)",
    "sortNames": [
      "MODA SHEQU",
      "MODELSCOPE"
    ],
    "provider": "modelscope",
    "category": [
      "permanent_free"
    ],
    "badge": "每日 200 魔粒调 API（绑阿里云 +50）",
    "badgeType": "blue",
    "tags": [
      "阿里系",
      "国内直连",
      "Qwen 系全家桶",
      "OpenAI 兼容",
      "魔粒计费"
    ],
    "description": "魔搭社区（ModelScope）API-Inference：**新用户注册即得 350 魔粒**（2026-11-13 站主实测）；**每日登录自动获 200 魔粒，绑定阿里云账号再加 50**（2026-11-10 厂商官方页核实口径，原「每日 2,000 次免费调用」已改魔粒计费）；覆盖 Qwen3-Coder、Qwen 系列、GLM、DeepSeek 等带闪电标记的开源模型（老模型陆续下架），国内可直连；OpenAI 兼容接口，绑定魔搭账号访问令牌即可接入任意兼容客户端，国际站同样提供。",
    "tips": "调用 API-Inference 需绑定已实名的阿里云账号、完善个人信息并验证邮箱；轻量、主流、旗舰模型平均每次扣 0.5 / 1 / 2 魔粒，短期魔粒尽量当天用完；官方建议商用采用商业 API，高并发不保证。",
    "officialUrl": "https://www.modelscope.cn",
    "hasInvite": true,
    "inviteUrl": "https://www.modelscope.cn/register?inviteCode=UNCLEDOG&invitorName=UNCLEDOG",
    "checkedAt": "2026-11-13",
    "sourceUrl": "https://modelscope.cn/docs/model-service/API-Inference"
  },
  {
    "id": "nvidia_nim",
    "name": "NVIDIA Build (NIM)",
    "sortNames": [
      "NVIDIA BUILD",
      "NIM"
    ],
    "provider": "nvidia",
    "category": [
      "permanent_free"
    ],
    "badge": "全模型免费试用 · 40 RPM 限速",
    "badgeType": "blue",
    "tags": [
      "英伟达官方",
      "开源模型多",
      "OpenAI 兼容",
      "海外网络"
    ],
    "description": "NVIDIA Build（build.nvidia.com）：官方现行口径是**全模型可免费原型调用、按速率限制免费（free tier runs on rate limits，无 per-token 计费）**，免绑信用卡，只需 NVIDIA 账号并在 settings 生成 API Key（2026-11-11 官方 FAQ/llms.txt 核对）。限额：多数模型 **≤40 RPM**，站点配置另载 **10,000 请求/日**，具体按模型浮动（Rate limits may vary by model），个人上限显示在 dashboard 右上、超限返回 429。接口 OpenAI 兼容：把 base URL 指向 `https://integrate.api.nvidia.com/v1` 即可接入任意 SDK/客户端。历史口径（2024-09 官方论坛员工答复）为注册送 1,000 API credits、目录试用总上限 5,000（再 4,000 需企业邮箱激活 90 天许可），credit→token 换算官方从未公布、现行站点已不再展示 credits，故卡片不写固定额度。",
    "tips": "免费档按 RPM/日请求数限流，不扣费但会 429，长任务建议自己退避重试；个别标「Free Endpoint」的模型 API 可能尚未开放（以站点模型页能否生成 Key 为准）；国内访问需海外网络。",
    "officialUrl": "https://build.nvidia.com",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://build.nvidia.com/faq"
  },
  {
    "id": "opencode",
    "name": "OpenCode Console",
    "sortNames": [
      "OPENCODE CONSOLE"
    ],
    "provider": "opencode",
    "category": [
      "permanent_free",
      "daily_claim"
    ],
    "badge": "Console 限免模型（需走客户端）",
    "badgeType": "rose",
    "tags": [
      "编程专属",
      "限免模型",
      "OpenAI兼容",
      "客户端接入"
    ],
    "description": "面向终端的 AI 编程平台。**2026-11-30 官方模型页核对**：Console 当前限免模型包括 **Big Pickle、Tidepool Alpha Free、Seaglass Alpha Free、Iceman Free、DeepSeek V4.1 Flash Free、Beam Free、Flint 40B Free、Hy4 flash Free、MiMo-V2.6-Flash Free、Nemotron 3.5 Lightning Free、Nemotron 3.5 Super VL Free、Jev 1.13 Free**。免费档聊天模型需通过 OpenCode 客户端使用，不能当作通用 API；各模型日额度独立、名单会轮换。隐私边界：Big Pickle、Tidepool、Seaglass、Iceman、Flint 的免费期数据可能用于改进模型；Beam 不用于训练但安全日志保留 30 天，且不向中国大陆及港澳等地区开放；Nemotron 免费端点仅限测试，日志可能用于改进 NVIDIA 产品。",
    "tips": "使用 GitHub 或 Google 账号登录后获取 Key；免费模型会定期轮换，接入前先确认当前名单。需要通用 API 时改用付费模型或 OpenCode Go。",
    "officialUrl": "https://console.opencode.ai",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://opencode.ai/docs/console/models/"
  },
  {
    "id": "opencode_go",
    "name": "OpenCode GO",
    "sortNames": [
      "OPENCODE GO"
    ],
    "provider": "opencode",
    "category": [
      "featured",
      "gateway"
    ],
    "badge": "$10 享 $100 DeepSeek 额度 · 超高性价比",
    "badgeType": "neutral",
    "tags": [
      "超值付费",
      "DeepSeek高速",
      "10倍杠杆额度",
      "IDE终端接入"
    ],
    "description": "面向重度编码 Agent 的超值订阅服务。**$10/月订阅套餐可享受高达 $100 等值额度** 的 **DeepSeek-V4.1-Flash** 高速推理（官方已将其额度上限永久提升至 $100，享受 10 倍杠杆性价比）。在各大平台免费期陆续结束后，适合作为长期稳定的高性价比主力模型网关。",
    "tips": "付费订阅制（非免费白嫖），按 5 小时滚动限额 20%、周限额 50% 保护并发；获取 Key 后通过 /connect 命令直接连接 OpenCode 终端与各 IDE 插件。",
    "officialUrl": "https://opencode.ai",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://opencode.ai"
  },
  {
    "id": "openrouter",
    "name": "OpenRouter",
    "sortNames": [
      "OPENROUTER"
    ],
    "provider": "openrouter",
    "category": [
      "permanent_free",
      "gateway"
    ],
    "badge": "十余款 :free 免费模型",
    "badgeType": "success",
    "tags": [
      "全球聚合",
      "免绑信用卡",
      "常年免费档",
      "海外直连"
    ],
    "description": "全球领先的统一模型路由平台。官方模型接口实时计数：带 :free 标记的免费模型十余款（2026-11-02 实测 14 款，含 Gemma、Nemotron、Inkling 等开源版本，Llama/DeepSeek/Qwen 系已轮换下架），无需绑定支付方式即可调用；免费模型清单会随上游上下架变动。",
    "tips": "免费档按日限流：累计充值不足 $10 每日约 50 次、累计满 $10 每日 1,000 次（按累计充值金额定档，另有 20 次/分钟限速），适合轻量测试与无成本探索。",
    "officialUrl": "https://openrouter.ai",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://openrouter.ai/docs/api-reference/limits"
  },
  {
    "id": "qwen_work",
    "name": "千问办公 (QwenWork)",
    "sortNames": [
      "QIANWEN BANGONG",
      "QWENWORK"
    ],
    "provider": "qwenwork",
    "category": [
      "client",
      "daily_claim"
    ],
    "offers": [
      {
        "offerId": "qwenwork-new-user",
        "providerId": "qwen_work",
        "title": "新人注册 1,000 积分",
        "titleEn": "1,000 new-user points",
        "kind": "new_user",
        "claimCycle": "once",
        "eligibility": "new_user",
        "amount": 1000,
        "unit": "积分",
        "estimateYuan": 10,
        "status": "active",
        "sourceUrl": "https://qwenwork.cn",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "qwenwork-daily",
        "providerId": "qwen_work",
        "title": "每日签到 100 积分",
        "titleEn": "100 points on daily check-in",
        "kind": "free",
        "claimCycle": "daily",
        "eligibility": "none",
        "amount": 100,
        "unit": "积分",
        "estimateYuan": 1,
        "status": "active",
        "sourceUrl": "https://qwenwork.cn",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "qwenwork-invite",
        "providerId": "qwen_work",
        "title": "邀请双方各 1,000 积分",
        "titleEn": "1,000 points for both inviter and invitee",
        "kind": "invite",
        "claimCycle": "none",
        "eligibility": "invite",
        "amount": 1000,
        "unit": "积分",
        "estimateYuan": null,
        "status": "active",
        "sourceUrl": "https://qwenwork.cn",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "qwenwork-minimax",
        "providerId": "qwen_work",
        "title": "MiniMax-M3.1-Flash 限时免费",
        "titleEn": "MiniMax-M3.1-Flash limited free window",
        "kind": "trial",
        "claimCycle": "once",
        "eligibility": "none",
        "estimateYuan": null,
        "startsAt": "2026-11-26T11:00:00+08:00",
        "endsAt": "2026-12-02T23:59:59+08:00",
        "status": "ended",
        "sourceUrl": "https://docs.qwenwork.cn/activity/minimax-m3-1-flash-free",
        "verifiedAt": "2026-12-05"
      }
    ],
    "badge": "新户 1000 · 每日签到 100 · 邀请双方各 1000 · MiniMax 限免至 12-02",
    "badgeType": "success",
    "tags": [
      "阿里大厂",
      "一站式Agent",
      "每日签到100",
      "邀请各得1000",
      "打通钉钉",
      "MiniMax限免"
    ],
    "description": "阿里巴巴推出的一站式 AI Agent 办公平台，支持直接生成 Word、PPT、Excel 与可用代码。**2026-11-30 站主端内实测：新用户注册合计获得 1,000 积分（站主绑定微信后按 200 + 800 到账），每日签到可得 100 积分**；官方说明 1,000 积分相当于 500 万 Tokens。**邀请活动：每位受邀好友注册并填写邀请码后双方各得 1,000 积分（500 万 Tokens），最多邀请 20 人**。**MiniMax-M3.1-Flash 限时免费（官方公告）：2026-11-26 11:00 至 2026-12-02 23:59（北京时间）**，个人版/企业标准版在官方渠道使用该模型不消耗积分，其他模型仍按正常规则计费；国际版与企业旗舰版不参与。按现有积分价值口径，日签 100 积分约 ¥1/日、新户 1,000 积分约 ¥10，仍属小额免费档；付费档与积分有效期以端内为准。",
    "tips": "支持 Windows / Mac 桌面客户端与网页端，手机号或钉钉扫码一键登录；邀请码在「左下角头像 → 权益兑换」填写。剩余积分与签到明细在端内「设置 → 订阅和用量」查看，其他积分经充值或活动获取、有效期以具体规则为准。MiniMax-M3.1-Flash 仅限个人版/企业标准版、官方渠道、活动期内文本推理不扣积分；多模态、联网搜索等附加能力仍可能扣积分。",
    "officialUrl": "https://qwenwork.cn",
    "inviteUrl": "https://qwenwork.cn",
    "inviteCode": "503156",
    "hasInvite": true,
    "checkedAt": "2026-12-01",
    "sourceUrl": "https://docs.qwenwork.cn/activity/minimax-m3-1-flash-free"
  },
  {
    "id": "qiniu",
    "name": "七牛云 (Qiniu Cloud)",
    "sortNames": [
      "QINIU YUN",
      "QINIU CLOUD"
    ],
    "provider": "qiniu",
    "category": [
      "featured",
      "permanent_free",
      "big_quota"
    ],
    "badge": "conatus-free 认证每日 1 亿（活动至 2026-12-31）",
    "badgeType": "rose",
    "tags": [
      "每日一亿Tokens",
      "用完即停不扣费",
      "邀请返300万",
      "单笔超100元提至10亿"
    ],
    "description": "**conatus-free 自研模型面向认证用户每日赠送 1 亿 Tokens 免费推理额度（活动期至 2026-12-31，用完即停不扣费）**。邀请好友注册双方各返 **300 万 Tokens**；**单笔充值超过 ¥100 可提升至每日 10 亿 Tokens**。",
    "tips": "qiniu/conatus-free 仅消耗活动额度，每日用尽自动熔断停止，无意外扣费风险；高并发额度需满足单笔充值门槛，活动结束时间以官方活动页为准。",
    "inviteUrl": "https://s.qiniu.com/INbIn2",
    "officialUrl": "https://www.qiniu.com",
    "hasInvite": true,
    "endsAt": "2026-12-31",
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://www.qiniu.com/ai/free-models/conatus-2026"
  },
  {
    "id": "qoder_cn",
    "retired": false,
    "retiredActivityCount": 2,
    "retiredDeal": {"label":"模型限时免费","detail":"Qoduck 每日限免已下线；HungerG 于 2026-11-23 24:00 至 2026-11-30 24:00（北京时间）限时免费，结束后按届时公示系数计费。每日 100 Credits 自 2026-11-19 10:00 起仅付费订阅/会员卡/试用期用户可领。"},
    "name": "Qoder CN (国内版)",
    "sortNames": [
      "QODER CN",
      "QODER GUONEIBAN"
    ],
    "provider": "qoder-cn",
    "category": [
      "featured",
      "client",
      "daily_claim"
    ],
    "offers": [
      {
        "offerId": "qoder-cn-new-gift",
        "providerId": "qoder_cn",
        "title": "新户礼品卡（10 元天猫卡 + 18 元咖啡卡）",
        "titleEn": "New-user gift cards (¥10 Tmall + ¥18 coffee)",
        "kind": "new_user",
        "claimCycle": "once",
        "eligibility": "new_user",
        "amount": 28,
        "unit": "CNY",
        "estimateYuan": 28,
        "startsAt": "2026-11-20T12:00:00+08:00",
        "endsAt": "2026-12-21T23:59:59+08:00",
        "status": "active",
        "sourceUrl": "https://qoder.cn/activities",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "qoder-cn-daily-credits",
        "providerId": "qoder_cn",
        "title": "每日 100 Credits（仅付费订阅/会员卡/试用期）",
        "titleEn": "100 daily Credits (paid, membership, or trial only)",
        "kind": "paid_promotion",
        "claimCycle": "daily",
        "eligibility": "paid_or_trial",
        "amount": 100,
        "unit": "Credits",
        "estimateYuan": null,
        "startsAt": "2026-11-19T10:00:00+08:00",
        "status": "active",
        "sourceUrl": "https://docs.qoder.cn/events/hungerg-free",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "qoder-cn-hungerg",
        "providerId": "qoder_cn",
        "title": "HungerG 限时免费模型",
        "titleEn": "HungerG limited free model",
        "kind": "trial",
        "claimCycle": "once",
        "eligibility": "none",
        "estimateYuan": null,
        "startsAt": "2026-11-23T00:00:00+08:00",
        "endsAt": "2026-11-30T23:59:59+08:00",
        "status": "ended",
        "sourceUrl": "https://docs.qoder.cn/events/hungerg-free",
        "verifiedAt": "2026-12-05"
      }
    ],
    "badge": "⚠️ HungerG 限免至 11-30 24:00 · 每日100 Credits仅付费档 · 新户28元礼品卡",
    "badgeType": "success",
    "tags": [
      "阿里通义系",
      "国内免翻",
      "每日主动领取",
      "CLI 可查额度",
      "新户礼品卡活动"
    ],
    "description": "阿里通义系的 Qoder 国内版（官网 qoder.cn）。**2026-11-19 10:00 起官方调整每日领取资格：每日 10:00 之后主动领取 100 通用 Credits（自到账起 30 天有效）不再对体验版（免费）用户开放，仅专业版/高级版/旗舰版个人订阅、会员卡与试用期用户可领**（官方活动页变更记录，2026-11-21 核对）；已领 Credits 30 天内照常可用。新人下载登录送 **300 Credits + 两周 Pro 试用**（高级模型要在 14 天 Pro 试用期内用）；**HungerG 匿名模型于 2026-11-23 24:00 至 2026-11-30 24:00（北京时间）面向新老个人用户限时免费，调用不消耗 Credits，免费账号、会员卡用户及 0 余额账号均可参与**（2026-11-30 官方活动页核对）；仅 Qoder CN 与 Qoder CN IDE 支持，JetBrains 插件、CLI、Wake、Cloud Agents、移动端与网页端暂不支持；活动结束后按届时公示系数计费，不能把临时限免当常态。此前 Qoduck 每日限免已结束，高峰时段仍可能排队。**邀请活动 2026-11-11 已恢复**（端内活动页核实，三重好礼）：好友注册并下载 Qoder 后 7 天内完成一次对话或任务你得 **50 Credits**；好友注册后 7 天内累计 3 天完成对话或任务你得 **100 Credits**；好友注册后 30 天内完成首次订阅你得 **1,000 Credits**（好友另得 500）。**新户限时礼品卡活动（2026-11-24 官网活动页核实，活动期 2026-11-20 12:00 ~ 2026-12-21 23:59）**：活动期内**首次注册 Qoder CN 的个人版新用户**，在桌面端完成功能体验任务并达到活跃天数要求后，可领 **10 元天猫超市卡**与 **18 元咖啡免单卡**；两项互不冲突、分别达标可**叠加领取**，每项每人限领 1 张。领取路径：桌面端左侧导航「设置 → 权益中心」；**礼品卡每日限量、当日名额发完即止**，当日未领到的用户次日 10:00（北京时间）起资格保留可再领；兑换截止 2026-12-25 23:59，咖啡卡须兑换当日 23:59 前使用，天猫卡有效期至 2030-05。",
    "tips": "⚠️ HungerG 限免至 2026-11-30 24:00（北京时间），结束后恢复按系数计费；每日 100 Credits 自 2026-11-19 10:00 起仅付费订阅/会员卡/试用期用户可领（官方活动页变更记录），免费档停发；生成排队严重、可用性差，仅作防衰减备份。国内网络直连低延迟，官方 CLI 与 TokenTracker 的 Qoder CN 卡片都能读到实时额度，无需手动填 token；错过 10:00 时段不补发，赠额自到账起 30 天有效；邀请奖励在活动页「邀请好友接着赚」进度查看。速度与排队：2026-11-12 站主实测**速度特别慢、最近用的人多、高峰时段经常排队**，赶时间的任务建议错峰或搭配其他路由。新户礼品卡活动：桌面端「设置 → 权益中心」领取，每日限量、当日发完次日 10:00 资格保留；咖啡卡须兑换当日 23:59 前用掉，天猫卡有效期至 2030-05。",
    "officialUrl": "https://qoder.cn",
    "inviteUrl": "https://qoder.cn/activities?referral_code=HdkSxlgqvcG8KQzL1ZE8FqPbMxMkbqU5",
    "inviteCode": "HdkSxlgqvcG8KQzL1ZE8FqPbMxMkbqU5",
    "hasInvite": true,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://docs.qoder.cn/events/hungerg-free"
  },
  {
    "id": "qoder",
    "retired": true,
    "retiredActivityCount": 2,
    "retiredDeal": {"label":"模型限时免费","detail":"Qoduck 每日限免已下线；HungerG 于 2026-11-23 24:00 至 2026-11-30 24:00（新加坡时间 UTC+8）限时免费，结束后按届时公示系数计费。每日领 100 Credits 自 2026-11-19 10:00 起仅 Pro 试用或个人付费订阅用户可领。"},
    "name": "Qoder (国际版)",
    "sortNames": [
      "QODER GUOJIBAN",
      "QODER INTERNATIONAL"
    ],
    "provider": "qoder",
    "category": [
      "featured",
      "client",
      "daily_claim"
    ],
    "offers": [
      {
        "offerId": "qoder-intl-daily-credits",
        "providerId": "qoder",
        "title": "每日 100 Credits（仅 Pro 试用/付费订阅）",
        "titleEn": "100 daily Credits (Pro trial or paid subscription only)",
        "kind": "paid_promotion",
        "claimCycle": "daily",
        "eligibility": "paid_or_trial",
        "amount": 100,
        "unit": "Credits",
        "estimateYuan": null,
        "startsAt": "2026-11-19T10:00:00+08:00",
        "status": "active",
        "sourceUrl": "https://docs.qoder.com/events/hungerg-free",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "qoder-intl-hungerg",
        "providerId": "qoder",
        "title": "HungerG 限时免费模型",
        "titleEn": "HungerG limited free model",
        "kind": "trial",
        "claimCycle": "once",
        "eligibility": "none",
        "estimateYuan": null,
        "startsAt": "2026-11-23T00:00:00+08:00",
        "endsAt": "2026-11-30T23:59:59+08:00",
        "status": "ended",
        "sourceUrl": "https://docs.qoder.com/events/hungerg-free",
        "verifiedAt": "2026-12-05"
      }
    ],
    "badge": "⚠️ HungerG 限免至 11-30 24:00 · 每日 100 Credits 仅付费/试用期",
    "badgeType": "success",
    "tags": [
      "AI编程",
      "每日主动领取",
      "30天有效",
      "多模型支持"
    ],
    "description": "面向专业开发者的全流程 AI 编程工具。**2026-11-19 10:00 起（新加坡时区 UTC+8）官方调整每日领取资格：每日 10:00 之后需在客户端 Usage 面板主动领取 100 Credits（30 天有效）仅限 Pro 试用或个人付费订阅（Lite/Pro/Pro+/Ultra）用户，免费用户不再开放，团队与企业订阅亦不适用**（官方活动页变更记录，2026-11-21 核对）；已领 Credits 30 天内照常可用。新用户注册另赠初始额度；邀请好友注册并在 7 天内完成任务，你得 **50 Credits**。**HungerG 匿名模型于 2026-11-23 24:00 至 2026-11-30 24:00（新加坡时间 UTC+8）面向新老个人用户限时免费，调用不消耗 Credits，免费账号及 0 余额账号均可参与**（2026-11-30 官方活动页核对）；仅 Qoder 与 Qoder IDE 支持，JetBrains 插件、CLI、Wake、Cloud Agents、移动端与网页版暂不支持；活动结束后按届时公示系数计费，不能把临时限免当常态。此前 Qoduck 每日限免已结束，高峰时段仍可能排队。",
    "tips": "⚠️ HungerG 限免至 2026-11-30 24:00（UTC+8），结束后恢复按系数计费；每日 100 Credits 自 2026-11-19 10:00 起仅 Pro 试用/个人付费订阅（Lite/Pro/Pro+/Ultra）可领，免费档停发（官方活动页变更记录）；生成排队严重、可用性差，仅作防衰减备份。错过当日 10:00 时段不补发，也不累积；额度构成与消耗明细可在客户端用量页与 TokenTracker 的 Qoder 卡片对照查看。速度与排队：2026-11-12 站主实测**速度特别慢、最近用的人多、高峰时段经常排队**，赶时间的任务建议错峰或搭配其他路由。",
    "inviteUrl": "https://qoder.com/activities?referral_code=gviloqaY80z3XxsS6W78IIy3uMK3qRlc",
    "officialUrl": "https://qoder.com",
    "inviteCode": "gviloqaY80z3XxsS6W78IIy3uMK3qRlc",
    "hasInvite": true,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://docs.qoder.com/events/hungerg-free"
  },
  {
    "id": "raccoon",
    "name": "商汤小浣熊 (Raccoon)",
    "sortNames": [
      "SHANGTANG XIAOHUANXIONG",
      "RACCOON"
    ],
    "provider": "raccoon",
    "category": [
      "featured",
      "client",
      "daily_claim"
    ],
    "badge": "新号任务最高 12,000 积分 + 邀请返积分",
    "badgeType": "blue",
    "tags": [
      "商汤科技",
      "代码小浣熊",
      "办公小浣熊",
      "每日300积分",
      "邀请福利",
      "SenseNova 6.8 Flash限免"
    ],
    "description": "商汤科技旗下全能 AI 助手家族（代码小浣熊 + 办公小浣熊），官网已迁至 xiaohuanxiong.com（旧域名 raccoon.sensetime.com 已解析失败，新站以访问为准）。**新号任务最高 12,000 积分**（2026-11-19 官网与端内任务页实测）：受邀专属注册即领新人福利；每邀请 1 位好友注册可得 1,500 积分，好友完成后续任务可额外获得 1,500 积分（限 20 人）；受邀新人完成全部指定任务最高可得 12,000 积分。免费版每日赠 300 积分：端内积分明细原文为「**每日积分每天 00:00 发放，默认当日 24:00 清零，当天登录后有效期延长至 7 天**」，网页/桌面/手机端共用同一账户（官网定价页另写「每日 0 点重置 · 不累计 · 仅限标准模型」，与端内「登录后延至 7 天」口径不同，以端内为准）。免费档没有签到任务（端内「赚取积分」页只有新人任务与邀请）——注意「500 积分/日」是个人升级版额度（¥29.9/月，含 500 积分/日 + 10,000 积分/月，双 11 期间 11.11 元起），不是免费档签到；个人升级版正价 **¥39.9/月**（¥29.9 为活动价、双 11 最低 11.11 元，站主 2026-11-13 核对）；企业版 1,000/日/人 + 30,000/月。**SenseNova 6.8 Flash 限时免费至 2026-12-01 23:59（北京时间）**（2026-11-30 AIHOT 快照核对，官方发布页佐证）；限免结束后以端内计费为准。积分到账与到期以端内「积分明细」页为准（2026-11-19 站主实测核对）。",
    "tips": "新用户通过专属链接注册即领新人积分；12,000 任务上限需分别装桌面端与手机端并完成指定任务；邀请好友每位最高可返 3,000 积分（注册 1,500 + 后续任务 1,500，限额 20 人）；免费版每日 300 积分自动到账，别把个人升级版的 500/日 当免费档。",
    "officialUrl": "https://www.xiaohuanxiong.com",
    "inviteUrl": "https://xiaohuanxiong.com/events/refer?code=7d1eee64f46242e0a15bde4f28d4f128&utm_source=friend_invitation_action",
    "inviteCode": "7d1eee64f46242e0a15bde4f28d4f128",
    "hasInvite": true,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://sensetime.com/cn/news/sensenova-6-8-flash-release-20261103-1421"
  },
  {
    "id": "sensenova",
    "name": "商汤日日新 (SenseNova)",
    "sortNames": [
      "SHANGTANG RIRIXIN",
      "SENSENOVA"
    ],
    "provider": "sensenova",
    "category": [
      "permanent_free"
    ],
    "badge": "双池各 12 万/5h + 120 万/周",
    "badgeType": "purple",
    "tags": [
      "大厂开放",
      "双池滚动",
      "12万积分/5h",
      "新用户需邀请码",
      "OpenAI兼容"
    ],
    "description": "**双泡池滚动赠送：通用积分池与 Flash-Lite 专属池各自每 5 小时滚动赠送 120,000 积分**（每周可领 120 万通用 + 120 万专属积分），兼容 OpenAI 规范。2026-11-04 起平台暂停公开注册、转入邀请码注册阶段（新用户可在注册页申请通道提交审核），已注册老用户的登录、接口调用与滚动赠送权益不受影响。",
    "tips": "额度按滑动窗口每 5 小时自动逐步恢复，统一 Base URL 为 https://token.sensenova.cn/v1。新用户需凭邀请码注册（可于注册页申请）；平台 2026-11-04 上线 GLM 5.3，旧版 glm-5.2 将于 2026-11-18 正式下线，需及时切换配置。",
    "officialUrl": "https://platform.sensenova.cn",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://www.sensenova.cn/token-plan"
  },
  {
    "id": "teleagent",
    "name": "中国电信 TeleAgent (星辰智能体)",
    "sortNames": [
      "ZHONGGUO DIANXIN",
      "TELEAGENT"
    ],
    "provider": "teleagent",
    "category": [
      "featured",
      "client",
      "daily_claim",
      "monthly_claim"
    ],
    "offers": [
      {
        "offerId": "teleagent-daily",
        "providerId": "teleagent",
        "title": "每日登录 100 积分",
        "titleEn": "100 points on daily login",
        "kind": "free",
        "claimCycle": "daily",
        "eligibility": "none",
        "amount": 100,
        "unit": "积分",
        "estimateYuan": 1.15,
        "status": "active",
        "sourceUrl": "https://www.teleai.com.cn/product/teleagent",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "teleagent-monthly",
        "providerId": "teleagent",
        "title": "每月登录赠礼 3,000 积分",
        "titleEn": "3,000 points on monthly login",
        "kind": "free",
        "claimCycle": "monthly",
        "eligibility": "none",
        "amount": 3000,
        "unit": "积分",
        "estimateYuan": 34.5,
        "status": "active",
        "sourceUrl": "https://www.teleai.com.cn/product/teleagent",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "teleagent-first-login",
        "providerId": "teleagent",
        "title": "首次登录赠礼 3,000 积分",
        "titleEn": "3,000 first-login points",
        "kind": "new_user",
        "claimCycle": "once",
        "eligibility": "new_user",
        "amount": 3000,
        "unit": "积分",
        "estimateYuan": 34.5,
        "validForDays": 90,
        "status": "active",
        "sourceUrl": "https://www.teleai.com.cn/product/teleagent",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "teleagent-invite",
        "providerId": "teleagent",
        "title": "邀请好友（邀请人 500 / 被邀请人 3,000）",
        "titleEn": "Invite rewards (500 inviter / 3,000 invitee)",
        "kind": "invite",
        "claimCycle": "none",
        "eligibility": "invite",
        "amount": 500,
        "unit": "积分",
        "estimateYuan": null,
        "status": "active",
        "sourceUrl": "https://www.teleai.com.cn/product/teleagent",
        "verifiedAt": "2026-12-05"
      }
    ],
    "badge": "四重福利，月最多赠 39,000 积分 + 邀请返积分",
    "badgeType": "rose",
    "tags": [
      "中国电信",
      "天翼AI",
      "执行式Agent",
      "邀请返积分"
    ],
    "description": "中国电信天翼 AI 打造的星辰超级智能体，基于星辰基础大模型，支持智能问答与跨软件自主执行任务。端内实测构成（2026-11-02 积分福利社）：每日登录积分 100（每日单独发放、各约一个月内有效）、月度积分赠礼 3,000（活动期内每月登录再送、当月有效）、首登即赠积分礼 3,000（活动期内首次登录，仅此一项 3 个月内有效）；另有工作日夜间（22:00～次日 8:00）积分消耗 5 折与积分福利社活动（当前含双 11 福利狂欢季 2026-11-01～11-30）。官方宣传「月最多 39,000 积分」与实测构成吻合（日签约 3,000/月 + 月度 3,000 + 首登 3,000 + 邀请上限 30,000，首登仅首月计入）。邀请有礼：好友注册并 7 日内首次登录，邀请人得 500 积分（1 年内有效），被邀请人得 3,000 积分（1 个月内有效），双方积分即时到账；每个账号仅可绑定一位邀请人且绑定后不可更改，当月邀请获得积分累计上限 30,000。",
    "tips": "已深度集成天翼云电脑等生态；积分在「我的权益 → 我的积分」查看明细与有效期（按扣减顺序排列、优先消耗较早到期的积分），邀请进度在端内邀请页跟踪。",
    "inviteUrl": "https://agent.teleai.com.cn/s/GBWCHZRGYA",
    "officialUrl": "https://www.teleai.com.cn",
    "inviteCode": "VLPEAF",
    "hasInvite": true,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://www.teleai.com.cn/product/teleagent"
  },
  {
    "id": "teleai_open",
    "name": "天翼 AI 开放平台 (TeleAI)",
    "sortNames": [
      "TIANYI AI",
      "TELEAI"
    ],
    "provider": "teleai",
    "category": [
      "big_quota"
    ],
    "badge": "限时 10 亿 Tokens 资源包券（至 12-15，需 10 天内核销）",
    "badgeType": "amber",
    "tags": [
      "10亿Tokens",
      "限时领券",
      "需实名",
      "10天内核销",
      "每账号限一次"
    ],
    "description": "中国电信天翼 AI 开放平台限时发放 **Xing4.1-Preview 10 亿 Tokens 资源包券**（官方标价 ¥999，活动期 2026-11-27 00:00 至 2026-12-15 23:59，2026-12-01 官方活动页核对）。**每个账号仅可领取一次，重复领取不再发放；领到的是券不是额度，需在领取后 10 天内完成核销，逾期失效**。核销方式：PC 端登录天翼 AI 开放平台 → 星辰 MaaS 模型服务平台 → 开通管理 → 购买价值 ¥999 的 10 亿 Tokens 资源包，用券核销后 0 元购买；额度专用于 Xing4.1-Preview。Xing4.1-Preview 为星辰大模型新一代语义基座（2026-11-23 以 Apache 2.0 开源），兼容 OpenAI Chat Completions，Base URL `https://api-maas.teleai.com.cn/v1`，模型 ID `Xing4.1-Preview`。",
    "tips": "领取入口：https://console.teleai.com.cn/model-service-web/coupon（手机号登录，PC 端实名）；**券不是额度**，核销后还要在控制台创建 API Key 才算真正到账；购买资源包时**不要勾选后付费**，避免额度用完后自动扣费；10 天内未核销即失效，且每账号仅一次。客服热线 400-8825-332（8:30–17:30）。",
    "officialUrl": "https://console.teleai.com.cn/model-service-web/coupon",
    "hasInvite": false,
    "endsAt": "2026-12-15",
    "checkedAt": "2026-12-01",
    "sourceUrl": "https://console.teleai.com.cn/model-service-web/coupon"
  },
  {
    "id": "trae_cn",
    "name": "TRAE CN",
    "sortNames": [
      "TRAE CN"
    ],
    "provider": "trae",
    "category": [
      "featured",
      "client",
      "daily_claim",
      "monthly_claim"
    ],
    "badge": "新户 1500 · 受邀合计 2500 · 每月登录 500",
    "badgeType": "rose",
    "tags": [
      "字节出品",
      "整合升级",
      "受邀合计2500",
      "每月登录送500"
    ],
    "description": "字节跳动旗下 AI 编程平台，已整合 Trae Work CN 与 Trae Solo CN。**2026-11-30 官方计费页与邀请活动页核对**：新用户注册一次性赠 **1,500 积分**（31 个自然日有效）；经邀请链接注册并登录桌面端，新人合计 **2,500 积分**（邀请奖励 500 + 新人福利 2,000），邀请人每成功邀请 1 人得 500 积分；每月登录赠送 500 积分（当月有效，免费与会员档均有）；每日签到免费档 100、会员档 200。邀请活动期间累计成功邀请 2 人、4 人还可各领 1 张肯德基汉堡券（领取后 60 天有效）。大学生实名认证再送 2,000 一项本轮无官方页佐证，待端内确认。采用动态积分计费，可调多款主流模型。",
    "tips": "客户端左下角头像或任务中心每日签到领分；积分自发放起 31 天内有效。受邀新人合计 2,500 的构成为 500 邀请积分 + 2,000 新人福利，不再使用旧的「受邀 3,000」口径；学生认证赠额以端内实测为准。",
    "inviteUrl": "https://www.trae.cn/events/code-fission/4D3RZS33QK4N?utm_source=copy_link&utm_medium=code_fission",
    "officialUrl": "https://www.trae.cn",
    "hasInvite": true,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://docs.trae.cn/ide_plans-and-billing"
  },
  {
    "id": "trae",
    "name": "TRAE (国际版)",
    "sortNames": [
      "TRAE GUOJIBAN",
      "TRAE INTERNATIONAL"
    ],
    "provider": "trae",
    "category": [
      "client",
      "monthly_claim"
    ],
    "badge": "免费档每月 $1 额度 + 5,000 次自动补全",
    "badgeType": "success",
    "tags": [
      "字节出品",
      "国际版",
      "每月免费额度",
      "自动补全"
    ],
    "description": "字节跳动 AI 编程平台 TRAE 的国际版（trae.ai），与国内版 TRAE CN 账号体系相互独立。免费档每月 $1 模型调用额度与 5,000 次自动补全（2026-12-01 端内 Usage 页复核：Free plan $1.00/月，当前余额 $0.00，重置时间 2027-01-01 08:00，确认按月重置；官方 FAQ 的一次性说法与实机不一致，以端内为准）；免费账号的模型选择仅开放 Auto Mode 与 Seed-2.1-Turbo，GPT-6.x 等付费模型锁定；无邀请活动。",
    "tips": "不充值只能使用内置 Auto Mode / Seed-2.1-Turbo；用量与重置时间在站内「Usage」页查看；国内版（trae.cn）的新人积分与签到福利另见其卡片，两版账号互不互通。",
    "officialUrl": "https://www.trae.ai",
    "hasInvite": false,
    "checkedAt": "2026-12-01",
    "sourceUrl": "https://www.trae.ai/pricing"
  },
  {
    "id": "unisound_maas",
    "name": "云知声 MaaS (Unisound)",
    "sortNames": [
      "YUNZHISHENG",
      "UNISOUND"
    ],
    "provider": "unisound",
    "category": [
      "permanent_free"
    ],
    "badge": "实名领一个月会员 + Free 档每周 2500 积分",
    "badgeType": "success",
    "tags": [
      "云知声官方",
      "注册+实名一次性会员",
      "语音/OCR/医疗",
      "Agent 工具兼容"
    ],
    "description": "云知声 Token Hub（MaaS 平台）：注册并完成实名认证可免费领取一个月会员（一次性，站主 2026-11-03 端内实测）；Free 档 ¥0/月、每周 2,500 积分（每周刷新），套餐内含 U2-Flash（编程/办公）、U2-Med（专业医疗）及 OCR、语音识别/合成等权益额度——实测 Free 档账号权益参考：u2-ocr 737.5 万 tokens、u2-ocr-med 737.5 万 tokens、u2-radimed 47.5 万 tokens、u2-asr 8 小时、u2-tts 4 万字（均属套餐内权益，非额外赠送）。平台兼容 OpenCode、TRAE、WorkBuddy、Claude 等主流 Agent 工具接入。",
    "tips": "一个月会员为一次性领取，活动口径以站内为准；各模型额度随套餐档位不同，以控制台显示为准。",
    "officialUrl": "https://maas.unisound.com",
    "hasInvite": false,
    "checkedAt": "2026-11-12",
    "sourceUrl": "https://maas.unisound.com/token-plan"
  },
  {
    "id": "vyceai",
    "retired": true,
    "retiredActivityCount": 1,
    "retiredDeal": {"label":"无免费模型 · 已绝版","detail":"2026-11-30 站主端内复核：Vyce AI 已无免费模型可用，每日签到仍发放积分，但当前没有可免费消耗的模型，签到积分已失去实际用途。此前已因多次网关/模型不可用下架，现按主福利失效直接绝版；仅保留玻璃柜存档与历史领取记录，不再作为可用福利推荐。"},
    "name": "Vyce AI",
    "sortNames": [
      "VYCE AI"
    ],
    "provider": "vyceai",
    "category": [
      "featured",
      "big_quota",
      "daily_claim",
      "gateway"
    ],
    "badge": "⚠️ 已绝版 · 当前无免费模型 · 签到积分暂无可消耗场景",
    "badgeType": "neutral",
    "tags": [
      "海外平台",
      "双协议兼容",
      "OpenCode接入",
      "邀请返利"
    ],
    "description": "海外聚合网关（注册有一定网络门槛），OpenAI 与 Anthropic 双协议兼容，任意客户端/IDE 把 base URL 指向 https://vyceai.com/v1 即用，内置 OpenCode/光标/Cline 一键接入教程。**2026-11-30 站主端内复核：当前已无免费模型可用**；每日签到仍发放积分，但已没有可免费消耗的模型，签到积分暂时失去实际用途。历史福利为注册送 $50 体验金、每日签到 $10、邀请双方各 $10，免费档曾有 Claude Sonnet 4.6、DeepSeek V4.1 Flash、Agnes 3.0 Flash、GPT 6 Luna 等模型，现仅作历史记录。**本卡已绝版**：此前已因多次网关/模型不可用下架（2026-11-13 服务器故障、2026-11-24 仍报错，官方状态接口 /api/status 已 404），现在主福利也因无免费模型而失效；仅保留玻璃柜存档与历史领取记录，如恢复可用可再议复架。",
    "tips": "当前无免费模型，签到积分暂无可消耗场景，不建议为领取积分而注册或继续投入时间。历史付费档与模型名单仅作存档；如服务恢复，先确认免费模型、积分有效期与实时价格再评估。⚠️ 第三方中转聚合网关：请求经其服务器转发，勿发送密钥/隐私/敏感代码，Key 使用独立账号并随时可吊销。",
    "inviteUrl": "https://vyceai.com/signup?ref=VYCE_868RV5",
    "officialUrl": "https://vyceai.com",
    "inviteCode": "VYCE_868RV5",
    "hasInvite": true,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://vyceai.com"
  },
  {
    "id": "workbuddy_intl",
    "retired": true,
    "retiredActivityCount": 2,
    "retiredDeal": {"label":"模型限时免费","detail":"DeepSeek-V4.1-Flash 免费调用 2026-10-31 截止、2026-11-02 站主实测下线；HY3 已公告端内下线（2026-11-16）；2026-12-01 至 2026-12-14 DeepSeek-V4.1-Flash 再次限免（站主 2026-12-01 通知，结束后恢复计费）；Hy4 flash 限免延长至 2026-12-31 23:59；每月积分福利不受影响。"},
    "name": "WorkBuddy AI (国际版)",
    "sortNames": [
      "WORKBUDDY AI GUOJIBAN",
      "WORKBUDDY AI INTERNATIONAL"
    ],
    "provider": "workbuddy-ai",
    "category": [
      "client",
      "daily_claim",
      "monthly_claim"
    ],
    "badge": "每月 1 日 100 分 + 每日 30 分 · DeepSeek V4.1 Flash 12/1-12/14 限免",
    "badgeType": "blue",
    "tags": [
      "AI客户端",
      "国际版",
      "独立账号体系",
      "DeepSeek V4.1 Flash 12/1-12/14 限免",
      "Hy4 限免至 12/31"
    ],
    "description": "WorkBuddy 国际版（workbuddy.ai），与国内版（workbuddy.cn）账号体系相互独立。现行福利：每月 1 日发放 100 积分，当日完成对话次日 30 积分自动到账（2026-11-01 端内实测，以端内为准；国内版已改为每日签到 100，两版规则不同，勿混用）；**DeepSeek-V4.1-Flash 于 2026-12-01 至 2026-12-14 限时免费提供**（站主 2026-12-01 通知，具体结束时刻以端内为准，结束后恢复计费）；**Hy4 flash 限免延长至 2026-12-31 23:59**；HY3 模型已公告端内下线（2026-11-16 官方公告）。邀请活动（2026-11-11 端内邀请弹窗核对）：好友经你的邀请链接注册并完成首次提问后，**你得 100 积分、好友得 350 积分（100 邀请积分 + 250 新人积分）**；邀请记录在端内「邀请记录」页查看。",
    "tips": "与国内版（workbuddy.cn）互不共享账号与积分；限免窗口结束后恢复计费；TokenTracker 对免费/限免模型仍按 DeepSeek 公开牌价折算算力价值（免费≠0成本）；积分有效期以端内为准，用量与发放记录在站内「余额及用量」页查看。",
    "officialUrl": "https://www.workbuddy.ai",
    "hasInvite": true,
    "inviteUrl": "https://workbuddy.ai/invite?code=A7CYB69E",
    "inviteCode": "A7CYB69E",
    "checkedAt": "2026-12-01",
    "sourceUrl": "https://www.workbuddy.ai"
  },
  {
    "id": "workbuddy",
    "retired": true,
    "retiredActivityCount": 2,
    "retiredDeal": {"label":"模型限时免费","detail":"DeepSeek-V4.1-Flash 免费调用已停止（2026-10-31 截止）；HY3 模型已公告端内下线（2026-11-16 官方公告）；Hy4 flash 限免延长至 2026-12-31 23:59（原 11-30 结束）；每月积分福利不受影响。"},
    "name": "WorkBuddy 国内版",
    "sortNames": [
      "WORKBUDDY GUONEIBAN",
      "WORKBUDDY CN"
    ],
    "provider": "workbuddy",
    "category": [
      "featured",
      "client",
      "daily_claim",
      "monthly_claim"
    ],
        "badge": "注册送 250 Credits + 月 500 分 + 日签 100 · Hy4 限免至 12/31",
    "badgeType": "rose",
    "tags": [
      "AI客户端",
      "每日签到积分",
      "每月基础积分",
      "邀请返利",
      "成长计划积分 7天有效",
      "Hy4 限免至 12/31"
    ],
    "description": "全能 AI 工作台国内版：**新用户注册送 250 积分**，**每月发放 500 基础积分**，**每日签到 100 积分**（2026-11-11 端内实测，以端内为准；旧口径「完成对话次日送 30」已废）；**猫猫旅行每日 6–7 积分、月内全勤再领 200 积分**（2026-11-13 站主核对）；新人任务另有大量一次性积分，在端内「任务中心」完成即可领取。**成长计划积分有效期调整（2026-12-01 起）**：成长计划内的任务激励、抽奖、连登、猫猫旅行等奖励积分有效期由 30 天缩短为 **7 个自然日**，请及时使用避免过期；月初 500 基础积分与每日签到 100 积分不在此次调整范围，仍按原有效期执行（2026-12-01 端内公告）。积分直接在客户端内抵扣模型消耗。模型侧：**Hy4 flash 已首发接入，限时免费延长至 2026-12-31 23:59**（原 2026-11-16 至 11-30 窗口延长）；**HY3 模型已公告端内下线**（2026-11-16 官方公告；此前 2026-11-02 站主实测仍免费）；**DeepSeek-V4.1-Flash 免费调用已停止（2026-10-31 截止，已入绝版档案）**。其他模型与 TokenHub API 按各自规则计费。官方现行活动为「双十一限时 · 双倍 Credits」：活动期新购/续费/扩容按账号数与时长赠送等量积分（2026-11-11 官方产品页核对）。",
    "tips": "客户端/工作台形态，适合日常桌面交互；加入 Buddy One 关联产品可把积分共享到腾讯文档、ima、腾讯网盘 AI 功能（限时再送 100 积分，暂不支持解绑）；**成长计划积分自 2026-12-01 起仅 7 个自然日有效**（任务激励/抽奖/连登/猫猫旅行等奖励；月初 500 与每日签到 100 不在此次调整范围，仍按原有效期），领到尽快用；各类积分按到期先后优先消耗（以端内显示为准）。国际版 WorkBuddy AI（workbuddy.ai）与本版账号体系相互独立，另见其卡片。",
    "inviteUrl": "https://www.workbuddy.cn/events/invite?inviteCode=hppwvxg4sgqw",
    "officialUrl": "https://www.workbuddy.cn",
    "inviteCode": "hppwvxg4sgqw",
    "hasInvite": true,
    "checkedAt": "2026-12-02",
    "sourceUrl": "https://www.workbuddy.cn"
  },
  {
    "id": "zcode",
    "name": "ZCode (Z.AI 编程智能体)",
    "sortNames": [
      "ZCODE",
      "Z AI"
    ],
    "provider": "zcode",
    "claimCycles": ["daily"],
    "category": [
      "client",
      "featured"
    ],
    "badge": "周一至四每晚 3 亿 · 周五至日 5 亿（当期活动）",
    "badgeType": "amber",
    "tags": [
      "智谱出品",
      "编程智能体",
      "晚间限时福利",
      "限时3亿额度",
      "邀请有礼"
    ],
    "description": "Z.ai 官方编程智能体客户端，GLM 系列模型直连、登录即用。**2026-11-12 站主实测当期档期：周一至周四每晚 3 亿 + 周五至周日 5 亿（3 亿×4 + 5 亿×3 = 27 亿/周；旧文案误写 17 亿），国内版与国际版客户端都有**——当期活动、不是长期固定福利；每日加码起始日约在 10 月底/11 月初（站主确认；公开渠道查无确切公告，11-11 观测已在放），此前的档期为零星放送与每周五晚大额（5 亿级）。常驻新用户体验套餐：**登录后领取 5 天 Start Plan，每天 GLM-5.4 300 万 + GLM-5.3-Flash 500 万 Token（两模型独立分额、每日刷新，2026-11-30 官方文档核对）**。活动时段与额度一律以端内公告为准（官方文档不收录该类活动）。邀请活动进行中：邀请新用户及每周邀请满 2 位、10 位均有登录卡类梯度奖励（卡型与到账以端内奖励中心为准）。",
    "tips": "限时额度类活动不定期出现，近期每晚都有，建议每天晚间登录客户端查看；配合 TokenTracker Plus 的 ZCode 用量卡片可实时核对到账额度与生成速率。邀请奖励在端内「奖励中心」查看进度。",
    "officialUrl": "https://z.ai",
    "inviteUrl": "https://zcode.z.ai/invite/DU7JA29Y",
    "inviteCode": "DU7JA29Y",
    "hasInvite": true,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://zcode.z.ai/cn/docs/configuration"
  },
  {
    "id": "zcode_intl",
    "name": "ZCode 国际版 (Z.AI)",
    "sortNames": [
      "ZCODE GUOJIBAN",
      "ZCODE INTERNATIONAL"
    ],
    "provider": "zcode",
    "claimCycles": ["daily"],
    "category": [
      "client",
      "featured"
    ],
    "badge": "周一至四每晚 3 亿 · 周五至日 5 亿（国际版当期活动）",
    "badgeType": "amber",
    "tags": [
      "国际版",
      "智谱出品",
      "编程智能体",
      "晚间限时福利",
      "限时3亿额度"
    ],
    "description": "Z.ai 国际版编程智能体客户端（z.ai 国际站账号体系），GLM 系列模型直连、登录即用。**2026-11-12 站主实测：国际版端内同档期 = 周一至周四每晚 3 亿 + 周五至周日 5 亿（3 亿×4 + 5 亿×3 = 27 亿/周）**——当期活动、不是长期固定福利；档期与额度以国际版端内公告为准。常驻新用户体验套餐：**登录后领取 5 天 Start Plan，每天 GLM-5.4 300 万 + GLM-5.3-Flash 500 万 Token（两模型独立分额、每日刷新，2026-11-30 官方文档核对）**。",
    "tips": "国际版与本地下载的国内版是两套账号体系，邀请与奖励不互通；晚间活动建议两端各登录看一下。",
    "officialUrl": "https://zcode.z.ai",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://zcode.z.ai/en/docs/configuration"
  },
  {
    "id": "officeace",
    "name": "华为果办 OfficeAce",
    "sortNames": ["HUAWEI OFFICEACE"],
    "provider": "officeace",
    "category": ["client","daily_claim"],
    "badge": "果办免费版每日登录送 100 积分（GLM-5.2 等预置模型）",
    "badgeType": "blue",
    "tags": ["限时活动","客户端或小程序"],
    "description": "华为果办平台免费版：预置模型如 GLM-5.2 等，**每日登录送 100 积分**（2026-11-13 AIHOT 核实）。仅限果办产品内使用（客户端或微信小程序），属限时活动；积分价值与到期规则以端内为准。",
    "tips": "积分限产品内消耗；活动档期以端内公告为准，官网/产品页待补。",
    "officialUrl": "https://activity.huaweicloud.com/officeace.html",
    "hasInvite": false,
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "meoo",
    "name": "秒悟 Meoo",
    "sortNames": ["MEOO"],
    "provider": "meoo",
    "category": ["client","daily_claim"],
    "badge": "每天登录领 2000 积分 · 新户首月 5000",
    "badgeType": "blue",
    "tags": ["限产品内使用","语言与图像模型"],
    "description": "秒悟（Meoo）提供语言、图像等模型：**每天登录领 2000 积分**，**新用户首月另送 5000 积分**（2026-11-30 AIHOT 快照核对）。积分仅限产品内使用。",
    "tips": "积分单价未公开，折算按保守下限估算；官网待补。",
    "officialUrl": "https://docs.meoo.com/pricing",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "tencent_ima",
    "name": "腾讯 ima",
    "sortNames": ["TENCENT IMA"],
    "provider": "tencent_ima",
    "category": ["client","daily_claim"],
    "badge": "每日登录领 50 算力（7 天内有效）",
    "badgeType": "success",
    "tags": ["限产品内使用","登录即发"],
    "description": "腾讯 ima Copilot 内置模型（如 DeepSeek 系列，具体可选项以客户端为准），算力仅限 ima 产品内消耗：**每日登录领 50 算力，单次 7 天内有效**（2026-11-14 端内实测：登录自动发放，无需手动签到）。新人一次性福利与邀请活动见「腾讯 ima（新人福利）」卡。每日 50 算力由 AIHOT 于 2026-11-13 先行核实。",
    "tips": "算力明细在客户端「用量统计」页可查（赠送算力明细列每日登录福利的发放日与有效期）。官网 https://ima.qq.com。",
    "officialUrl": "https://ima.qq.com",
    "hasInvite": false,
    "checkedAt": "2026-11-14",
    "sourceUrl": "https://ima.qq.com"
  },
  {
    "id": "tencent_ima_once",
    "name": "腾讯 ima（新人福利）",
    "sortNames": ["TENCENT IMA NEWBIE"],
    "provider": "tencent_ima",
    "category": ["big_quota","client"],
    "badge": "新人领 500 算力（3 个月有效）",
    "badgeType": "success",
    "tags": ["限产品内使用","新人福利","邀请返利"],
    "description": "**新人注册即领 500 算力，3 个月有效**（2026-11-14 端内实测单次有效期 2026-11-14 至 2027-02-12）。邀请活动：邀 1 位新用户得 100 算力（31 天有效），被邀请人同样领新人福利。算力仅限 ima 产品内消耗；每日登录的 50 算力见「腾讯 ima」卡。",
    "tips": "邀请链接在 App 内「邀请好友」页生成。官网 https://ima.qq.com。",
    "officialUrl": "https://ima.qq.com",
    "inviteUrl": "https://ima.qq.com/copilot-invite-reward-token/assist/V_5sR6OCkur6Wxsf9PCbnw",
    "hasInvite": true,
    "checkedAt": "2026-11-14",
    "sourceUrl": "https://ima.qq.com"
  },
  {
    "id": "muse_ai",
    "name": "Muse",
    "sortNames": ["MUSE"],
    "provider": "muse_ai",
    "category": ["big_quota","client","personal"],
    "badge": "邀请双方各得 10 亿 token（注册 48 小时内填码）",
    "badgeType": "amber",
    "tags": ["个人 AI 助理","限产品内使用","邀请返利"],
    "description": "Meta 的个人 AI 智能体（muse.ai，App 与网页端）：**新账号注册后 48 小时内在设置里填邀请码，填码双方各得 10 亿 token**（2026-11-14 站主端内核实；兑换入口：App 设置 → Redeem token，网页版 muse.ai → 设置 → 用量 → 兑换邀请码）。**每个邀请码最多可被使用 30 次**——自己注册得 10 亿 + 邀请码满填 30 × 10 亿 = 300 亿，一个账号最多可得 **310 亿永久 token**；另有每周重置的免费额度（数额以站内为准）。token 仅限 muse 产品内消耗，消耗速率与等效价值无公开口径，以站内为准。",
    "tips": "站主邀请码 14TGK4（2026-11-14 时剩余 27 次），48 小时窗口过期后无法补填。官网 https://muse.ai。",
    "officialUrl": "https://muse.ai/",
    "hasInvite": true,
    "inviteUrl": "https://muse.ai/",
    "inviteCode": "14TGK4",
    "checkedAt": "2026-11-14",
    "sourceUrl": "https://muse.ai/"
  },
  {
    "id": "today_cn",
    "name": "Today (中国版)",
    "sortNames": ["TODAY CN"],
    "provider": "today_cn",
    "category": ["big_quota","client","personal"],
    "badge": "新用户领 3 亿 Tokens + 3 个月 Pro（基础版永久免费）",
    "badgeType": "purple",
    "tags": ["个人 AI 助理","限产品内使用","新人福利","邀请返利"],
    "description": "个人 AI 助理，桌面/移动端全平台覆盖（另有国际版 today.ai，其新人福利未见公开口径，以站内为准）。**中国版新用户注册即领 3 亿 Tokens，畅享 3 个月 Pro 权益，基础版永久免费使用**（2026-11-14 官网 banner 核对）。Tokens 与 Pro 权益仅限 Today 产品内消耗，模型清单与 Pro 权益内容以站内为准。",
    "tips": "邀请活动：受邀使用「即有机会获得重叠额度」（机会制、非固定奖励）；邀请者阶梯 1/3/7/13/19 位 → 1/2/3/4/5 次重叠额度。官网 https://todayai.cn。",
    "officialUrl": "https://todayai.cn/",
    "inviteUrl": "https://todayai.cn/login?utm_source=invitation&utm_id=LocXmHMV1hIy",
    "inviteCode": "LocXmHMV1hIy",
    "hasInvite": true,
    "checkedAt": "2026-11-14",
    "sourceUrl": "https://todayai.cn/"
  },
  {
    "id": "hark",
    "name": "Hark",
    "sortNames": ["HARK"],
    "provider": "hark",
    "category": ["permanent_free","personal","client"],
    "badge": "Free to use · 无广告（免费档 AI 额度口径未公开）",
    "badgeType": "neutral",
    "tags": ["个人 AI 助理","免费使用","无广告","macOS 客户端"],
    "description": "个人 AI 助理（hark.com，桌面 App 与网页端）：管理订单、邮件、定时任务等生活事务。官方定价口径 **Free to use. Never see ads.**——免费使用、无广告（2026-11-14 官网 pricing 页核对）；免费档的具体模型额度 / credits 配额未见公开数字口径，以站内为准。本软件的限额卡读取 hark.com 账单摘要接口（需登录态 Cookie，macOS 桌面会话可自动发现）。",
    "tips": "限额卡接入见限额页 Hark 卡（保存会话 Cookie 或粘贴会话 token）。官网 https://hark.com。",
    "officialUrl": "https://hark.com/",
    "hasInvite": false,
    "checkedAt": "2026-11-14",
    "sourceUrl": "https://hark.com/pricing"
  },
  {
    "id": "ace_music",
    "name": "ACE Music",
    "sortNames": ["ACE MUSIC"],
    "provider": "ace_music",
    "category": ["client","daily_claim"],
    "badge": "每天 10 积分 · 2 积分/次 · 每次出 2 版",
    "badgeType": "success",
    "tags": ["限产品内使用","文生音乐","每日10积分"],
    "description": "ACE Music：**官方定价页（2026-11-30 核对）免费档每天 10 积分，每次生成消耗 2 积分并请求 2 个歌曲版本**，按官方规则理论上最多 5 次生成 / 10 个版本；免费档使用共享生成队列，不可下载、无商用授权。AIHOT 2026-11-28 快照写「每天可生成 4 首歌」，与官方积分规则推算不一致，实际生成次数以端内为准。",
    "tips": "仅限产品内使用；免费档每天积分重置、不累积，下载与商用授权需付费套餐。",
    "officialUrl": "https://acemusic.ai/zh/pricing/",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://acemusic.ai/zh/pricing/"
  },
  {
    "id": "astudio",
    "name": "讯飞 AStudio",
    "sortNames": ["IFLYTEK ASTUDIO"],
    "provider": "astudio",
    "category": ["client","daily_claim"],
    "badge": "体验版每日登录 100 积分 · 新户 1000",
    "badgeType": "blue",
    "tags": ["限产品内使用","仅电脑端"],
    "description": "讯飞 AStudio 体验版：**每天登录领 100 积分**，**新用户下载登录另领 1000 积分**（2026-11-13 AIHOT 核实）。内置模型官方列有 Spark、DeepSeek、GLM、Kimi、MiniMax 等系列；不含第三方独立服务。",
    "tips": "仅电脑端（Mac 需苹果芯片）；官网待补。",
    "officialUrl": "https://www.xfyun.cn",
    "hasInvite": false,
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "wps_lingxi",
    "name": "WPS 灵犀",
    "sortNames": ["WPS LINGXI"],
    "provider": "wps_lingxi",
    "category": ["client","daily_claim"],
    "badge": "签到领 100 智点，第 7 天起每天 200 · 邀请新用户最高领 1 万",
    "badgeType": "success",
    "tags": ["限产品内使用","专家 Pro/Max 模式","域名已迁移"],
    "description": "WPS 灵犀签到：**每天 100 智点，第 7 天起每天 200 智点**（2026-11-13 AIHOT 核实）。用于灵犀专业版体验版的专家 Pro、Max 模式，模型由灵犀按任务选择。**2026-11-24 官页核实**：①域名迁移——**lingxi.wps.cn 现已 302 跳转到 lingxi.kdocs.cn**（官网旧址仍可用但会跳转）；②官页新增**邀请新用户下载灵犀电脑版、最高领 10,000 智点**活动入口；③每日签到智点的现行规则需登录后端内核实（AIHOT 同日已将灵犀移出清单，未标注原因），以端内为准。",
    "tips": "部分模型可用；官网 https://lingxi.kdocs.cn（原 lingxi.wps.cn 自动跳转）；邀请活动入口在官页「邀请新用户」卡片。",
    "officialUrl": "https://lingxi.kdocs.cn",
    "hasInvite": false,
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://lingxi.kdocs.cn"
  },
  {
    "id": "wenxin",
    "name": "百度文心 (ERNIE)",
    "sortNames": ["BAIDU ERNIE"],
    "provider": "wenxin",
    "category": ["daily_claim"],
    "badge": "ERNIE 5.5 Flash Preview 限免 · 共享每日 50 次",
    "badgeType": "success",
    "tags": ["限免预览","每分钟 20 次"],
    "description": "百度文心 **ERNIE 5.5 Flash Preview 限免调用**（模型 ID：baidu/ernie-5.5-flash-preview:free）：**共享每日 50 次、每分钟 20 次**（2026-11-30 AIHOT 快照核对）。",
    "tips": "预览期模型，正式收费政策以百度千帆公告为准。",
    "officialUrl": "https://qianfan.cloud.baidu.com",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "qianfan",
    "name": "百度千帆",
    "retired": true,
    "retiredActivityCount": 1,
    "retiredDeal": {"label":"新户 20 元代金券","detail":"活动已于 2026-11-30 结束；结束后不再按长期免费福利分类，也不进入今日可领取估值。平台其他免费模型额度未取得官方当前口径，待核实。"},
    "sortNames": ["BAIDU QIANFAN"],
    "provider": "qianfan",
    "category": ["big_quota"],
    "badge": "新户 20 元代金券已于 2026-11-30 结束（归档）",
    "badgeType": "neutral",
    "tags": ["要实名","活动已结束"],
    "description": "百度千帆智能云：**新用户 20 元代金券（全平台无门槛）活动已于 2026-11-30 结束**（2026-12-05 复核）。**该券不再列为当前可领福利**，也不进入「今日可领取」估值；平台其他免费模型额度未取得官方当前口径，标为待核实，不以旧文案冒充现行福利。",
    "tips": "券面 20 元是历史一次性福利；后续是否续期以千帆控制台「代金券」页为准。官网 https://qianfan.cloud.baidu.com。",
    "officialUrl": "https://ernie.baidu.com",
    "hasInvite": false,
    "endsAt": "2026-11-30T23:59:59+08:00",
    "checkedAt": "2026-12-05",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "rime",
    "name": "Rime",
    "sortNames": ["RIME"],
    "provider": "rime",
    "category": ["monthly_claim","permanent_free"],
    "badge": "每月 50 美元语音模型额度",
    "badgeType": "rose",
    "tags": ["无需绑卡","限商业用途","语音"],
    "description": "Rime 语音模型：**每月赠送 50 美元模型额度**（2026-11-30 AIHOT 快照核对）。无需绑卡，限商业用途、限评估和开发，需年满 18 岁。按券面 $50 × 官方汇率折算 ≈¥333/月。",
    "tips": "官网待补；额度为美元计价、按官方汇率折算。",
    "officialUrl": "https://rime.ai",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "drex",
    "verification": "pending",
    "name": "Drex",
    "sortNames": ["DREX"],
    "provider": "drex",
    "category": ["monthly_claim","permanent_free"],
    "badge": "每月 5 美元模型调用额度 · 新人再送 5 美元",
    "badgeType": "blue",
    "tags": ["真人认证","可免绑卡"],
    "description": "Drex 决策系列（含 Max v1.1、Max Finance、2.0）、文档理解与 Drex Search。**第三方快照（AIHOT）记录每月 5 美元调用额度 + 新用户一次性 5 美元，但官方不同页面同时出现 $5 与 $25 两种口径，适用产品、资格与是否按月刷新尚未核实**。当前按保守的 $5/月展示并标注待核实，不把 $25 当成已确认福利。需真人账号认证、注册满一个月，可免绑卡，免费发放有限额。",
    "tips": "待核实项：先以 console.nace.ai 账单/额度页为准；按保守 $5 × 官方汇率折算 ≈¥33/月，$25 口径未计入。",
    "officialUrl": "https://console.nace.ai",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "livekit",
    "name": "LiveKit",
    "sortNames": ["LIVEKIT"],
    "provider": "livekit",
    "category": ["monthly_claim","permanent_free"],
    "badge": "每月 2.5 美元推理额度（语音/多模型）",
    "badgeType": "blue",
    "tags": ["无需绑卡","需开发接入"],
    "description": "LiveKit Inference：**每月赠送 2.50 美元模型推理额度**（2026-11-13 AIHOT 核实），支持 Gemma 4 31B、DeepSeek V4.1 Flash、GPT-6.1 Sol、Deepgram Flux、Cartesia Sonic 3.6 等；自带厂商 API Key 的插件费用不抵扣。",
    "tips": "官网 https://livekit.io；按券面 $2.5 × 官方汇率折算 ≈¥17/月。",
    "officialUrl": "https://livekit.io",
    "hasInvite": false,
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "edgeone",
    "name": "腾讯 EdgeOne Makers",
    "sortNames": ["TENCENT EDGEONE"],
    "provider": "edgeone",
    "category": ["monthly_claim","permanent_free"],
    "badge": "每月 50 万 Token（技术验证用）",
    "badgeType": "success",
    "tags": ["仅技术验证","账号共享额度"],
    "description": "腾讯 EdgeOne Makers：**每月 50 万 Token**（2026-11-13 AIHOT 核实），内置 DeepSeek V4 Pro／V4 Flash／V4.1 Flash、Kimi K2.6、MiniMax M3／M2.7、混元 Hy3／Hy3 Preview、朱雀。仅限技术验证、账号共享额度；自带厂商密钥的模型不使用此额度、另收费。",
    "tips": "官网 https://cloud.tencent.com/product/edgeone；≈¥0.3/月，按保守下限计。",
    "officialUrl": "https://pages.edgeone.ai/zh/document/limits-and-quotas",
    "hasInvite": false,
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "tencent_adp",
    "name": "腾讯云 ADP",
    "sortNames": ["TENCENT ADP"],
    "provider": "tencent_adp",
    "category": ["monthly_claim","permanent_free"],
    "badge": "体验版每月 15,000 PU",
    "badgeType": "success",
    "tags": ["要实名","腾讯云主账号"],
    "description": "腾讯云 ADP 智能体开发平台体验版：**每月赠送 15,000 PU**（2026-11-13 AIHOT 核实），适用于 ADP 体验版的 Auto 模型，不含自定义模型与专属算力；需实名、限腾讯云主账号。",
    "tips": "官网 https://cloud.tencent.com/product/adp；PU 价值未公开，按保守下限计。",
    "officialUrl": "https://cloud.tencent.com/product/adp",
    "hasInvite": false,
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "elevenlabs",
    "name": "ElevenLabs",
    "sortNames": ["ELEVENLABS"],
    "provider": "elevenlabs",
    "category": ["monthly_claim","permanent_free"],
    "badge": "免费档每月 1 万积分（语音/转写/音效）",
    "badgeType": "success",
    "tags": ["不可商用","公开发布须署名"],
    "description": "ElevenLabs 免费档：**每月 1 万积分**（2026-11-30 AIHOT 快照核对），覆盖 Eleven v4、v4 Turbo、v3 等语音模型及转写、音效、音乐功能；不含视频生成、付费档专属声音克隆与商业授权。不可商用、公开发布须署名。",
    "tips": "官网 https://elevenlabs.io；积分价值按保守下限计。",
    "officialUrl": "https://elevenlabs.io",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "zed",
    "name": "Zed",
    "sortNames": ["ZED"],
    "provider": "zed",
    "category": ["monthly_claim","permanent_free"],
    "badge": "在读学生每月 10 美元 AI 额度（持续一年）· 14 天试用 $5",
    "badgeType": "purple",
    "tags": ["仅在读学生","学校邮箱验证","仅电脑端"],
    "description": "Zed 编辑器：**在读大学生每月 10 美元 AI 额度、持续一年**（2026-11-13 AIHOT 核实），可用于托管模型中学生档部分（如 Claude Sonnet 5.5、GPT-6.1 Sol；不含 Claude Fable/Opus、GPT-6 Astra、GPT-5.5 pro、GPT-5.4 pro）；另 **14 天试用领 5 美元**（仅 GPT-6 Luna）。需学校邮箱验证、GitHub 账号 30 天以上，限产品内使用、不是通用 API 余额。",
    "tips": "官网 https://zed.dev；学生档 $10×汇率 ≈¥67/月，试用 $5≈¥33 一次性。",
    "officialUrl": "https://zed.dev",
    "hasInvite": false,
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "tokenhub",
    "name": "腾讯云 TokenHub",
    "sortNames": ["TENCENT TOKENHUB"],
    "provider": "tokenhub",
    "category": ["permanent_free"],
    "badge": "新户各模型送 100 万 Token（7 款文本+2 款多模态）",
    "badgeType": "success",
    "tags": ["要实名","到 2026-12-31"],
    "description": "腾讯云 TokenHub：**新用户零门槛领取免费 tokens——文本模型 7 款（Hy4 flash、Hy4、Kimi K3.1 Pro、MiniMax-M3.1-Flash、MiMo-V2.6-Pro、DeepSeek-V4.1-Flash-1017、GLM-5.3-Flash）与多模态理解 2 款（YT-VITA、HY-Vision-2.0-Instruct）各享 100 万 Tokens，3D 类 HY-3D-3.1 为 100 积分**（2026-11-24 官方产品页一手核实，活动至 2026-12-31）。需实名。",
    "tips": "官网 https://cloud.tencent.com/product/tokenhub；审计价按保守下限（单模型 100 万口径）≈¥2.4 计。2026-11-24 AIHOT 清单未再列，但官方产品页一手核实活动仍在（以官页为准）。",
    "officialUrl": "https://www.tencent.com/zh-cn/tencent-launches-hy4-joining-the-ranks-of-the-worlds-leading-open-source-ai-models/",
    "officialUrlLabel": "产品页直达",
    "officialUrlAlt": "https://cloud.tencent.com/product/tokenhub",
    "officialUrlAltLabel": "TokenHub 产品页",
    "hasInvite": false,
    "endsAt": "2026-12-31",
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://cloud.tencent.com/product/tokenhub"
  },
  {
    "id": "wechat_miniprogram",
    "name": "微信小程序云开发",
    "sortNames": ["WECHAT MINI PROGRAM"],
    "provider": "wechat_miniprogram",
    "category": ["permanent_free"],
    "badge": "送 10 亿 Token 与 10 万张生图（云开发内使用）",
    "badgeType": "amber",
    "tags": ["要实名","需微信小程序账号","仅限云开发内使用"],
    "description": "微信小程序云开发 AI：**送 10 亿 Token 与 10 万张生图**（2026-11-30 AIHOT 快照核对，活动至 2026-12-31）。生文模型 hn4、hn4-preview（12-07 下线）、hy3、DeepSeek V4.1 Flash／1017；生图 hy-image-v3.5-preview 及旧 HY-Image-3.0（12-01 下线）。部分模型、要实名、仅限云开发内使用，Token 用完扣套餐。",
    "tips": "官网 https://developers.weixin.qq.com；10 亿 Token 量级按 amber 档，实际可消耗受云开发场景限制，价值待端内实测后复核。",
    "officialUrl": "https://developers.weixin.qq.com",
    "hasInvite": false,
    "endsAt": "2026-12-31",
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "devin",
    "name": "Devin Desktop",
    "sortNames": ["DEVIN"],
    "provider": "devin",
    "category": ["permanent_free"],
    "badge": "免费用 SWE-2 Flash Medium（至 12-05）",
    "badgeType": "success",
    "tags": ["限时免费","仅电脑端"],
    "description": "Devin Desktop：**免费使用 SWE-2 Flash Medium**（2026-11-30 AIHOT 快照核对，至 2026-12-05 02:00 北京时间）。High 与 Max 需付费套餐；不含 Devin 云端会话及其他模型；用量以账户为准，免费期后收费。",
    "tips": "官网 https://devin.ai；免费模型限桌面端。",
    "officialUrl": "https://devin.ai",
    "hasInvite": false,
    "endsAt": "2026-12-05T02:00:00+08:00",
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "minicpm_ocr",
    "name": "面壁 MiniCPM-OCR",
    "sortNames": ["MINICPM OCR"],
    "provider": "minicpm_ocr",
    "category": ["permanent_free"],
    "badge": "MiniCPM-OCR 免费 API",
    "badgeType": "success",
    "tags": ["手机号验证","OCR"],
    "description": "面壁智能 **MiniCPM-OCR 免费 API**（MiniCPM-OCR 1.0、MiniCPM-OCR Jev，2026-11-30 AIHOT 快照核对）。部分模型、需手机号验证。",
    "tips": "官网待补。",
    "officialUrl": "https://platform.modelbest.cn",
    "hasInvite": false,
    "checkedAt": "2026-11-30",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "stepaudio",
    "retired": true,
    "retiredActivityCount": 1,
    "retiredDeal": {"label":"限时免费已结束","detail":"阶跃星辰官文一手确认（2026-11-24，模型文档原文「限时免费已结束」）：StepAudio 3 Realtime/Chat 两款预览模型的限时免费已结束，模型未下架、转收费模式（价格见官方 API 定价页），另两款（gen/music）随批次一并结束。限免福利主体死亡，整卡下架进玻璃柜存档；如官方再出限免活动可议复架。"},
    "name": "阶跃 StepAudio 3",
    "sortNames": ["STEPAUDIO"],
    "provider": "stepaudio",
    "category": ["permanent_free"],
    "badge": "⚠️ 已下架存档 · 四款预览模型限时免费调用（已结束）",
    "badgeType": "success",
    "tags": ["要实名","语音预览","限时免费已结束"],
    "description": "阶跃星辰 **StepAudio 3 四款预览模型限时免费调用**：stepaudio-3-realtime-preview、stepaudio-3-chat-preview、stepaudio-3-gen-preview、stepaudio-3-music-preview（2026-11-13 AIHOT 核实）。不含 TTS、独立 ASR、音色复刻与音色设计（TTS/ASR 收费、音色服务另收费）。需实名。**本卡已下架**：2026-11-24 官方模型文档一手确认限免已结束（原文「限时免费已结束」），模型未下架、转收费模式；按「卡主体福利死亡即绝版」口径下架存档，如官方再出限免活动可议复架。",
    "tips": "官网 https://platform.stepfun.com；限时活动，档期以官方为准。**2026-11-24 官方模型文档核实：限免已结束**（AIHOT 同日清单亦未再列）。",
    "officialUrl": "https://platform.stepfun.com",
    "hasInvite": false,
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://platform.stepfun.com/docs/zh/guides/models/stepaudio-3-realtime"
  },
  {
    "id": "somark",
    "name": "SoMark OXR",
    "sortNames": ["SOMARK"],
    "provider": "somark",
    "category": ["permanent_free"],
    "badge": "免费解析文档 API（仅 OXR-1.0）",
    "badgeType": "success",
    "tags": ["无需注册","请求排队"],
    "description": "SoMark **OXR 免费解析文档 API**（仅 OXR-1.0 文档解析模型，不含 SoMark 其他服务，2026-11-13 AIHOT 核实）。无需注册、请求排队、不建议生产使用。",
    "tips": "官网待补；免费档有限流，勿用于生产。",
    "officialUrl": "https://somark.cn/oxr",
    "hasInvite": false,
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://aihot.news/free-tokens"
  },
  {
    "id": "deepgram",
    "name": "Deepgram",
    "sortNames": ["DEEPGRAM"],
    "provider": "deepgram",
    "category": ["big_quota"],
    "badge": "注册送 $200 永久额度（官方明示不过期 · 无需信用卡）",
    "badgeType": "purple",
    "tags": ["美元赠额","语音 API","注册礼","不过期"],
    "description": "Deepgram 语音 AI 平台（语音转文字 STT / 文字转语音 TTS）：**注册 Console 即送 $200 按量额度**（2026-11-23 官网 pricing 页核实）。官方明示 **无最低消费、不过期、无需信用卡**（原文 \"No minimums, no expiration, and no credit card required\"），约合 Nova-3 转录 43,000 分钟（700+ 小时）。额度覆盖 STT/TTS 全模型按量计费，用完才需转 Pay as you go 付费（不绑卡不会产生扣费）。注意区分 Growth 年度计划（需预付 $4,000+/年且必须绑卡），与本赠额无关。",
    "tips": "领用=注册 Console（console.deepgram.com）自动到账，无需兑换码；API Key 在 Console → API Keys 创建，余额见 Billing & Usage。官网 https://deepgram.com。",
    "officialUrl": "https://deepgram.com",
    "hasInvite": false,
    "checkedAt": "2026-11-23",
    "sourceUrl": "https://deepgram.com/pricing"
  },
  {
    "id": "reducto",
    "name": "Reducto",
    "sortNames": ["REDUCTO"],
    "provider": "reducto",
    "category": ["big_quota"],
    "badge": "新户送 $150 文档解析额度（一次性 · API 可用）",
    "badgeType": "purple",
    "tags": ["美元赠额", "文档解析", "仅新用户", "邮箱域名限领"],
    "description": "Reducto 文档解析 API：**新用户注册即送 $150 免费额度**（2026-11-23 官网 pricing 页核实，原文 \"Standard $150 in free usage\"）。**一次性**领取、仅新用户、API 可用；AIHOT 口径：适用模型为文档解析 r-1、r-1 mini（**所有模型均可用**），**每个邮箱域名限领一次、文档可用于训练**；官网未写过期条款。",
    "tips": "官网 https://reducto.ai（注意 reducto.com 是停放域名，别点错）；新户额度在控制台注册后自动到账，API Key 在控制台内创建。",
    "officialUrl": "https://reducto.ai",
    "hasInvite": false,
    "checkedAt": "2026-11-23",
    "sourceUrl": "https://reducto.ai/pricing"
  },
  {
    "id": "telnyx",
    "name": "Telnyx",
    "sortNames": ["TELNYX"],
    "provider": "telnyx",
    "category": ["big_quota"],
    "badge": "预试用送 $25 AI 额度（无需绑卡 · 升级后变 $5）",
    "badgeType": "purple",
    "tags": ["美元赠额", "AI 推理平台", "无需绑卡", "一次性"],
    "description": "Telnyx AI 推理平台：**新用户注册预试用账户自动到账 $25 AI 额度，无需绑卡、用完即停**（2026-11-23 官方支持页核实，原文 \"Sign up, get $25 in AI credits\"）。额度覆盖 Telnyx AI 产品全部模型（含自营 Inference 的 DeepSeek V4.1 Flash、GLM-5.3、GLM-5.3 Flash、Kimi K3 等，约合 DeepSeek V4.1 Flash 2.7 亿 Token）。⚠️ **升级为完整账户后，$25 会被替换为 $5 通用额度**；有效期以账户内显示的剩余天数为准，官页未写统一过期条款。",
    "tips": "邮箱注册预试用账户自动到账；升级前先用掉 $25 额度；官网 https://telnyx.com。",
    "officialUrl": "https://telnyx.com",
    "hasInvite": false,
    "checkedAt": "2026-11-23",
    "sourceUrl": "https://support.telnyx.com/en/articles/14327893-telnyx-pretrial-accounts"
  },
  {
    "id": "mobileclaw",
    "name": "移动云 MobileClaw",
    "sortNames": ["YIDONGYUN MOBILECLAW", "MOBILECLAW"],
    "provider": "mobileclaw",
    "category": ["big_quota", "daily_claim", "monthly_claim"],
    "offers": [
      {
        "offerId": "mobileclaw-daily",
        "providerId": "mobileclaw",
        "title": "每日登录领 100 万 Token",
        "titleEn": "100万 tokens on daily login",
        "kind": "free",
        "claimCycle": "daily",
        "eligibility": "real_name",
        "amount": 1000000,
        "unit": "Token",
        "estimateYuan": 1.5,
        "startsAt": "2026-11-19T00:00:00+08:00",
        "endsAt": "2026-12-31T23:59:59+08:00",
        "validForDays": 30,
        "status": "active",
        "sourceUrl": "https://ecloud.10086.cn/mobilecloud/act/2026-double11",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "mobileclaw-monthly",
        "providerId": "mobileclaw",
        "title": "每月登录领 1,000 万 Token",
        "titleEn": "10M tokens on monthly login",
        "kind": "free",
        "claimCycle": "monthly",
        "eligibility": "real_name",
        "amount": 10000000,
        "unit": "Token",
        "estimateYuan": 15,
        "startsAt": "2026-11-01T00:00:00+08:00",
        "endsAt": "2026-12-31T23:59:59+08:00",
        "validForDays": 30,
        "status": "active",
        "sourceUrl": "https://ecloud.10086.cn/mobilecloud/act/2026-double11",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "mobileclaw-new-user",
        "providerId": "mobileclaw",
        "title": "新人实名领 2,500 万 Token",
        "titleEn": "25M new-user tokens after real-name verification",
        "kind": "new_user",
        "claimCycle": "once",
        "eligibility": "new_user",
        "amount": 25000000,
        "unit": "Token",
        "estimateYuan": 37.5,
        "startsAt": "2026-11-19T00:00:00+08:00",
        "endsAt": "2026-12-31T23:59:59+08:00",
        "validForDays": 30,
        "status": "active",
        "sourceUrl": "https://ecloud.10086.cn/mobilecloud/act/2026-double11",
        "verifiedAt": "2026-12-05"
      }
    ],
    "badge": "双11活动：每日领100万Token·月领1000万·新人2500万",
    "badgeType": "purple",
    "tags": ["移动云", "每日领Token", "实名认证", "仅电脑端", "活动至12-31"],
    "description": "中国移动云（ecloud.10086.cn）MobileClaw 双 11 活动（至 2026-12-31，11-19/16 AIHOT 核实）：**每日登录领 100 万 Token（活动期内最多领 55 天）+ 每月登录领 1000 万 Token（11、12 月共两次）+ 新人实名领 2500 万 Token**。免费体验模型为 DeepSeek V4.1 Flash、GLM-5.3-Flash（按输入牌价保守折算，见审计表）。**需实名认证、仅电脑客户端、呼和浩特资源池**；每次领取后 30 天有效、过期清零；限产品内使用。",
    "tips": "活动页 https://ecloud.10086.cn/mobilecloud/act/2026-double11；领取路径=实名后电脑客户端登录；活动结束即无。",
    "officialUrl": "https://ecloud.10086.cn/mobilecloud/act/2026-double11",
    "hasInvite": false,
    "checkedAt": "2026-11-23",
    "sourceUrl": "https://ecloud.10086.cn/mobilecloud/act/2026-double11"
  },
  {
    "id": "assemblyai",
    "name": "AssemblyAI",
    "sortNames": ["ASSEMBLYAI"],
    "provider": "assemblyai",
    "category": ["big_quota"],
    "badge": "新户送 $50 语音 API 额度（无需信用卡）",
    "badgeType": "purple",
    "tags": ["美元赠额", "语音转文字", "无需信用卡", "一次性"],
    "description": "AssemblyAI 语音转文字（ASR）/语音理解 API：**新用户注册即送 $50 免费额度，无需信用卡**（2026-11-23 官网 pricing 页核实，原文 \"$50 in free credits, no credit card required\"）。免费档流式并发限 5 新流/分钟，升级后 100/分钟；额度用完后转按量付费。官页**未写过期条款**，以官方 Terms 为准。",
    "tips": "官网 https://www.assemblyai.com；注册 dashboard 即得额度，无需兑换码；API Key 在 dashboard 内创建。",
    "officialUrl": "https://www.assemblyai.com",
    "hasInvite": false,
    "checkedAt": "2026-11-23",
    "sourceUrl": "https://www.assemblyai.com/pricing"
  },
  {
    "id": "monkeycode",
    "name": "MonkeyCode 智能开发平台",
    "sortNames": ["MONKEYCODE"],
    "provider": "monkeycode",
    "category": ["client", "daily_claim"],
    "offers": [
      {
        "offerId": "monkeycode-new-user",
        "providerId": "monkeycode",
        "title": "新用户 5,000 积分",
        "titleEn": "5,000 new-user points",
        "kind": "new_user",
        "claimCycle": "once",
        "eligibility": "new_user",
        "amount": 5000,
        "unit": "积分",
        "estimateYuan": 20,
        "status": "active",
        "sourceUrl": "https://monkeycode.docs.baizhi.cloud/node/019d963c-425a-7c49-8126-d5308fd61cdc",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "monkeycode-daily",
        "providerId": "monkeycode",
        "title": "每日签到 100 积分",
        "titleEn": "100 points on daily check-in",
        "kind": "free",
        "claimCycle": "daily",
        "eligibility": "none",
        "amount": 100,
        "unit": "积分",
        "estimateYuan": 0.4,
        "status": "active",
        "sourceUrl": "https://monkeycode.docs.baizhi.cloud/node/019d963c-425a-7c49-8126-d5308fd61cdc",
        "verifiedAt": "2026-12-05"
      },
      {
        "offerId": "monkeycode-invite",
        "providerId": "monkeycode",
        "title": "邀请 5,000 点/人（上限 10 人）",
        "titleEn": "5,000 points per invited user (max 10)",
        "kind": "invite",
        "claimCycle": "none",
        "eligibility": "invite",
        "amount": 5000,
        "unit": "积分",
        "estimateYuan": null,
        "status": "active",
        "sourceUrl": "https://monkeycode.docs.baizhi.cloud/node/019d963c-425a-7c49-8126-d5308fd61cdc",
        "verifiedAt": "2026-12-05"
      }
    ],
    "badge": "新户送5000积分 + 每日签到100点 + 邀请5000点/人×最多10人",
    "badgeType": "blue",
    "tags": ["长亭科技", "AI办公开发平台", "每日签到", "邀请上限5万分"],
    "description": "长亭科技（Chaitin）打造的一站式 AI 办公开发平台（在线网页 + 桌面/移动客户端，AGPL 开源版可私有化）。**福利（2026-11-24 官方积分说明文档核实）**：**新用户注册赠送 5,000 初始积分**（2026-11-11 起官方新政）；**每日签到 100 点**（积分长期有效）；**邀请好友注册并激活，5,000 点/人、至多邀请 10 人，奖励上限 5 万积分**，实时到账。积分用于**产品内**兑换顶级模型 API（GLM-5.1、DeepSeek-v4-pro 等）。⚠️ **2026-11-11 起基础用户不再享有每日赠送额度**（专业版/旗舰版不受影响）；基础云服务器与 AI 模型本身永久免费，积分不是必需，仅兑换额外非免费资源。其他途径：问题反馈 2,000–3,000 点、社区活动与作品发布最高 10 万点（见官方文档）。**无开放 API 通路，积分不能反代给第三方客户端。**",
    "tips": "官网 https://monkeycode-ai.com；签到入口：客户端「今日额度 → 获得积分」；邀请链接已挂本卡（每邀请 1 人双方各得 5,000 积分，单账号上限 10 人）；积分长期有效、不过期；新户 5,000 分为 11-11 起新政，此前注册的老户不受影响。",
    "officialUrl": "https://monkeycode-ai.com",
    "inviteUrl": "https://monkeycode-ai.com/?ic=01a20976-1b87-78ac-b8f7-9114b8cbdf62",
    "inviteCode": "01a20976-1b87-78ac-b8f7-9114b8cbdf62",
    "hasInvite": true,
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://monkeycode.docs.baizhi.cloud/node/019d963c-425a-7c49-8126-d5308fd61cdc"
  },
  {
    "id": "ekhos",
    "name": "EKHOS AI",
    "sortNames": ["EKHOS AI"],
    "provider": "ekhos",
    "category": ["permanent_free"],
    "badge": "每日 1 次本地转写（最长 30 分钟）· 数据不出机",
    "badgeType": "blue",
    "tags": ["本地转写","语音识别","98+语言","Windows"],
    "description": "EKHOS AI 本地语音转写桌面软件：**免费档每天 1 次转写、每次最长 30 分钟**（2026-11-24 官网定价页核实，原文 \"Free 1 transcription for 30 minutes daily\"）。**本地运行、数据不出机**（官方强调 operates locally），支持 98+ 语言与常见音视频格式（MP3/MP4/WAV/MKV/AVI 等）、麦克风/扬声器录音转写、内置文本编辑与导出；每台电脑限一位用户，可选 NVIDIA GPU（RTX）加速。AIHOT 口径限 Windows 10+（官页未明确列出操作系统，以下载页为准）。免费档「Try Now」入口跳会员结账页，是否需绑卡官页未写明、以实际注册流程为准。",
    "tips": "官网 https://ekhos.ai；定价页 https://ekhos.ai/membership-account/pricing/；转写在本地完成、无云端 API 消耗；每天 1 次用完即止，次日再领。",
    "officialUrl": "https://ekhos.ai",
    "hasInvite": false,
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://ekhos.ai/membership-account/pricing/"
  },
  {
    "id": "dots",
    "name": "小红书 Dots（dots3-note Preview）",
    "sortNames": ["XIAOHONGSHU DOTS", "DOTS"],
    "provider": "dots",
    "category": ["permanent_free"],
    "badge": "dots3-note Preview 免费调用（恢复收费前提前告知）",
    "badgeType": "blue",
    "tags": ["小红书","免费体验","双协议兼容","512K上下文"],
    "description": "小红书 Dots 开放平台：**dots3-note-prev 模型当前免费调用**（2026-11-24 官方文档一手核实，原文「当前免费体验，暂不收费。恢复收费前将通过官网及 API 页面提前告知」）。**OpenAI Chat Completions 与 Anthropic Messages 双协议兼容**，Base URL https://note3-prev-api.askdiandian.com；单 key 限流 RPM 60 次/分钟、TPM 150 万 Token/分钟；上下文窗口 **512K Token**，支持文本/图片/视频/音频输入与工具调用、深度思考、流式响应。手机号登录后在 API Keys 页创建 Key（api-key 请求头认证）。模型牌价 $0.14 输入 / $0.28 输出每百万 Token（免费期暂不计费）。⚠️ 免费体验随时可能恢复收费（官方承诺提前告知），以官网与 API 页为准。",
    "tips": "文档 https://dots.ai/platform/docs；手机号注册 → API Keys 页建 Key；牌价与限流见文档「模型定价」段；主体为小红书（用户协议挂 agree.xiaohongshu.com）。",
    "officialUrl": "https://dots.ai",
    "hasInvite": false,
    "checkedAt": "2026-11-24",
    "sourceUrl": "https://dots.ai/platform/docs"
  }
];

PERK_PROVIDERS.sort(comparePerks);
