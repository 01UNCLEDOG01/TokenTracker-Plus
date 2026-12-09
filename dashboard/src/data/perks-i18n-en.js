/**
 * English overlay for the perks guide — ONLY for cards with an international
 * / global site (the ones international users can actually sign up for).
 * Pure-China cards stay Chinese-only by design; zh locale never reads this
 * file's content (localizePerk returns the original item untouched).
 *
 * Fields are optional per card — anything omitted falls back to the Chinese
 * source in perksData.js. Keep every number/fact identical to the source;
 * translations must be updated together with perksData.js edits.
 */

export const PERKS_EN = {
  agnes: {
    badge: "In-house text/image/video free tier",
    description:
      "In-house free-tier model refresh: primary text agnes-3.0-flash (legacy agnes-2.5-flash retiring on 2026-11-30); image agnes-image-2.0 / 2.1 / 2.5-flash; video Agnes Video 2.5 Flash (720p). Per the official 2026-09-23 notice, free- and enterprise-tier rate limits were each cut by 50% — now 10 RPM for free and 20 RPM for enterprise. Both the China site (agnes-ai.cn) and the international site (www.agnes-ai.com) work, neither with an invite program; for the daily-login credit web app see the separate \u201cAgnes AI Web\u201d card.",
    tips:
      "Early sign-ups got a $0.10 credit; whether that still applies is unverified — your in-site balance prevails. To connect, pick a custom provider and fill in the endpoint.",
    tags: ["Free-tier models", "Free 10 RPM", "Long context", "Multimodal"],
  },
  autoclaw_intl: {
    name: "AutoClaw International (Z.AI)",
    badge: "Daily check-in: 500 credits (international)",
    description:
      "The international build of AutoClaw — Zhipu AI's zero-setup, one-click local OpenClaw agent client — ships 50+ skills and AutoGLM browser automation. Verified by testing: a normal daily check-in grants 500 credits (valid 7 days), often stacked with bonus events; new-user starter quota is shown in-app. The China and international editions cannot coexist — install only one.",
    tips:
      "The international site (autoclaw.z.ai) and the China site (autoclaw.zhipuai.cn) keep separate accounts with mutually exclusive installs; no invite program verified for the international edition — in-app perks prevail.",
    tags: ["By Zhipu", "One-click agent install", "Daily 500 check-in", "Standalone intl site"],
  },
  bigmodel: {
    name: "Zhipu Open Platform (BigModel / Z.AI)",
    badge: "All Flash models free (until deprecation) + new-user credits + GLM Coding Plan 7-day trial card",
    description:
      "Sign up with just a phone number, no heavy verification. The GLM Flash series (GLM-4.7-Flash, GLM-4.5-Flash, GLM-4-Flash-250414, etc.) is free — officially free until the models are deprecated, not a forever promise; new-user starter packs follow the in-site credit center (the officially published figure is 20M GLM-4.5-Air tokens for each side of an invite); **the GLM Coding Plan (coding subscription) can be claimed as a free 7-day trial card worth 2,000 credits** (verified by both AIHOT and GoodCase, 2026-11-23).",
    tips:
      "China site bigmodel.cn and international site z.ai both serve the free GLM Flash series; granted credits also work on GLM flagship paid models; the Coding Plan trial card follows the official campaign page.",
    tags: ["Major CN lab", "All Flash free", "Direct access", "OpenAI-compatible", "Coding plan trial"],
  },
  cursor: {
    name: "Cursor (AI Code Editor)",
    badge: "Free tier, no time limit · monthly capped Agent/Tab usage",
    description:
      "An AI-first code editor by Anysphere. The Hobby plan is $0/month — no credit card, no time limit — with a monthly capped number of Agent requests and Tab completions, usable with their in-house models; official numbers are unpublished, actual quota shows on your in-app usage page. New pricing tiers since 2026-10: Plus $8 / Premium $30 / Super $100 / Ultra $200 per month.",
    tips:
      "Free-tier usage lives on the in-app usage page and resets next monthly cycle when exhausted — or upgrade to a paid plan. Pricing details always defer to cursor.com/pricing.",
    tags: ["Anysphere", "AI-first IDE", "Free tier", "Agent coding"],
  },
  deepseek: {
    name: "DeepSeek Official API Platform",
    badge: "Official, very low pricing (new-user credits unconfirmed)",
    description:
      "DeepSeek's official API platform with OpenAI-compatible endpoints. Input pricing follows the official docs in real time (cache-hit prices sit far below cache-miss). Whether new users get starter credits is not officially stated — the console's credit center holds the current policy. AIHOT's 2026-11-11 note says new users who first sign in to DSH (DeepSeek's harness desktop client) get roughly \u00a56 of trial credit (AIHOT silently removed this entry on 2026-11-16; no official source exists anywhere public); that belongs to DSH rather than this API platform, and the official API docs only acknowledge a \u201cgift balance\u201d alongside the top-up balance (spent first), with no published signup amount.",
    tips:
      "There is no third-party invite program — register directly in the official console. If official top-ups or capacity get congested, a third-party aggregator route works as an availability hot spare.",
    tags: ["Official", "Top-tier reasoning", "Low unit price", "Open-source leader"],
  },
  opencode: {
    badge: "Limited-free Console models (OpenCode client required)",
    description:
      "A terminal-first AI coding platform. The official model page checked on 2026-11-30 lists Big Pickle, Tidepool Alpha Free, Seaglass Alpha Free, Iceman Free, DeepSeek V4.1 Flash Free, Beam Free, Flint 40B Free, Hy4 flash Free, MiMo-V2.6-Flash Free, Nemotron 3.5 Lightning Free, Nemotron 3.5 Super VL Free and Jev 1.13 Free as limited-time free models. Free chat models require the OpenCode client and are not a generic API. Privacy varies: several stealth/Flint models may use free-period data for training; Beam retains safety logs for 30 days and is unavailable in mainland China, Hong Kong and Macau; NVIDIA free endpoints are trial-only and may log usage for product improvement.",
    tips:
      "Sign in with GitHub or Google to get a key. The free lineup rotates; confirm the current list before wiring up. Use paid models or OpenCode Go when you need a general-purpose API.",
    tags: ["Coding-focused", "Limited-free models", "Client required", "Rotating lineup"],
  },
  openrouter: {
    badge: "A dozen-plus :free models",
    description:
      "A leading global unified model router. By the official live model count, a dozen-plus models carry the :free tag (Llama, DeepSeek, Qwen and other open weights), callable without binding any payment method; the free list shifts as upstream models come and go.",
    tips:
      "With a zero balance, the free tier is rate-limited per day (about 50 requests/day per the official docs) — fine for light testing and cost-free exploration.",
    tags: ["Global router", "No card required", "Standing free tier", "Direct overseas access"],
  },
  qoder: {
    name: "Qoder (International)",
    badge: "⚠️ HungerG free until Nov 30, 24:00 UTC+8 · daily 100 credits for paid/trial users",
    description:
      "A full-lifecycle AI coding tool for professional developers. Since 2026-11-19 10:00 UTC+8, the daily 100-credit claim is limited to Pro trials and individual paid subscribers (Lite/Pro/Pro+/Ultra); free, team and enterprise users are excluded, and claimed credits remain valid for 30 days. New users receive a starter quota sized in-app; completed referral tasks can earn 50 credits. **HungerG is free from 2026-11-23 24:00 through 2026-11-30 24:00 UTC+8 for all new and existing individual users, including free and zero-balance accounts; calls consume no Credits** (official event page checked 2026-11-30). It works only in Qoder and Qoder IDE, not JetBrains, CLI, Wake, Cloud Agents, mobile or web. After the event, the published multiplier applies; peak-hour queues may still occur.",
    tips:
      "HungerG ends at 2026-11-30 24:00 UTC+8. The daily 100-credit claim remains paid/trial-only and does not roll over; miss the 10:00 window and there is no make-up. Compare the quota breakdown with TokenTracker's Qoder card on the client usage page.",
    tags: ["AI coding", "HungerG limited free", "Daily manual claim", "30-day validity"],
  },
  siliconflow: {
    name: "SiliconFlow",
    badge: "Referral program: \u00a516 voucher per verified invitee",
    description:
      "Aggregates DeepSeek, Qwen and other mainstream open-source models; some small-parameter models stay free with concurrent access. Referral program (verified 2026-11-01): real-name-verified users can refer others; once an invitee completes registration and verification, the inviter gets one \u00a516 platform-wide voucher per invite — no cap on invites or rewards, credited instantly and trackable. The current new-user signup bonus is unverified (earlier it was \u00a514); your in-site balance prevails.",
    tips:
      "Vouchers work across all platform models and services; mind the expiry and spend them in time (remaining balance/expiry shown on the in-site billing page). Works with third-party clients, and top-ups often carry tiered rebates (see in-site announcements).",
    tags: ["Major aggregator", "20M tokens gift", "Fast inference", "Small models free"],
  },
  trae: {
    name: "TRAE (International)",
    badge: "Free tier: $1/month + 5,000 autocompletes",
    description:
      "The international edition (trae.ai) of ByteDance's AI coding platform TRAE, with accounts fully separate from TRAE CN. The free tier includes $1 of monthly model usage and 5,000 autocompletions, resetting monthly; no invite program.",
    tips:
      "Usage and reset timing live on the in-app Usage page; for the China edition's (trae.cn) newcomer points and check-in perks see its own card — the two accounts do not interoperate.",
    tags: ["By ByteDance", "International", "Monthly free quota", "Autocomplete"],
  },
  vyceai: {
    badge: "⚠️ Retired · no free models · check-in credits currently have no use",
    description:
      "An overseas aggregation gateway (signup needs some network access), OpenAI- and Anthropic-protocol compatible — point any client/IDE's base URL at https://vyceai.com/v1 and go, with one-click setup guides for OpenCode/Cursor/Cline. **Owner's in-app recheck on 2026-11-30: no free models are currently available**. Daily check-in credits are still granted, but there is no free model left to spend them on, so the credits currently have no practical use. Historical perks included $50 signup credit, $10 daily check-in and $10 for both sides of a referral; the free tier previously listed Claude Sonnet 4.6, DeepSeek V4.1 Flash, Agnes 3.0 Flash and GPT 6 Luna. **The card is now retired**: it was previously removed after repeated gateway/model failures (server outage on 2026-11-13, still failing on 2026-11-24, official /api/status now 404), and the main benefit has now also expired because no free models remain. It stays in the archive only to preserve history and past claim records.",
    tips:
      "There are currently no free models, so check-in credits have no use. Do not sign up or spend time just to collect them. If the service returns, verify the free-model list, credit validity and live pricing first. As a third-party proxy, it can see requests: never send secrets or sensitive code, and use a revocable dedicated key.",
    tags: ["Overseas platform", "Dual-protocol", "Retired", "No free models"],
  },
  workbuddy_intl: {
    name: "WorkBuddy AI (International)",
    badge: "100 points on the 1st monthly + 30 the day after each chat day · DeepSeek V4.1 Flash free through 2026-12-14",
    description:
      "WorkBuddy international (workbuddy.ai), with accounts fully separate from the China edition (workbuddy.cn). Current perks: 100 points granted on the 1st of each month, and 30 points auto-credited the next day for each day you chat (verified 2026-11-01). DeepSeek-V4.1-Flash is free from 2026-12-01 through 2026-12-14 (owner notice 2026-12-01; exact end time follows the app, billing resumes afterward). The Hy4 flash free window is extended through 2026-12-31 23:59; HY3 will be retired from the app (official announcement 2026-11-16). Daily caps and campaign windows follow the in-app terms. Invite program (in-app invite dialog, 2026-11-11): a friend who signs up through your link and completes a first question earns you 100 points, and the friend receives 350 (100 invite + 250 new-user). Note the China edition has switched to a 100-point daily check-in \u2014 the two editions differ.",
    tips:
      "Accounts and points are not shared with the China edition (workbuddy.cn); billing resumes after the promo; TokenTracker still values free/promo usage at DeepSeek's published rates (free \u2260 zero cost); points validity follows the in-app terms, with usage and grant history on the in-site balance & usage page.",
    tags: ["AI client", "International", "Separate accounts", "DeepSeek V4.1 Flash free window"],
  },
  zcode: {
    name: "ZCode (Z.AI Coding Agent)",
    badge: "Nightly in-app quota: 300M–500M (current promo)",
    description:
      "Z.ai's official coding agent client — direct GLM model access, ready on login. New users can claim a 5-day Start Plan after login: 3M GLM-5.4 + 5M GLM-5.3-Flash tokens per day, in separate daily buckets (verified against the official docs on 2026-11-30). As of 2026-11-11 the in-app campaign grants a nightly 300M-token GLM-5.3-Flash quota in both the China and international clients — a current campaign, not a standing benefit; earlier windows were sporadic drops plus a larger Friday-evening grant (500M class). Windows and amounts follow in-app announcements; the official docs don't list this campaign. An invite program is live: inviting new users, plus weekly tiers at 2 and 10 invites, grants login-card rewards (card types follow the in-app rewards center).",
    tips:
      "These limited-time drops come and go — check the client every Friday evening; TokenTracker Plus's ZCode usage card cross-checks granted quotas and generation rates in real time. Invite progress lives in the in-app rewards center.",
    tags: ["By Zhipu", "Coding agent", "Friday-evening perks", "Limited 300M quota", "Invite rewards"],
  },

  amd_token_factory: {
    badge: "15 free model APIs, ready to call (18 on site)",
    description:
      "AMD Radeon Cloud\u2019s Token Factory (BETA): sign in with an AMD developer account, grab a key, and call the 15 models under \u201cPublic Free Model APIs\u201d (18 on the whole site) \u2014 DeepSeek-V4.1-Flash-1017 / DeepSeek-V4-Flash-0731, GLM-5.3-Flash, Qwen3.8-Flash-Next / Qwen3.8-27B, Gemma-4-31B-IT, MiMo-V2.6-Flash, the MiniCPM-V-4.7 family, d3 / d3-flash decision models and more (owner-verified 2026-11-03). OpenAI-compatible /v1 endpoints plug into any compatible client; mainland-China phone numbers can register and the site is reachable from mainland China. Model cards show live load bars (Busy/Idle); free-tier limits and quotas are governed by the site.",
    tips:
      "On a BETA service the free model list and limited-time events can change anytime \u2014 the site is authoritative; check each model\u2019s load and remaining capacity before calling, Busy periods may queue; no invite program.",
    tags: ["AMD official", "OpenAI-compatible /v1", "DeepSeek/Qwen/GLM", "CN phone sign-up"],
  },
  cloudflare_workers_ai: {
    badge: "10,000 neurons of free compute daily",
    description:
      "Cloudflare Workers AI: the free plan includes 10,000 neurons per day (Cloudflare\u2019s unified AI compute unit, model-dependent, refreshed daily) across LLMs (Llama etc.), image, speech transcription and embedding models, callable via REST / OpenAI-compatible interfaces; on the free tier, requests beyond the daily allowance simply fail with no charge. The paid Workers plan ($5/mo) also includes 10,000 free neurons per day, then roughly $0.011 per 1,000 neurons.",
    tips:
      "Neuron consumption varies a lot per model \u2014 each model page lists neurons per input/output and there is an official calculator; the free tier is hard-capped and card-free; reaching Cloudflare from mainland China requires an overseas network.",
    tags: ["Cloudflare official", "Daily refresh", "No credit card", "Overseas network"],
  },
  google_ai_studio: {
    badge: "Free API keys with per-model rate limits",
    description:
      "Google AI Studio (the Gemini developer platform): sign in with a Google account and create free API keys \u2014 the free tier ships per-model rate limits (RPM / TPM / RPD differ per model, see the console Rate limits page) so you can call Gemini models at zero cost. Note: free-tier data may be used to improve Google products (including training); pick the paid tier if that matters. Accessing from mainland China requires an overseas network.",
    tips:
      "Free-tier limits and available models change over time \u2014 the console is authoritative; free and paid tiers have different data policies, keep sensitive workloads on paid.",
    tags: ["Google official", "Gemini family", "Free-tier data trains models", "Overseas network"],
  },
  groq: {
    badge: "Free tier with per-model rate limits and blazing speed",
    description:
      "Groq: an overseas platform built on LPU ultra-fast inference \u2014 sign up and the free tier works immediately. There is no fixed credit grant; instead each model gets its own rate limits (requests per minute/day differ per model, see the console Rate Limits page), letting you call open models like Llama and GPT-OSS for free through an OpenAI-compatible API.",
    tips:
      "The free tier is rate-based, not credit-based \u2014 watch per-model quotas for bulk jobs; requires an overseas network from mainland China.",
    tags: ["LPU speed", "Llama / GPT-OSS", "OpenAI-compatible", "Overseas network"],
  },
  nvidia_nim: {
    badge: "All models free to prototype \u00b7 40 RPM limit",
    description:
      "NVIDIA Build (build.nvidia.com): the current official line is that every catalog model is free to prototype against, limited by rate instead of billed per token, with no credit card \u2014 you only need an NVIDIA account and an API key from settings (verified against the official FAQ/llms.txt on 2026-11-11). Limits: up to 40 RPM for most models plus a 10,000-requests/day cap noted in the site config; per-model limits vary and your ceiling shows in the dashboard (429 beyond it). OpenAI-compatible: point the base URL at https://integrate.api.nvidia.com/v1. The 2024-09 NVIDIA-staff forum answer mentioned 1,000 API credits and a 5,000 catalog cap (+4,000 via a 90-day enterprise license); the credit-to-token conversion was never published and the current site no longer displays credits, so this card quotes no fixed amount.",
    tips:
      "When trial credits run out you can move to pay-as-you-go; whether a specific model has free trial capacity and how fast it burns is governed by the site; requires an overseas network from mainland China.",
    tags: ["NVIDIA official", "Many open models", "OpenAI-compatible", "Overseas network"],
  },

  cerebras: {
    badge: "$5 signup credit · card required · not recommended",
    description:
      "Cerebras Inference: an overseas platform built on wafer-scale engines for extreme-speed inference. The official pricing page and the owner's 2026-11-30 check now show only a one-time $5 signup credit, and a credit card must be linked before it can be used — not the previously advertised 1,000,000 free tokens per day. Open models such as Llama, GPT-OSS and Qwen are available through an OpenAI-compatible API, but the small one-time grant, card requirement and overseas-access cost make this **not recommended as a regular free perk**.",
    tips:
      "Decide whether you are willing to link a card before signing up. The $5 grant is one-time, does not refresh monthly, and overages become paid usage. Mainland-China access requires an overseas network; free-tier limits and models follow the console.",
    tags: ["Wafer-scale speed", "OpenAI-compatible", "Llama / GPT-OSS / Qwen", "Card required"],
  },
  modelscope: {
    badge: "2,000 free API-Inference calls per day",
    description:
      "ModelScope’s API-Inference grants 2,000 free calls per day (refreshed daily) across mainstream open models — Qwen3-Coder, the Qwen family, GLM, DeepSeek and more — reachable from mainland China without an overseas network. OpenAI-compatible: bind a ModelScope access token and point any compatible client at it; the international site offers the same.",
    tips:
      "The free tier counts calls, not total tokens; which models and parameters each request may use is governed by the platform docs; some models may require opt-in or throttling — the site is authoritative.",
    tags: ["Alibaba family", "CN direct access", "Qwen full lineup", "OpenAI-compatible"],
  },
  hark: {
    badge: "Free to use · ad-free (free-tier AI quota undisclosed)",
    description:
      "Personal AI assistant (hark.com, desktop app and web): manages orders, email, scheduled tasks and other life admin. Official pricing stance is **Free to use. Never see ads.** — free to use, no ads (checked on the official pricing page, 2026-11-14); the free tier’s concrete model quota / credits allowance has no published numeric terms — in-app terms prevail. This app’s limits card reads the hark.com billing-summary endpoint (requires a signed-in session cookie; the macOS desktop session can be discovered automatically).",
    tips:
      "Limits-card integration lives on the Limits page (save a session cookie or paste a session token). Site: https://hark.com.",
    tags: ["Personal AI agent", "Free to use", "Ad-free", "macOS client"],
  },
  muse_ai: {
    badge: "Invite: both sides get 1B tokens (redeem within 48h of signup)",
    description:
      "Meta’s personal AI agent (muse.ai, app and web): **new accounts can enter an invite code within 48 hours of signup, and both sides get 1B tokens** (verified in-client by the owner, 2026-11-14; redemption path: app Settings → Redeem token, or muse.ai → Settings → Usage → redeem code). **Each invite code can be used up to 30 times** — 1B from your own signup + 30 × 1B from a fully-used code = up to **31B permanent tokens** per account, plus a weekly-resetting free allowance (amount per in-app terms). Tokens are consumable only inside Muse; burn rate and equivalent value have no public pricing — in-app terms prevail.",
    tips:
      "Owner’s invite code: 14TGK4 (27 uses left as of 2026-11-14); the 48-hour window cannot be extended. Site: https://muse.ai.",
    tags: ["Personal AI agent", "In-app use only", "Invite rewards"],
  },
  deepgram: {
    badge: "$200 permanent credit on signup (never expires · no credit card)",
    description:
      "Deepgram speech-AI platform (speech-to-text / text-to-speech): **new Console accounts get $200 of pay-as-you-go credit** (verified on the official pricing page, 2026-11-23). The official terms read “No minimums, no expiration, and no credit card required” — roughly 43,000 minutes (700+ hours) of Nova-3 transcription. The credit covers all STT/TTS models at list rates; once it runs dry you may move to Pay-as-you-go, and with no card on file nothing can be charged. Don’t confuse it with the Growth plan, which requires a $4,000+/year prepaid commitment plus a stored card.",
    tips:
      "The credit lands automatically at signup (no redemption code): register at console.deepgram.com, create a key under Console → API Keys, and watch the balance under Billing & Usage. Site: https://deepgram.com.",
    tags: ["USD credit", "Speech API", "Signup bonus", "Never expires"],
  },
  qoder_cn: {
    name: "Qoder CN (China edition)",
    badge: "⚠️ HungerG free until Nov 30, 24:00 · daily 100 credits for paid/trial users · gift cards on separate card",
    description:
      "Alibaba-family Qoder China edition (qoder.cn). Since 2026-11-19 10:00 Beijing time, the daily 100-credit claim (valid 30 days from receipt) is limited to individual Pro/Ultra/Pro+ subscribers, membership-card holders and trial users; free users are excluded. New users get **300 credits + a two-week Pro trial** on first login. **HungerG is free from 2026-11-23 24:00 through 2026-11-30 24:00 Beijing time for all new and existing individual users, including free, membership-card and zero-balance accounts; calls consume no Credits** (official event page checked 2026-11-30). It works only in Qoder CN and Qoder CN IDE, not JetBrains, CLI, Wake, Cloud Agents, mobile or web. After the event, the published multiplier applies; peak-hour queues may still occur. The referral campaign resumed 2026-11-11 (three tiers: 50 / 100 / 1,000 credits). The ¥28 new-user gift-card campaign (2026-11-20 → 2026-12-21) lives on the separate \u201cQoder CN (New-User Gift Cards)\u201d card.",
    tips:
      "HungerG ends at 2026-11-30 24:00 Beijing time. Daily 100 credits remain paid/trial-only; see the separate gift-card card for the ¥10 Tmall + ¥18 coffee vouchers.",
    tags: ["Alibaba family", "Direct CN access", "HungerG limited free", "Daily claim"],
  },
  qoder_cn_gift: {
    name: "Qoder CN (New-User Gift Cards)",
    badge: "¥28 new-user gift cards (¥10 Tmall + ¥18 coffee · until Dec 21)",
    description:
      "Qoder CN limited-time new-user gift-card campaign (verified on the official event page 2026-11-24, runs 2026-11-20 12:00 → 2026-12-21 23:59): individual new users who register within the campaign window can, after completing on-product feature tasks and meeting activity-day requirements in the desktop client, claim **a ¥10 Tmall supermarket card and a ¥18 coffee voucher**; the two are independent and can be stacked, each capped at one per user. Daily credits and archived free-model offers live on the main \u201cQoder CN (China edition)\u201d card.",
    tips:
      "Claim under desktop Settings → Benefits Center; gift cards are daily-limited — if a day's quota runs out, the window reopens next day at 10:00 Beijing time. Redemption closes 2026-12-25 23:59; use the coffee voucher the same day, Tmall card valid until 2030-05.",
    tags: ["Alibaba family", "Direct CN access", "New-user gift cards", "Until 12-21"],
  },
  monkeycode: {
    name: "MonkeyCode AI Development Platform",
    badge: "100 daily check-in + 5,000 per invite (max 10 invites) · signup 5,000 on separate card",
    description:
      "Chaitin's all-in-one AI office & development platform (web, desktop and mobile clients; AGPL open-source edition available for self-hosting). **Benefits (verified 2026-12-05)**: **daily check-in grants 100 credits** (credits never expire); **inviting a friend who registers and activates grants 5,000 credits per person, up to 10 invites — a 50,000-credit cap**, credited in real time. For the 5,000 new-user signup grant see the separate \u201cMonkeyCode (New-User Perks)\u201d card. Credits are spent **in-product** to unlock top-tier model APIs (GLM-5.1, DeepSeek v4 Pro, etc.). ⚠️ **since 2026-11-11, basic users no longer get a passive daily allowance** (Pro/Ultimate subscribers are unaffected); the base cloud servers and AI models are free forever. **No open API endpoint — credits cannot be reverse-proxied into third-party clients.**",
    tips:
      "Site: https://monkeycode-ai.com. Check-in entry: client \u201cToday's quota → Earn credits\u201d. Credits never expire.",
    tags: ["By Chaitin", "AI office platform", "Daily check-in", "Invite cap 50k"],
  },
  monkeycode_once: {
    name: "MonkeyCode (New-User Perks)",
    badge: "5,000 signup credits for new users (≈¥20 · never expires)",
    description:
      "Chaitin's MonkeyCode AI Development Platform new-user grant (verified 2026-12-05): **since 2026-11-11, new users receive 5,000 initial credits (≈¥20, never expire)**, spent in-product on top-tier model APIs. For the 100 daily check-in and invite rewards see the main \u201cMonkeyCode AI Development Platform\u201d card.",
    tips:
      "Applies to new registrations from 2026-11-11 on; credits never expire.",
    tags: ["By Chaitin", "New-user bonus", "5,000 credits", "Never expires"],
  },
  ekhos: {
    name: "EKHOS AI",
    badge: "1 local transcription per day (up to 30 minutes) · data never leaves your machine",
    description:
      "EKHOS AI local speech-transcription desktop app: **the free plan includes 1 transcription per day, up to 30 minutes each** (verified on the official pricing page, 2026-11-24, literally “Free 1 transcription for 30 minutes daily”). **Runs locally — data never leaves your machine** (the vendor emphasizes “operates locally”), supports 98+ languages and common audio/video formats (MP3/MP4/WAV/MKV/AVI etc.), microphone/speaker recording, built-in text editing and export; one user per computer, optional NVIDIA GPU (RTX) acceleration. AIHOT scopes it to Windows 10+ (the pricing page itself does not list operating systems — see the download page). The free-tier “Try Now” button jumps to the membership checkout; whether a card is required is unstated — the actual signup flow prevails.",
    tips:
      "Site: https://ekhos.ai; pricing page https://ekhos.ai/membership-account/pricing/. Transcription happens locally with no cloud API consumption; one use per day, resets the next day.",
    tags: ["Local transcription", "Speech-to-text", "98+ languages", "Windows"],
  },
  dots: {
    name: "Xiaohongshu Dots (dots3-note Preview)",
    badge: "dots3-note Preview free to call (advance notice before billing resumes)",
    description:
      "Xiaohongshu's Dots open platform: **the dots3-note-prev model is currently free to call** (verified on the official docs, 2026-11-24, literally “当前免费体验，暂不收费。恢复收费前将通过官网及 API 页面提前告知” — free trial now, advance notice before billing resumes). **OpenAI Chat Completions and Anthropic Messages dual-protocol compatible**, base URL https://note3-prev-api.askdiandian.com; per-key rate limits of 60 RPM and 1.5M tokens/minute; **512K-token context window**, supporting text/image/video/audio input plus tool calling, deep reasoning and streaming. Sign up with a phone number and create a key on the API Keys page (api-key header auth). List price $0.14 input / $0.28 output per million tokens (not billed during the free trial). ⚠️ The free trial can switch to paid at any time (the vendor promises advance notice) — the official site and API page prevail.",
    tips:
      "Docs: https://dots.ai/platform/docs; register with a phone number, then create the key under API Keys; pricing and rate limits are in the docs' Model Pricing section. The platform is operated by Xiaohongshu (terms hosted on agree.xiaohongshu.com).",
    tags: ["By Xiaohongshu", "Free trial", "Dual-protocol", "512K context"],
  },
  loomy: {
    name: "iFlytek Loomy (Desktop AI Companion)",
    badge: "Daily 5,000 refresh + 10,000 tasks + 5,000 per invite (1 user per code · max 6 reward claims)",
    description:
      "iFlytek's desktop AI companion. New users who sign up and complete tasks earn 10,000 credits, and a daily 5,000-credit pool refreshes each login (spent first). **Invitation rules (owner's in-app check, 2026-11-23): each invitation code works for 1 person only, and a single account can claim invitation rewards at most 6 times** — 5,000 credits each for you and your friend (owner's code: E5UZR8, one user per code). **Model scope (owner's in-app recheck, 2026-11-30): all third-party models were removed; only two iFlytek Spark models remain**. The homepage still advertises DeepSeek/Qwen support, but in-app reality wins and the public changelog does not document the removal date. **Tier change (2026-11-30): the credit face value is still about ¥597/month, but usable model choice has narrowed to two, so the card is conservatively downgraded from amber to rose rather than presented as a top-tier perk.**",
    tips:
      "Codes are redeemed under Settings → Invite code (1 user per code, at most 6 reward claims per account); daily credits refresh next day and do not roll over.",
    tags: ["By iFlytek", "Desktop agent", "Daily 5,000 credits", "Only two Spark models", "Rose tier"],
  },
  reducto: {
    badge: "$150 free document-parsing credit for new accounts (one-time · API ready)",
    description:
      "Reducto document-parsing API: **new accounts get $150 of free usage** (verified on the official pricing page, 2026-11-23, literally “Standard $150 in free usage”). One-time grant, new users only, API available; per AIHOT, covered models are the doc-parsing r-1 and r-1 mini (**all models**), **each email domain can claim once and documents may be used for training**; the site states no expiration terms.",
    tips:
      "Official site https://reducto.ai (note: reducto.com is a parked domain — don't click the wrong one). The grant lands automatically after console signup; create an API key in the console.",
    tags: ["USD credit", "Document parsing", "New users only", "Domain-limited claim"],
  },
  telnyx: {
    badge: "$25 AI credits for pre-trial accounts (no card · becomes $5 after upgrade)",
    description:
      "Telnyx AI inference platform: **signing up for a pre-trial account auto-grants $25 in AI credits — no credit card, usage stops when the credit is exhausted** (verified on the official support page, 2026-11-23, literally “Sign up, get $25 in AI credits”). The credit covers all Telnyx AI products and models (incl. DeepSeek V4.1 Flash, GLM-5.3, Kimi K3 on their own Inference). ⚠️ **After upgrading to a full account the $25 is replaced by a $5 general credit**; validity follows the remaining-days shown in-account — no uniform expiration stated.",
    tips:
      "The grant arrives automatically at pre-trial signup; use the $25 up before upgrading; site: https://telnyx.com.",
    tags: ["USD credit", "AI inference", "No card", "One-time"],
  },
  mobileclaw: {
    name: "China Mobile Cloud MobileClaw",
    badge: "Double-11 campaign: 1M tokens daily · 10M monthly · 25M new-user on separate card",
    description:
      "China Mobile Cloud (ecloud.10086.cn) MobileClaw Double-11 campaign (until 2026-12-31, verified 2026-12-05): **daily login grants 1M tokens (up to 55 claims during the campaign, ≈¥1.50/day) + monthly login grants 10M tokens (twice, in Nov and Dec, ≈¥15/month)**. For the 25M new-user grant see the separate \u201cChina Mobile Cloud MobileClaw (New-User ID Verified)\u201d card. Free-tier models: DeepSeek V4.1 Flash and GLM-5.3-Flash (valued conservatively at input list rates in the audit table). **ID verification required, desktop client only, Hohhot resource pool**; each grant expires 30 days after claiming; in-product use only.",
    tips:
      "Campaign page: https://ecloud.10086.cn/mobilecloud/act/2026-double11; claim via the desktop client after ID verification; the offer ends with the campaign.",
    tags: ["China Mobile Cloud", "Daily token grant", "ID verification", "Desktop only", "Until 12-31"],
  },
  mobileclaw_once: {
    name: "China Mobile Cloud MobileClaw (New-User ID Verified)",
    badge: "25M tokens for verified new users (≈¥37.50 · valid 30 days · until Dec 31)",
    description:
      "China Mobile Cloud (ecloud.10086.cn) MobileClaw Double-11 new-user campaign (until 2026-12-31, verified 2026-12-05): **new users with real-name ID verification get 25M tokens in the desktop client** (≈¥37.50 at ¥1.50/M conservative list rate; expires 30 days after claiming, in-product use only). Daily 1M and monthly 10M grants live on the main \u201cChina Mobile Cloud MobileClaw\u201d card.",
    tips:
      "Campaign page: https://ecloud.10086.cn/mobilecloud/act/2026-double11; requires ID verification, desktop client only, Hohhot resource pool.",
    tags: ["China Mobile Cloud", "New-user verified", "25M tokens", "Desktop only", "Until 12-31"],
  },
  assemblyai: {
    badge: "$50 free speech-API credit on signup (no credit card)",
    description:
      "AssemblyAI speech-to-text (ASR) / audio-intelligence API: **new dashboard accounts get $50 in free credits, no credit card** (verified on the official pricing page, 2026-11-23, literally “$50 in free credits, no credit card required”). The free tier caps streaming concurrency at 5 new streams/minute (100 after upgrade); the credit covers the API until exhausted, then pay-as-you-go applies. The site **states no expiration terms** — official Terms of Service prevail.",
    tips:
      "Site: https://www.assemblyai.com. The grant applies automatically at dashboard signup (no code); create API keys in the dashboard.",
    tags: ["USD credit", "Speech API", "No credit card", "One-time"],
  },
};

/**
 * Returns the display item for `locale`. zh (or any locale without an overlay)
 * gets the original object back untouched. Only cards present in PERKS_EN are
 * overlaid — pure-China cards intentionally stay Chinese.
 */
export function localizePerk(item, locale) {
  if (locale !== "en") return item;
  const en = PERKS_EN[item.id];
  if (!en) return item;
  return { ...item, ...en };
}
