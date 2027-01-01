import Foundation

enum Strings {
    private static var loc: String { NativeLocalization.currentResolvedLocale }

    /// Pick the string for the active resolved locale. English is the base; the
    /// other five are always supplied (zh-TW is OpenCC s2twp of zh-CN, ja/ko/de
    /// are authored translations; de reuses the dashboard's German wording).
    private static func t(_ en: String, _ zhCN: String, _ zhTW: String, _ ja: String, _ ko: String, _ de: String) -> String {
        switch loc {
        case NativeLocalization.chineseLocale: return zhCN
        case NativeLocalization.traditionalChineseLocale: return zhTW
        case NativeLocalization.japaneseLocale: return ja
        case NativeLocalization.koreanLocale: return ko
        case NativeLocalization.germanLocale: return de
        default: return en
        }
    }

    private static func tArr(_ en: [String], _ zhCN: [String], _ zhTW: [String], _ ja: [String], _ ko: [String], _ de: [String]) -> [String] {
        switch loc {
        case NativeLocalization.chineseLocale: return zhCN
        case NativeLocalization.traditionalChineseLocale: return zhTW
        case NativeLocalization.japaneseLocale: return ja
        case NativeLocalization.koreanLocale: return ko
        case NativeLocalization.germanLocale: return de
        default: return en
        }
    }

    static var appTitle: String { "TT-Plus" }
    static var serverUnavailable: String { t("Server Unavailable", "服务器不可用", "伺服器不可用", "サーバーを利用できません", "서버를 사용할 수 없음", "Server nicht verfügbar") }
    static var serverStarting: String { t("Starting TT-Plus", "正在启动 TT-Plus", "正在啟動 TT-Plus", "TT-Plus を起動中", "TT-Plus 시작 중", "TT-Plus wird gestartet") }
    static var serverPreparing: String { t("This usually takes a few seconds.", "通常只需要几秒钟。", "通常只需要幾秒鐘。", "通常は数秒で完了します。", "보통 몇 초 정도 걸립니다.", "Das dauert normalerweise nur wenige Sekunden.") }
    static var loadingData: String { t("Loading data…", "正在加载数据…", "正在載入資料…", "データを読み込み中…", "데이터 불러오는 중…", "Daten werden geladen…") }
    static var noData: String { t("No data", "暂无数据", "暫無資料", "データなし", "데이터 없음", "Keine Daten") }
    static var retryButton: String { t("Retry", "重试", "重試", "再試行", "다시 시도", "Erneut versuchen") }
    static var openDashboard: String { t("Open Dashboard", "打开仪表盘", "開啟儀表盤", "ダッシュボードを開く", "대시보드 열기", "Dashboard öffnen") }
    static var menuDynamicIsland: String { t("Dynamic Island", "灵动岛", "靈動島", "ダイナミックアイランド", "다이나믹 아일랜드", "Dynamic Island") }
    // 1.27.0 island idle-hide (Qoder「空闲时显示」parity): the pill fades out
    // after the idle timeout without new usage and returns on the next tick.
    static var menuIslandIdleHide: String { t("Hide when idle", "空闲时隐藏", "空閒時隱藏", "アイドル時に隠す", "유휴 시 숨기기", "Bei Inaktivität ausblenden") }
    // 1.27.0 display-follow: place the pill on the screen the cursor is on
    // (multi-display setups), instead of always the notch/main display.
    static var menuIslandFollowDisplay: String { t("Follow mouse display", "跟随鼠标所在显示器", "跟隨滑鼠所在顯示器", "マウスのあるディスプレイに追従", "마우스 디스플레이 따라가기", "Auf Maus-Display folgen") }
    // 1.27.0 island expanded「今日明细」block: today's conversation count plus
    // the top three models by token share, independent of the selected period.
    static var islandTodayDetailTitle: String { t("Today breakdown", "今日明细", "今日明細", "今日の内訳", "오늘 내역", "Heute im Detail") }
    static func islandTodayConversations(_ count: Int) -> String {
        t("\(count) sessions", "会话 \(count) 次", "會話 \(count) 次", "セッション \(count) 件", "세션 \(count)회", "\(count) Sitzungen")
    }
    static var menuIconStyle: String { t("Icon Style", "图标样式", "圖標樣式", "アイコンスタイル", "아이콘 스타일", "Symbolstil") }
    static var quitButton: String { t("Quit", "退出", "退出", "終了", "종료", "Beenden") }
    static var justNow: String { t("just now", "刚刚", "剛剛", "たった今", "방금", "gerade eben") }
    static var activityTitle: String { t("Activity", "活跃度", "活躍度", "アクティビティ", "활동", "Aktivität") }
    static var trendTitle: String { t("Trend", "趋势", "趨勢", "トレンド", "추세", "Trend") }
    static var topModelsTitle: String { t("Models", "模型", "模型", "モデル", "모델", "Modelle") }
    static var modelBreakdownTitle: String { t("Model Breakdown", "模型明细", "模型明細", "モデル別内訳", "모델별 분석", "Modellaufschlüsselung") }
    static var todayTitle: String { t("Today", "今日", "今日", "今日", "오늘", "Heute") }
    static var sevenDayTitle: String { t("7-Day", "7 天", "7 天", "7日間", "7일", "7 Tage") }
    static var thirtyDayTitle: String { t("30-Day", "30 天", "30 天", "30日間", "30일", "30 Tage") }
    static var perDay: String { t("/day", "/天", "/天", "/日", "/일", "/Tag") }
    static var hintTrend: String { t("Usage trend appears after your first AI session", "首次 AI 会话后会显示使用趋势", "首次 AI 會話後會顯示使用趨勢", "最初の AI セッション後に使用トレンドが表示されます", "첫 AI 세션 이후 사용 추세가 표시됩니다", "Der Nutzungstrend erscheint nach deiner ersten KI-Sitzung") }
    static var hintBreakdown: String { t("Model data appears after your first AI session", "首次 AI 会话后会显示模型数据", "首次 AI 會話後會顯示模型資料", "最初の AI セッション後にモデルデータが表示されます", "첫 AI 세션 이후 모델 데이터가 표시됩니다", "Modelldaten erscheinen nach deiner ersten KI-Sitzung") }
    static var periodTotal: String { t("Period", "周期", "週期", "期間", "기간", "Zeitraum") }
    static var conversations: String { t("conversations", "次对话", "次對話", "会話", "대화", "Unterhaltungen") }
    static var totalTitle: String { t("Total", "总计", "總計", "合計", "합계", "Gesamt") }
    static var hintModels: String { t("Model data appears after your first AI session", "首次 AI 会话后会显示模型数据", "首次 AI 會話後會顯示模型資料", "最初の AI セッション後にモデルデータが表示されます", "첫 AI 세션 이후 모델 데이터가 표시됩니다", "Modelldaten erscheinen nach deiner ersten KI-Sitzung") }
    static var serverStartingSubtitle: String { t("Starting local server…", "正在启动本地服务…", "正在啟動本地服務…", "ローカルサーバーを起動中…", "로컬 서버 시작 중…", "Lokaler Server wird gestartet…") }
    static var serverStartingHint: String { t("This usually takes a few seconds.", "通常只需要几秒钟。", "通常只需要幾秒鐘。", "通常は数秒で完了します。", "보통 몇 초 정도 걸립니다.", "Das dauert normalerweise nur wenige Sekunden.") }
    static var serverOfflineHint: String {
        t("Check that tokentracker-cli is installed and try again.", "请检查 tokentracker-cli 是否已安装，然后重试。", "請檢查 tokentracker-cli 是否已安裝，然後重試。", "tokentracker-cli がインストールされているか確認して、もう一度お試しください。", "tokentracker-cli가 설치되어 있는지 확인한 후 다시 시도하세요.", "Prüfe, ob tokentracker-cli installiert ist, und versuche es erneut.")
    }

    static var usageLimitsTitle: String { t("Limits", "限额", "限額", "上限", "한도", "Limits") }
    static var providerServiceIssue: String { t("Service issue reported", "服务异常", "服務異常", "サービス障害が報告されています", "서비스 장애가 보고됨", "Dienststörung gemeldet") }
    static var providerStatusOpenPage: String { t("Open status page", "打开状态页", "打開狀態頁", "ステータスページを開く", "상태 페이지 열기", "Statusseite öffnen") }
    static var sessionExpired: String { t("Session expired", "会话已过期", "會話已過期", "セッションが期限切れです", "세션이 만료되었습니다", "Sitzung abgelaufen") }
    static var allProvidersHidden: String { t("All providers hidden", "所有提供方均已隐藏", "所有提供方均已隱藏", "すべてのプロバイダーが非表示です", "모든 제공자가 숨겨졌습니다", "Alle Anbieter ausgeblendet") }
    static var cursorPlanLabel: String { t("Plan", "套餐", "套餐", "プラン", "플랜", "Plan") }
    static var cursorAutoLabel: String { t("Auto", "自动", "自動", "自動", "자동", "Auto") }
    static var cursorGrokBotLabel: String { t("Grok Bot", "Grok Bot", "Grok Bot", "Grok Bot", "Grok Bot", "Grok Bot") }
    static var codexCreditsLabel: String { t("Credits", "额度", "額度", "クレジット", "크레딧", "Credits") }

    static func limitCreditsDetail(used: Double, total: Double, remaining: Double) -> String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: loc)
        formatter.numberStyle = .decimal
        formatter.minimumFractionDigits = 0
        formatter.maximumFractionDigits = 2
        func amount(_ value: Double) -> String { formatter.string(from: NSNumber(value: value)) ?? String(value) }
        let used = amount(used), total = amount(total), remaining = amount(remaining)
        return t("\(used) / \(total) credits used · \(remaining) left",
                 "已用 \(used) / \(total) 点额度 · 剩余 \(remaining)",
                 "已用 \(used) / \(total) 點額度 · 剩餘 \(remaining)",
                 "\(used) / \(total) クレジット使用 · 残り \(remaining)",
                 "\(used) / \(total) 크레딧 사용 · \(remaining) 남음", "\(used) / \(total) Credits verbraucht · \(remaining) übrig")
    }
    static var kimiWeeklyLabel: String { t("Weekly", "周", "周", "週間", "주간", "Woche") }
    static var kimiFiveHourLabel: String { t("5h", "5h", "5h", "5h", "5h", "5h") }
    static var kimiTotalLabel: String { t("Monthly", "月度", "月度", "月間", "월간", "Monatlich") }
    static var kiroMonthLabel: String { t("Month", "本月", "本月", "今月", "이번 달", "Monatlich") }
    static var kiroBonusLabel: String { t("Bonus", "奖励", "獎勵", "ボーナス", "보너스", "Bonus") }
    // Qoder / Qoder CN plan and bonus windows — shared by the menu-bar panel
    // (UsageLimitsView) and the reset notification detector so both surfaces
    // render the same label.
    static var qoderPlanLabel: String { t("Plan", "套餐", "套餐", "プラン", "플랜", "Plan") }
    static var workbuddyPlanLabel: String { t("Plan", "套餐", "套餐", "プラン", "플랜", "Plan") }
    // WorkBuddy resource packages: every non-plan credit group (gift, top-up
    // and platform rewards) pooled into one window, as the desktop app shows.
    static var workbuddyAddonLabel: String { t("Add-on", "资源包", "資源包", "リソースパック", "리소스 팩", "Zusatzpaket") }
    static var qoderBonusLabel: String { t("Bonus", "奖励", "獎勵", "ボーナス", "보너스", "Bonus") }
    static var qoderAddonLabel: String { t("Add-on", "资源包", "資源包", "リソースパック", "리소스 팩", "Zusatzpaket") }

    // MARK: - B3b fork limits providers
    //
    // Titles follow dashboard copy (`limits.provider.*`); row labels follow
    // `limits.label.*` from usage-limits-provider-specs.js. ja/ko/de are
    // authored where the dashboard ships no translation (it falls back to
    // English at runtime, so these must be filled here).

    static var providerApigoto: String { "APIGOTO" }
    static var providerSensenova: String { "SenseNova" }
    static var providerRaccoon: String { t("Raccoon", "小浣熊", "小浣熊", "Raccoon", "Raccoon", "Raccoon") }
    static var providerMinimax: String { "MiniMax" }
    static var providerTraeAlt: String { t("Trae CN (2nd account)", "Trae CN（副账号）", "Trae CN（副帳號）", "Trae (alt)", "Trae (alt)", "Trae (alt)") }
    static var providerTraeMain: String { t("Trae CN (main)", "Trae CN（主账号）", "Trae CN（主帳號）", "Trae（メイン）", "Trae(메인)", "Trae (Hauptkonto)") }
    static var providerCodearts: String { "CodeArts" }
    static var providerClinePass: String { "Cline Pass" }
    static var providerAgentRouter: String { "AgentRouter" }
    static var providerOpendesign: String { "OpenDesign" }
    static var providerMistral: String { "Mistral" }
    static var providerOpenaiCredits: String { t("OpenAI API Credits", "OpenAI API 额度", "OpenAI API 額度", "OpenAI API クレジット", "OpenAI API 크레딧", "OpenAI API-Guthaben") }
    static var providerMinimaxCode: String { "MiniMax Code" }
    static var providerHark: String { "Hark" }

    static var providerTodayCn: String { "Today" }
    static var todayMonthlyLabel: String { "Total usage (%)" }
    static func todayResetsLine(_ count: Int) -> String { "Quota resets left: (count)" }

    // TeleAgent / AStudio (TT-plus additions). Interpolation is done here with
    // \(value) before t() picks the locale — the correct pattern used by
    // limitCreditsDetail / islandTodayConversations.
    static var providerTeleagent: String { "TeleAgent" }
    static var providerAStudio: String { "AStudio" }
    static var teleagentPointsLabel: String { t("Points", "积分", "積分", "ポイント", "포인트", "Punkte") }

    /// AStudio cumulative pool. Two variants so an empty breakdown never renders
    /// a stray separator (the web card picks between the same two copy keys).
    static func astudioBalanceLine(balance: String) -> String {
        t("Points balance: \(balance)", "积分余额：\(balance)", "積分餘額：\(balance)", "ポイント残高：\(balance)", "포인트 잔액: \(balance)", "Punktestand: \(balance)")
    }
    static func astudioBalanceSourcesLine(balance: String, sources: String) -> String {
        t("Points balance: \(balance) · \(sources)", "积分余额：\(balance) · \(sources)", "積分餘額：\(balance) · \(sources)", "ポイント残高：\(balance) · \(sources)", "포인트 잔액: \(balance) · \(sources)", "Punktestand: \(balance) · \(sources)")
    }
    static func astudioConsumedLine(points: String, turns: Int) -> String {
        t("Local usage: \(points) points · \(turns) turns", "本地已消耗：\(points) 积分 · \(turns) 轮", "本機已消耗：\(points) 積分 · \(turns) 輪", "ローカル使用量：\(points) ポイント · \(turns) ターン", "로컬 사용량: \(points) 포인트 · \(turns) 턴", "Lokaler Verbrauch: \(points) Punkte · \(turns) Turns")
    }
    static var astudioSessionExpiredLine: String {
        t("Online balance needs an AStudio re-login to refresh", "线上余额需重新登录 AStudio 后刷新", "線上餘額需重新登入 AStudio 後重新整理", "オンライン残高は AStudio への再ログイン後に更新されます", "온라인 잔액은 AStudio 재로그인 후 갱신됩니다", "Online-Guthaben wird nach erneuter AStudio-Anmeldung aktualisiert")
    }
    /// One AStudio point source bucket. The type is the producer's own
    /// normalization enum (not an API display name), so it maps to a label here;
    /// an unknown future type returns nil and is skipped rather than shown raw.
    static func astudioSourceLabel(_ type: String?) -> String? {
        switch type {
        case "member": return t("Member", "会员", "會員", "メンバー", "멤버", "Mitglied")
        case "buy": return t("Purchased", "购买", "購買", "購入", "구매", "Gekauft")
        case "activity": return t("Campaign", "活动", "活動", "キャンペーン", "이벤트", "Aktion")
        case "spark": return t("Spark", "星火", "星火", "Spark", "Spark", "Spark")
        default: return nil
        }
    }

    /// One Qoder credit pool row, named the way the official usage panel names
    /// it (dashboard `QODER_POOL_LABEL_KEYS`).
    static func qoderPoolLabel(_ key: String?) -> String {
        switch key {
        case "plan": return qoderPoolPlanLabel
        case "resourcePackage": return qoderPoolResourceLabel
        case "dedicated": return qoderPoolDedicatedLabel
        default: return qoderCreditsLabel
        }
    }
    static var qoderPoolPlanLabel: String { t("Included", "套餐内", "套餐內", "プラン", "플랜", "Inklusive") }
    static var qoderPoolResourceLabel: String { t("Resource pack", "资源包", "資源包", "リソースパック", "리소스 팩", "Ressourcenpaket") }
    static var qoderPoolDedicatedLabel: String { t("SOTA credits", "SOTA 专属", "SOTA 專屬", "SOTA 専用", "SOTA 전용", "SOTA-Credits") }
    static var qoderCreditsLabel: String { t("Credits", "积分", "積分", "クレジット", "크레딧", "Credits") }
    static var qoderTeamCreditsLabel: String { t("Team Credits", "团队积分", "團隊積分", "チームクレジット", "팀 크레딧", "Team-Credits") }
    static var qoderUltimateLabel: String { t("Ultimate Free Calls", "Ultimate 免费调用", "Ultimate 免費呼叫", "Ultimate 無料呼び出し", "Ultimate 무료 호출", "Ultimate Gratisaufrufe") }

    static var workbuddyRewardLabel: String { t("Reward credits", "奖励额度", "獎勵額度", "報酬クレジット", "보너스 크레딧", "Bonus-Guthaben") }
    static func workbuddyExpiringNote(credits: String, day: String) -> String {
        t("(credits) credits expire by (day)", "预计 (day) 前有 (credits) 积分过期", "預計 (day) 前有 (credits) 積分過期", "(credits) クレジットが (day) までに失効", "(day)까지 (credits) 크레딧 만료", "(credits) Credits verfallen bis (day)")
    }

    // MARK: Fork provider window labels

    static var sensenovaGeneral5hLabel: String { t("General 5h", "通用 5h", "通用 5h", "汎用 5h", "일반 5h", "Allgemein 5h") }
    static var sensenovaGeneralWeeklyLabel: String { t("General weekly", "通用周", "通用週", "汎用 週間", "일반 주간", "Allgemein wöchentlich") }
    static var sensenovaFlashLite5hLabel: String { "Flash-Lite 5h" }
    static var sensenovaFlashLiteWeeklyLabel: String { t("Flash-Lite weekly", "Flash-Lite 周", "Flash-Lite 週", "Flash-Lite 週間", "Flash-Lite 주간", "Flash-Lite wöchentlich") }
    static var minimaxCode5hLabel: String { t("5h", "5 小时", "5 小時", "5時間", "5시간", "5 Std.") }
    static var minimaxCodeWeeklyLabel: String { t("Weekly", "每周", "每週", "週間", "주간", "Wöchentlich") }
    static var minimaxCodeVideoLabel: String { t("Video", "视频生成", "影片生成", "動画生成", "영상 생성", "Video") }
    static var opendesign5hLabel: String { minimaxCode5hLabel }
    static var opendesignWeeklyLabel: String { minimaxCodeWeeklyLabel }
    static var mistralApiLabel: String { t("Included API", "包含的 API 额度", "包含的 API 額度", "付属 API", "포함 API", "Enthaltene API") }
    static var mistralVibeLabel: String { t("Included Vibe Code", "包含的 Vibe Code 额度", "包含的 Vibe Code 額度", "付属 Vibe Code", "포함 Vibe Code", "Enthaltene Vibe Code") }
    static var apigotoWeeklyLabel: String { "APIGOTO weekly" }
    static var apigotoSubscriptionLabel: String { t("Subscription period", "订阅期", "訂閱期", "サブスク期間", "구독 기간", "Abo-Zeitraum") }
    static var openaiCreditsMeterLabel: String { t("API credits", "API 额度", "API 額度", "API クレジット", "API 크레딧", "API-Guthaben") }
    static var raccoonDailyLabel: String { t("Daily points", "每日积分", "每日積分", "デイリーポイント", "데일리 포인트", "Tägliche Punkte") }
    static var harkDailyLabel: String { t("Daily", "每日", "每日", "Daily", "Daily", "Täglich") }
    static var harkMonthlyLabel: String { t("Monthly", "每月", "每月", "Monthly", "Monthly", "Monatlich") }

    static func harkTopupLine(_ amount: String) -> String {
        t("Top-up this period: \(amount)",
          "本期自动充值：\(amount)",
          "本期自動儲值：\(amount)",
          "今期のチャージ: \(amount)",
          "이번 기간 충전액: \(amount)",
          "Aufladung in diesem Zeitraum: \(amount)")
    }

    // MARK: Fork provider balances / status lines

    /// "Credits" row label shared by the gateway wallet cards (dashboard
    /// `limits.label.wallet_credits`).
    static var walletCreditsLabel: String { qoderCreditsLabel }
    /// "Balance" row label for the prepaid-wallet cards (dashboard
    /// `limits.label.wallet_balance`).
    static var walletBalanceLabel: String { t("Balance", "余额", "餘額", "残高", "잔액", "Guthaben") }

    /// Locale-aware plain amount for credit figures (no currency symbol).
    static func creditAmountText(_ value: Double) -> String {
        creditAmountText(value, maximumFractionDigits: 2)
    }
    static func creditAmountText(_ value: Double, maximumFractionDigits: Int) -> String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: loc)
        formatter.numberStyle = .decimal
        formatter.minimumFractionDigits = 0
        formatter.maximumFractionDigits = maximumFractionDigits
        return formatter.string(from: NSNumber(value: value)) ?? String(value)
    }

    /// TRAE wallet hover detail: available points, account totals, nearest lapse.
    static func traeWalletDetail(available: String, total: String, used: String, nearest: String?) -> String {
        var lines = [
            t("(available) points available", "可用 (available) 积分", "可用 (available) 積分", "利用可能 (available) ポイント", "사용 가능 (available) 포인트", "(available) Punkte verfügbar"),
            t("(total) total · (used) used", "总积分 (total) · 已用 (used)", "總積分 (total) · 已用 (used)", "合計 (total) · 使用済み (used)", "총 (total) · 사용 (used)", "(total) gesamt · (used) verbraucht"),
        ]
        if let nearest { lines.append(nearest) }
        return lines.joined(separator: "\n")
    }
    static func traeNearestExpiry(credits: String, date: String) -> String {
        t("(credits) expire (date)", "最近 (credits) 于 (date) 到期", "最近 (credits) 於 (date) 到期", "(credits) が (date) に失効", "(credits) 포인트 (date) 만료", "(credits) laufen am (date) ab")
    }
    /// CodeArts wallet hover detail: available credits + reset date, totals.
    static func codeartsWalletDetail(credits: String, date: String, total: String, used: String) -> String {
        [
            t("(credits) credits available, resets (date)", "(credits) 积分可用，(date) 重置", "(credits) 積分可用，(date) 重置", "(credits) クレジット、(date) リセット", "(credits) 크레딧, (date) 초기화", "(credits) Guthaben, Reset am (date)"),
            t("(total) total · (used) used", "总积分 (total) · 已用 (used)", "總積分 (total) · 已用 (used)", "合計 (total) · 使用済み (used)", "총 (total) · 사용 (used)", "(total) gesamt · (used) verbraucht"),
        ].joined(separator: "\n")
    }
    static func agentRouterDetail(balance: String, used: String) -> String {
        t("$(balance) left (spent $(used))", "余额 $(balance)（累计已用 $(used)）", "餘額 $(balance)（累計已用 $(used)）", "残高 $(balance)（累計 $(used) 使用）", "잔액 $(balance) (누적 사용 $(used))", "Guthaben $(balance) (insgesamt $(used) verbraucht)")
    }
    static func sensenovaGrantLine(credits: String, date: String) -> String {
        t("Granted credits: (credits) · expires (date)", "固定积分：(credits) · (date) 到期", "固定積分：(credits) · (date) 到期", "付与クレジット：(credits) · (date) まで", "지급 크레딧: (credits) · (date) 만료", "Guthaben: (credits) · gültig bis (date)")
    }
    static func minimaxBalanceLine(currency: String, balance: String) -> String {
        t("(currency) (balance)", "(currency) (balance)", "(currency) (balance)", "(currency) (balance)", "(currency) (balance)", "(currency) (balance)")
    }
    static func mistralBalanceLine(currency: String, balance: String) -> String { minimaxBalanceLine(currency: currency, balance: balance) }
    static func minimaxCodePointsLine(points: String) -> String {
        t("(points) points remaining", "剩余 (points) 积分", "剩餘 (points) 積分", "残り (points) ポイント", "(points) 포인트 남음", "(points) Punkte übrig")
    }
    static func openaiCreditsBalanceLine(currency: String, balance: String, date: String) -> String {
        if date.isEmpty {
            return t("(currency) (balance)", "(currency) (balance)", "(currency) (balance)", "(currency) (balance)", "(currency) (balance)", "(currency) (balance)")
        }
        return t("(currency) (balance) · expires (date)", "(currency) (balance) · (date) 到期", "(currency) (balance) · (date) 到期", "(currency) (balance) · (date) に失効", "(currency) (balance) · (date) 만료", "(currency) (balance) · läuft (date) ab")
    }
    static func clineWalletsLine(_ wallets: String) -> String { wallets }
    static func raccoonWalletsLine(wallets: String, total: String, unit: String) -> String {
        t("(wallets) · (total) (unit) in total", "(wallets)，合计 (total) (unit)", "(wallets)，合計 (total) (unit)", "(wallets)、合計 (total) (unit)", "(wallets), 총 (total) (unit)", "(wallets), insgesamt (total) (unit)")
    }
    static var grokMonthLabel: String { t("Monthly pool", "每月额度池", "每月額度池", "月間利用枠", "월간 사용량 풀", "Monatspool") }
    static var grokWeekLabel: String { t("Weekly pool", "每周共享额度", "每週共用額度", "週間共有枠", "주간 공유 한도", "Wochenpool") }
    static var grokDayLabel: String { t("Daily pool", "每日额度池", "每日額度池", "日次利用枠", "일간 사용량 풀", "Tagespool") }
    static var grokPoolLabel: String { t("Usage pool (period unknown)", "使用额度（周期未知）", "使用額度（週期未知）", "利用枠（期間不明）", "사용량 풀(기간 미확인)", "Nutzungspool (Zeitraum unbekannt)") }
    static var cursorSourceLabel: String { t("Cursor source", "Cursor 旧来源", "Cursor 舊來源", "Cursor の旧ソース", "Cursor 기존 출처", "Cursor-Altquelle") }
    static var cursorSourceNote: String { t("Legacy Cursor readings. The Grok Bot reading is not verified against the direct Grok Build pool.", "旧 Cursor 来源读数。Grok Bot 与官方 Grok Build 额度是否同池尚未确认。", "舊 Cursor 來源讀數。Grok Bot 與官方 Grok Build 額度是否同池尚未確認。", "旧 Cursor ソースの測定値です。Grok Bot が直接取得した Grok Build 枠と同じかは未確認です。", "기존 Cursor 출처의 수치입니다. Grok Bot이 직접 조회한 Grok Build 한도와 같은 풀인지 확인되지 않았습니다.", "Alte Cursor-Messwerte. Ob Grok Bot zum direkt ermittelten Grok-Build-Pool gehört, ist unbestätigt.") }
    static var grokOndemandLabel: String { t("On-demand", "按需", "按需", "オンデマンド", "온디맨드", "On-Demand") }

    /// Primary Grok Build window label, driven by `period_type` from the billing API.
    static func grokPrimaryLabel(periodType: String?) -> String {
        switch periodType {
        case "weekly": return grokWeekLabel
        case "daily": return grokDayLabel
        case "monthly": return grokMonthLabel
        default: return grokPoolLabel
        }
    }

    /// Product-share row. Known billing ids use the same names as the dashboard;
    /// anything else falls back to the server label.
    static func grokProductLabel(product: String, fallback: String?) -> String {
        switch product {
        case "GrokBuild": return t("Grok Build", "Grok Build", "Grok Build", "Grok Build", "Grok Build", "Grok Build")
        case "GrokBot": return cursorGrokBotLabel
        case "GrokChat": return t("Chat", "聊天", "聊天", "チャット", "채팅", "Chat")
        case "GrokImagine": return t("Imagine", "Imagine", "Imagine", "Imagine", "Imagine", "Imagine")
        case "GrokVoice": return t("Voice", "语音", "語音", "ボイス", "음성", "Voice")
        case "Cursor": return t("Cursor", "Cursor", "Cursor", "Cursor", "Cursor", "Cursor")
        default:
            let trimmed = fallback?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return trimmed.isEmpty ? product : trimmed
        }
    }

    /// Shown under the product legend in Remaining mode. The shares are points
    /// of the amount used, so they do not add up to the remaining headline.
    static var grokSharesAreUsed: String {
        t("Product values are used points of the same pool, not separate quotas.", "产品明细是同一额度池的已用百分点，不是独立额度。", "產品明細是同一額度池的已用百分點，不是獨立額度。", "製品別の値は同じ利用枠の使用済み割合（ポイント）で、個別の上限ではありません。", "제품별 수치는 같은 한도에서 사용한 퍼센트 포인트이며 별도 한도가 아닙니다.", "Produktwerte sind verbrauchte Prozentpunkte desselben Pools und keine getrennten Kontingente.")
    }
    static var limitResetNow: String { t("now", "现在", "現在", "今", "지금", "jetzt") }
    static func kimiParallelLabel(_ count: Int) -> String {
        t("Parallel: \(count)", "并发：\(count)", "併發：\(count)", "並列：\(count)", "병렬: \(count)", "Parallel: \(count)")
    }
    // MARK: DeepSeek balance card (pay-as-you-go, no quota windows — #960)
    static func deepseekBalanceLabel(_ currency: String) -> String {
        t("Balance (\(currency))", "余额（\(currency)）", "餘額（\(currency)）", "残高（\(currency)）", "잔액 (\(currency))", "Guthaben (\(currency))")
    }
    static func deepseekGrantedDetail(_ amount: String) -> String {
        t("incl. grant \(amount)", "含赠款 \(amount)", "含贈款 \(amount)", "付与クレジット込 \(amount)", "증정 크레딧 포함 \(amount)", "inkl. Zuschuss \(amount)")
    }
    static var deepseekUnavailable: String {
        t(
            "DeepSeek reports this account as unavailable — the balance may be exhausted or the account under review.",
            "DeepSeek 报告该账号暂不可用——余额可能已耗尽或账号受限。",
            "DeepSeek 回報該帳號暫不可用——餘額可能已耗盡或帳號受限。",
            "DeepSeek がこのアカウントを利用不可と報告しています。残高を使い切ったか、アカウントが審査中の可能性があります。",
            "DeepSeek에서 이 계정을 사용할 수 없다고 보고했습니다. 잔액이 소진되었거나 계정이 심사 중일 수 있습니다.",
            "DeepSeek meldet dieses Konto als nicht verfügbar – das Guthaben ist möglicherweise aufgebraucht oder das Konto wird geprüft."
        )
    }
    static var codexResetBankSectionTitle: String {
        t("Resets", "重置权益", "重置權益", "リセット", "리셋", "Zurücksetzungen")
    }
    static var zcodeResetBankSectionTitle: String {
        t("Quota resets", "额度重置", "額度重設", "使用枠のリセット", "한도 초기화", "Kontingent-Zurücksetzungen")
    }
    static func zcodeResetBankCount(_ count: Int) -> String {
        t("\(count) available", "\(count) 次可用", "\(count) 次可用", "\(count) 回利用可能", "\(count)회 사용 가능", "\(count) verfügbar")
    }
    static func zcodeResetBankEarliest(_ time: String) -> String {
        t("Earliest expiry: \(time)", "最早 \(time) 到期", "最早 \(time) 到期", "最も早い有効期限: \(time)", "가장 빠른 만료: \(time)", "Frühester Ablauf: \(time)")
    }
    static var zcodeStartGrantsTitle: String {
        t("Start Plan", "Start 套餐", "Start 方案", "Start プラン", "Start 플랜", "Start-Tarif")
    }
    static func zcodeGrantAmount(remaining: String, total: String) -> String {
        t(
            "\(remaining) / \(total) tokens remaining",
            "剩余 \(remaining) / \(total) Token",
            "剩餘 \(remaining) / \(total) Token",
            "残り \(remaining) / \(total) トークン",
            "남은 토큰 \(remaining) / \(total)",
            "\(remaining) / \(total) Token übrig"
        )
    }
    static func codexResetBankLabel(_ index: Int) -> String {
        t("Reset \(index)", "重置 \(index)", "重置 \(index)", "リセット \(index)", "리셋 \(index)", "Zurücksetzung \(index)")
    }
    static func codexResetBankPassiveStatus(_ resetCredits: CodexLimits.ResetCredits?) -> String? {
        guard let resetCredits else { return nil }
        let availableCredits = resetCredits.credits.filter { $0.status == "available" }
        let displayCount = resetCredits.availableCount ?? (availableCredits.isEmpty ? nil : availableCredits.count)
        guard let displayCount, displayCount > 0 else { return nil }
        return codexResetBankCountOnly(displayCount)
    }
    static func codexResetBankCountOnly(_ count: Int) -> String {
        t(
            "Reset Bank: \(count) · expiry unavailable",
            "重置权益：\(count) 次 · 过期时间不可用",
            "重置權益：\(count) 次 · 過期時間不可用",
            "リセット：\(count) 件 · 期限不明",
            "리셋: \(count)회 · 만료일 없음",
            "Zurücksetzungsbank: \(count) · Ablaufdatum nicht verfügbar"
        )
    }
    static func codexResetBankExpiryDateTime(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: loc)
        formatter.setLocalizedDateFormatFromTemplate("MdHm")
        return formatter.string(from: date)
    }
    /// Exact local reset instant appended to an explain-popover window line,
    /// e.g. "Resets 7/6 18:00". Reuses the MdHm locale-aware formatter.
    static func limitResetsAt(_ date: Date) -> String {
        let time = codexResetBankExpiryDateTime(date)
        return t("Resets \(time)", "重置于 \(time)", "重置於 \(time)", "\(time) にリセット", "\(time)에 초기화", "Zurücksetzung \(time)")
    }
    /// How long ago a limits snapshot was last fetched, e.g. "Updated 2h ago" or
    /// "Updated just now". Shown in the provider info popover; rendered amber when
    /// the data is a stale fallback (a 429 cool-down suppressed the live refresh).
    static func limitsUpdatedRelative(secondsAgo seconds: TimeInterval) -> String {
        if seconds < 60 {
            return t("Updated just now", "刚刚更新", "剛剛更新", "たった今更新", "방금 업데이트됨", "Gerade eben aktualisiert")
        }
        let hours = Int(seconds) / 3600
        let rel: String
        if hours >= 24 {
            rel = "\(hours / 24)d"
        } else if hours > 0 {
            rel = "\(hours)h"
        } else {
            rel = "\(Int(seconds) / 60)m"
        }
        return t("Updated \(rel) ago", "\(rel)前更新", "\(rel)前更新", "\(rel)前に更新", "\(rel) 전 업데이트됨", "Vor \(rel) aktualisiert")
    }
    /// VoiceOver label for the amber stale-data badge on a provider row (the glyph
    /// alone would be read as its raw SF Symbol name).
    static var limitsStaleAccessibility: String {
        t("Data is stale", "数据已过期", "資料已過期", "データが古くなっています", "데이터가 오래되었습니다", "Daten sind veraltet")
    }
    /// When a rate-limited panel will next attempt a refresh, e.g. "Retrying 7/7 11:11".
    /// Shown beneath the updated line while a 429 cool-down is pending.
    static func limitsRetryingAt(_ date: Date) -> String {
        let time = codexResetBankExpiryDateTime(date)
        return t("Retrying \(time)", "将于 \(time) 重试", "將於 \(time) 重試", "\(time) に再試行", "\(time)에 재시도", "Erneuter Versuch \(time)")
    }
    /// Hover tooltip for one reset-bank row: expiry instant + whole days left.
    static func resetCreditExpiryDetail(expiry: String, daysLeft: Int) -> String {
        if daysLeft <= 0 {
            return t("Expires \(expiry) · today", "过期时间 \(expiry) · 今天", "過期時間 \(expiry) · 今天", "期限 \(expiry) · 今日", "만료 \(expiry) · 오늘", "Läuft \(expiry) ab · heute")
        }
        return t("Expires \(expiry) · \(daysLeft)d left", "过期时间 \(expiry) · 剩 \(daysLeft) 天", "過期時間 \(expiry) · 剩 \(daysLeft) 天", "期限 \(expiry) · 残り \(daysLeft) 日", "만료 \(expiry) · \(daysLeft)일 남음", "Läuft \(expiry) ab · noch \(daysLeft) T.")
    }
    static func resetCreditAccessibility(label: String, expiry: String) -> String {
        t(
            "Reset credit \(label), expires \(expiry)",
            "重置权益 \(label)，过期时间 \(expiry)",
            "重置權益 \(label)，過期時間 \(expiry)",
            "リセットクレジット \(label)、期限 \(expiry)",
            "리셋 크레딧 \(label), 만료 \(expiry)",
            "Zurücksetzungsguthaben \(label), läuft \(expiry) ab"
        )
    }

    static var periodDayLabel: String { t("Day", "日", "日", "日", "일", "Tag") }
    static var periodWeekLabel: String { t("Week", "周", "周", "週", "주", "Woche") }
    static var periodMonthLabel: String { t("Month", "月", "月", "月", "월", "Monat") }
    static var periodTotalLabel: String { t("Total", "总计", "總計", "合計", "합계", "Gesamt") }

    static func topModelAccessibility(name: String, source: String, tokens: String, percent: String) -> String {
        t(
            "\(name), \(source), \(tokens) tokens, \(percent) percent",
            "\(name)，\(source)，\(tokens) tokens，\(percent)",
            "\(name)，\(source)，\(tokens) tokens，\(percent)",
            "\(name)、\(source)、\(tokens) tokens、\(percent)",
            "\(name), \(source), \(tokens) tokens, \(percent)",
            "\(name), \(source), \(tokens) Token, \(percent) Prozent"
        )
    }
    static var syncingUsageData: String { t("Syncing usage data…", "正在同步使用数据…", "正在同步使用資料…", "使用データを同期中…", "사용 데이터 동기화 중…", "Nutzungsdaten werden synchronisiert…") }
    static var syncingFirstLaunchHint: String { t("First launch may take a moment", "首次启动可能需要一点时间", "首次啟動可能需要一點時間", "初回起動は少し時間がかかる場合があります", "첫 실행은 잠시 시간이 걸릴 수 있습니다", "Der erste Start kann einen Moment dauern") }
    /// Shown in the Activity header while the cross-device read is failing and
    /// the popover has nothing but this machine's data to fall back on.
    static var activityThisMacOnly: String { t("This Mac only · reconnecting", "仅本机 · 重连中", "僅本機 · 重新連線中", "このMacのみ · 再接続中", "이 Mac만 · 재연결 중", "Nur dieser Mac · Verbindung wird wiederhergestellt") }
    static var limitsDisplayTitle: String { t("Limit Display", "限额显示", "限額顯示", "上限の表示", "한도 표시", "Limit-Anzeige") }
    static var toastOnResetLabel: String { t("Toast on limits reset", "额度重置时显示提示", "額度重置時顯示提示", "リセット時に通知を表示", "한도 초기화 시 알림 표시", "Hinweis beim Limit-Reset") }
    static var confettiOnResetLabel: String { t("Confetti on limits reset", "额度重置时撒花", "額度重置時撒花", "リセット時に紙吹雪", "한도 초기화 시 색종이", "Konfetti beim Limit-Reset") }
    static var showSubscriptionsLabel: String { t("Show subscriptions", "显示订阅", "顯示訂閱", "サブスクを表示", "구독 표시", "Abonnements anzeigen") }
    static var showSubscriptionsHint: String { t("Show renewal progress alongside limits", "在限额旁显示订阅续费进度", "在限額旁顯示訂閱續費進度", "上限と並べて更新の進捗を表示", "한도 옆에 구독 갱신 진행률 표시", "Verlängerungsfortschritt neben den Limits anzeigen") }
    static var subscriptionLabel: String { t("Subscription", "订阅", "訂閱", "サブスク", "구독", "Abonnement") }
    static var subscriptionExpired: String { t("Expired", "已过期", "已過期", "期限切れ", "만료됨", "Abgelaufen") }
    static var subscriptionAutoRenewBadge: String { t("Auto-renew", "自动续费", "自動續費", "自動更新", "자동 갱신", "Automatisch verlängern") }
    static var subscriptionStopsBadge: String { t("Stops at expiry", "到期停止", "到期停止", "期限で停止", "만료 시 중지", "Endet mit Ablauf") }
    /// Toast shown with the celebration firework. `provider` is a display name (e.g. "Claude");
    /// `window` names the specific window that rolled over (e.g. "5h", "Gemini 5h"); nil = generic.
    static func limitResetCelebration(provider: String?, window: String? = nil) -> String {
        guard let provider else {
            return t("Limit reset 🎉", "额度已重置 🎉", "額度已重置 🎉", "上限がリセット 🎉", "한도 초기화 🎉", "Limit zurückgesetzt 🎉")
        }
        let subject = window.map { "\(provider) \($0)" } ?? provider
        return t("\(subject) limit reset 🎉", "\(subject) 额度已重置 🎉", "\(subject) 額度已重置 🎉", "\(subject) の上限がリセット 🎉", "\(subject) 한도 초기화 🎉", "\(subject) Limit zurückgesetzt 🎉")
    }
    static var limitDisplayModeLabel: String { t("Usage", "用量", "用量", "使用量", "사용량", "Nutzung") }
    static var limitDisplayModeUsed: String { t("Used", "已用", "已用", "使用済み", "사용됨", "Verbraucht") }
    static var limitDisplayModeRemaining: String { t("Remaining", "剩余", "剩餘", "残り", "남음", "Verbleibend") }
    static var limitSuffixUsed: String { t("used", "已用", "已用", "使用済み", "사용됨", "verbraucht") }
    static var limitSuffixRemaining: String { t("remaining", "剩余", "剩餘", "残り", "남음", "verbleibend") }
    // Compact desktop-pet statuses. The full Limits surface keeps the exact
    // percentage; the floating bubble uses a human state so it reads like a
    // conversation rather than a raw monitor.
    static var petLimitAtLimit: String { t("at limit", "已达上限", "已達上限", "上限到達", "한도 도달", "am Limit") }
    static var petLimitNearLimit: String { t("near limit", "接近上限", "接近上限", "上限間近", "한도 임박", "nahe am Limit") }
    static var petLimitSourceReading: String { t("source reading", "来源读数", "來源讀數", "参考値", "출처 수치", "Quellenwert") }
    static var petLimitWatch: String { t("watch", "注意", "注意", "注意", "주의", "beobachten") }
    static var petLimitAvailable: String { t("available", "充足", "充足", "余裕あり", "여유 있음", "verfügbar") }
    static var petLimitDepleted: String { t("depleted", "已用尽", "已用盡", "使い切り", "소진됨", "aufgebraucht") }
    static var petLimitLow: String { t("low", "余量偏低", "餘量偏低", "残りわずか", "얼마 안 남음", "knapp") }
    static var petLimitSomeLeft: String { t("some left", "还有余量", "還有餘量", "残りあり", "남아 있음", "noch etwas übrig") }
    static func petLimitReset(_ value: String) -> String {
        t("in \(value)", "\(value)后重置", "\(value)後重置", "\(value)でリセット", "\(value) 후 초기화", "in \(value)")
    }
    static func petCostToday(_ cost: String) -> String {
        t("\(cost) today", "今日 \(cost)", "今日 \(cost)", "今日 \(cost)", "오늘 \(cost)", "\(cost) heute")
    }


    static var menuSyncNow: String { t("Sync Now", "立即同步", "立即同步", "今すぐ同期", "지금 동기화", "Jetzt synchronisieren") }
    static var menuCheckForUpdates: String { t("Check for Updates…", "检查更新…", "檢查更新…", "アップデートを確認…", "업데이트 확인…", "Nach Aktualisierungen suchen…") }

    static var menuAbout: String { t("About TT-Plus", "关于 TT-Plus", "關於 TT-Plus", "TT-Plus について", "TT-Plus 정보", "Über TT-Plus") }

    static var menuHelp: String { t("TT-Plus Help", "TT-Plus 帮助", "TT-Plus 說明", "TT-Plus ヘルプ", "TT-Plus 도움말", "TT-Plus-Hilfe") }
    static var menuLaunchAtLogin: String { t("Launch at Login", "登录时启动", "登入時啟動", "ログイン時に起動", "로그인 시 실행", "Beim Anmelden starten") }
    static var menuStarOnGitHub: String { t("★ Star TT-Plus on GitHub", "★ 给 TT-Plus 标星", "★ 在 GitHub 上標星", "★ GitHub でスターを付ける", "★ GitHub에서 스타하기", "★ TT-Plus auf GitHub mit Stern markieren") }
    static var menuShowStats: String { t("Show Numeric Values", "显示数值", "顯示數值", "数値の表示", "수치 표시", "Numerische Werte anzeigen") }
    static var menuDisplayMetrics: String { t("Display Metrics", "显示指标", "顯示指標", "表示メトリクス", "표시 메트릭", "Angezeigte Metriken") }
    static var menuDynamicIslandCompactMode: String { t("Compact Mode (Ring)", "紧凑模式（圆环）", "緊湊模式（圓環）", "コンパクトモード（リング）", "컴팩트 모드(링)", "Kompaktmodus (Ring)") }
    static var menuRingShowsRemaining: String { t("Show Remaining", "显示剩余量", "顯示剩餘量", "残りを表示", "남은 양 표시", "Verbleibendes anzeigen") }
    static var menuPrimarySlot: String { t("Primary", "主指标", "主指標", "プライマリ", "기본", "Primär") }
    static var menuSecondarySlot: String { t("Secondary", "副指标", "副指標", "セカンダリ", "보조", "Sekundär") }
    static var menuSlotNone: String { t("None", "不显示", "不顯示", "表示しない", "표시 안 함", "Keine") }
    static var alertHideIconTitle: String { t("Hide the menu bar icon?", "隐藏菜单栏图标？", "隱藏選單列圖示？", "メニューバーアイコンを隠しますか？", "메뉴바 아이콘을 숨길까요?", "Menüleisten-Symbol ausblenden?") }
    static var alertHideIconMessage: String { t("The Dynamic Island is now showing your stats. You can hide the menu bar icon to save space — the island's gear button and right-click menu keep everything reachable.", "灵动岛已经在展示你的统计数据。可以隐藏菜单栏图标以节省空间——通过灵动岛的齿轮按钮或右键菜单仍可访问全部功能。", "靈動島已經在展示你的統計資料。可以隱藏選單列圖示以節省空間——透過靈動島的齒輪按鈕或右鍵選單仍可存取全部功能。", "ダイナミックアイランドが統計を表示しています。メニューバーアイコンを非表示にしてスペースを節約できます。アイランドのギアボタンや右クリックメニューからすべての機能にアクセスできます。", "다이나믹 아일랜드가 통계를 표시하고 있습니다. 메뉴바 아이콘을 숨겨 공간을 절약할 수 있으며, 아일랜드의 기어 버튼과 우클릭 메뉴로 모든 기능에 접근할 수 있습니다.", "Die Dynamic Island zeigt jetzt deine Statistiken. Du kannst das Menüleisten-Symbol ausblenden, um Platz zu sparen – über die Zahnrad-Schaltfläche und das Kontextmenü der Island bleibt alles erreichbar.") }
    static var alertHideIconConfirm: String { t("Hide Icon", "隐藏图标", "隱藏圖示", "アイコンを隠す", "아이콘 숨기기", "Symbol ausblenden") }
    static var alertHideIconKeep: String { t("Keep Both", "两者都保留", "兩者都保留", "両方表示する", "둘 다 유지", "Beide behalten") }
    static var starButton: String { t("Star", "标星", "標星", "スター", "스타", "Stern") }
    static var openTokenTrackerWebsite: String { t("Open TT-Plus website", "打开 TT-Plus 官网", "開啟 TT-Plus 官網", "TT-Plus のサイトを開く", "TT-Plus 웹사이트 열기", "TT-Plus-Website öffnen") }
    static var menuMenuBarIcon: String { t("Menu Bar Icon", "菜单栏图标", "選單欄圖示", "メニューバーアイコン", "메뉴 막대 아이콘", "Menüleisten-Symbol") }
    static var iconStyleCat: String { t("Cat", "小猫", "小貓", "ネコ", "고양이", "Katze") }
    static var iconStyleMyPet: String { t("My Pet", "我的宠物", "我的寵物", "マイペット", "내 펫", "Mein Haustier") }
    static var iconStyleStatic: String { t("Static", "静态", "靜態", "静的", "정적", "Statisch") }
    static var menuDesktopPet: String { t("Desktop Pet", "桌面宠物", "桌面寵物", "デスクトップペット", "데스크톱 펫", "Desktop-Haustier") }
    // B3c: the floating quota surface — label reuses the dashboard's
    // pet.controls.quota copy so the menu item and the pet-page row read the same.
    static var menuQuotaWindow: String { t("Desktop quota widget", "桌面限额浮窗", "桌面限額浮窗", "デスクトップ使用量ウィジェット", "데스크톱 사용량 위젯", "Desktop-Kontingent-Widget") }
    static var menuHidePet: String { t("Hide Pet", "隐藏桌宠", "隱藏桌寵", "ペットを隠す", "펫 숨기기", "Haustier ausblenden") }
    static var menuPetSize: String { t("Pet Size", "桌宠大小", "桌寵大小", "ペットのサイズ", "펫 크기", "Haustiergröße") }
    static var menuPetCharacter: String { t("Pet Character", "宠物形象", "寵物形象", "ペットのキャラクター", "펫 캐릭터", "Haustier-Charakter") }
    static var petCharacterClawd: String { "Clawd" }
    static var petCharacterBot: String { "Bot" }
    static var petCharacterSprout: String { "Sprout" }
    static var petCharacterByte: String { "Byte" }
    static var petCharacterEmber: String { "Ember" }
    // TT-Plus fork characters. Names follow dashboard pet.character.* copy:
    // Chinese keeps the original characters, the other four locales use the Latin name.
    static var petCharacterGengxu: String { t("Gengxu", "庚戌", "庚戌", "Gengxu", "Gengxu", "Gengxu") }
    static var petCharacterYeacat: String { t("YeaCat", "猫也", "貓也", "YeaCat", "YeaCat", "YeaCat") }
    static var petSizeSmall: String { t("Small", "小", "小", "小", "작게", "Klein") }
    static var petSizeMedium: String { t("Medium", "中", "中", "中", "보통", "Mittel") }
    static var petSizeLarge: String { t("Large", "大", "大", "大", "크게", "Groß") }
    static var menuSettings: String { t("Settings", "设置", "設定", "設定", "설정", "Einstellungen") }

    // MARK: Pages menu (B2b) — one entry per fork dashboard page.
    // Labels mirror the dashboard sidebar copy (content/i18n *\/core.json +
    // dashboard.json nav.* keys) so the native menu and the web sidebar name the
    // same page the same way; ja/ko/de fill the two keys the dashboard never
    // translated (nav.global_models, nav.perks).
    static var menuPages: String { t("Pages", "页面", "頁面", "ページ", "페이지", "Seiten") }
    static var pageUsage: String { t("Usage", "用量", "用量", "使用状況", "토큰", "Nutzung") }
    static var pageSessions: String { t("Sessions", "会话", "工作階段", "セッション", "세션", "Sitzungen") }
    static var pageLimits: String { t("Limits", "限额", "限額", "制限", "한도", "Limits") }
    static var pageLeaderboard: String { t("Leaderboard", "排行榜", "排行榜", "リーダーボード", "리더보드", "Leaderboard") }
    static var pageGlobalModels: String { t("Global Models", "全球模型榜", "全球模型榜", "グローバルモデル", "글로벌 모델", "Globale Modelle") }
    static var pageAchievements: String { t("Achievements", "成就", "成就", "実績", "업적", "Erfolge") }
    static var pageWidgets: String { t("Menu Bar & Widgets", "菜单栏与小组件", "選單欄與小元件", "メニューバーとウィジェット", "메뉴 막대 & 위젯", "Menüleiste & Widgets") }
    static var pageDesktopPet: String { t("Desktop Pet", "桌面宠物", "桌面寵物", "デスクトップペット", "데스크톱 펫", "Desktop-Tier") }
    static var pageSkills: String { t("Skills", "Skills", "Skills", "Skills", "Skills", "Skills") }
    static var pageIpCheck: String { t("Claude IP Check", "Claude IP 检查", "Claude IP 檢查", "Claude IP チェック", "Claude IP 확인", "Claude IP-Check") }
    static var pagePerks: String { t("Perks", "福利指南", "福利指南", "特典", "혜택", "Vorteile") }
    static var pageServiceStatus: String { t("Service Status", "服务状态", "服務狀態", "サービス状況", "서비스 상태", "Service-Status") }
    // Status-bar inline label (Tokens / Cost) always stays English — it sits
    // next to the menu bar number and should not swap with system language.
    static var menuTokenLabel: String { "Tokens" }
    static var menuCostLabel: String { "Cost" }
    static var tokensUnit: String { t("tokens", "tokens", "tokens", "tokens", "tokens", "Token") }
    static var heatmapLegendLess: String { t("Less", "少", "少", "少ない", "적음", "Weniger") }
    static var heatmapLegendMore: String { t("More", "多", "多", "多い", "많음", "Mehr") }
    static var trendAccessibilityLabel: String { t("Token usage trend chart", "Token 使用趋势图", "Token 使用趨勢圖", "トークン使用量トレンドグラフ", "토큰 사용량 추세 차트", "Token-Nutzungstrenddiagramm") }
    static var syncUsageData: String { t("Sync usage data", "同步使用数据", "同步使用資料", "使用データを同期", "사용 데이터 동기화", "Nutzungsdaten synchronisieren") }
    // The macOS widget gallery lists the extension under its bundle display
    // name ("TokenTracker Widgets"), so the search term must be "TokenTracker" —
    // searching "TT-Plus" finds nothing (adversarial review P1, 2026-11-12).
    static var addWidgetsTitle: String { t("Add TokenTracker widgets", "添加 TokenTracker 小组件", "新增 TokenTracker 小元件", "TokenTracker ウィジェットを追加", "TokenTracker 위젯 추가", "TokenTracker-Widgets hinzufügen") }
    static var addWidgetsMessage: String {
        t(
            "Right-click an empty area of your desktop, choose \"Edit Widgets\", then search for \"TokenTracker\" in the gallery.",
            "右键点击桌面空白处，选择“编辑小组件”，然后在小组件库中搜索“TokenTracker”。",
            "右鍵點選桌面空白處，選擇“編輯小元件”，然後在小元件庫中搜索“TokenTracker”。",
            "デスクトップの空いている場所を右クリックし、「ウィジェットを編集」を選択して、ギャラリーで「TokenTracker」を検索してください。",
            "바탕화면의 빈 공간을 마우스 오른쪽 버튼으로 클릭하고 \"위젯 편집\"을 선택한 다음 갤러리에서 \"TokenTracker\"를 검색하세요.",
            "Klicke mit der rechten Maustaste auf eine leere Stelle des Schreibtischs, wähle „Widgets bearbeiten“ und suche dann in der Galerie nach „TokenTracker“."
        )
    }
    static var gotItButton: String { t("Got it", "知道了", "知道了", "了解", "확인", "Verstanden") }

    static var serverNotAvailableMessage: String {
        t(
            "TT-Plus server not available.\nPlease reinstall the app or install: npm install -g tokentracker-cli",
            "TT-Plus 服务不可用。\n请重新安装应用，或运行：npm install -g tokentracker-cli",
            "TT-Plus 服務不可用。\n請重新安裝應用，或執行：npm install -g tokentracker-cli",
            "TT-Plus サーバーを利用できません。\nアプリを再インストールするか、次を実行してください：npm install -g tokentracker-cli",
            "TT-Plus 서버를 사용할 수 없습니다.\n앱을 재설치하거나 다음을 설치하세요: npm install -g tokentracker-cli",
            "TT-Plus-Server nicht verfügbar.\nBitte installiere die App neu oder installiere: npm install -g tokentracker-cli"
        )
    }
    static func serverNotResponding(port: Int) -> String {
        t("Server started but not responding on port \(port).", "服务已启动，但端口 \(port) 无响应。", "服務已啟動，但埠 \(port) 無響應。", "サーバーは起動しましたが、ポート \(port) で応答がありません。", "서버가 시작되었지만 포트 \(port)에서 응답이 없습니다.", "Server gestartet, antwortet aber nicht auf Port \(port).")
    }
    static var serverExitedUnexpectedly: String { t("Server process exited unexpectedly.", "服务进程意外退出。", "服務程序意外退出。", "サーバープロセスが予期せず終了しました。", "서버 프로세스가 예기치 않게 종료되었습니다.", "Der Serverprozess wurde unerwartet beendet.") }
    static func embeddedServerLaunchFailed(_ error: String) -> String {
        t("Failed to launch embedded server: \(error)", "启动内置服务失败：\(error)", "啟動內建服務失敗：\(error)", "内蔵サーバーの起動に失敗しました：\(error)", "내장 서버 실행에 실패했습니다: \(error)", "Eingebetteter Server konnte nicht gestartet werden: \(error)")
    }
    static func serverLaunchFailed(_ error: String) -> String {
        t("Failed to launch server: \(error)", "启动服务失败：\(error)", "啟動服務失敗：\(error)", "サーバーの起動に失敗しました：\(error)", "서버 실행에 실패했습니다: \(error)", "Server konnte nicht gestartet werden: \(error)")
    }
    static var serverBecameUnreachable: String { t("Server became unreachable.", "服务已不可访问。", "服務已不可訪問。", "サーバーに接続できなくなりました。", "서버에 연결할 수 없게 되었습니다.", "Server ist nicht mehr erreichbar.") }

    static var dashboardLoadFailedTitle: String {
        t("Couldn't Load Dashboard", "无法加载仪表盘", "無法載入儀表盤", "ダッシュボードを読み込めませんでした", "대시보드를 불러오지 못했습니다", "Dashboard konnte nicht geladen werden")
    }
    static func dashboardLoadFailedReason(_ reason: String) -> String {
        t("Reason: \(reason)", "原因：\(reason)", "原因：\(reason)", "原因：\(reason)", "원인: \(reason)", "Grund: \(reason)")
    }
    static var dashboardLoadFailedProxyHint: String {
        t(
            "If a system proxy or VPN is running, add localhost and 127.0.0.1 to its bypass list, then retry.",
            "如果开启了系统代理或 VPN，请把 localhost 和 127.0.0.1 加入绕过列表后重试。",
            "如果開啟了系統代理或 VPN，請把 localhost 和 127.0.0.1 加入繞過清單後重試。",
            "システムプロキシや VPN を使用している場合は、localhost と 127.0.0.1 をバイパスリストに追加してから再試行してください。",
            "시스템 프록시나 VPN을 사용 중이라면 localhost와 127.0.0.1을 우회 목록에 추가한 뒤 다시 시도하세요.",
            "Wenn ein Systemproxy oder VPN läuft, füge localhost und 127.0.0.1 zur Ausnahmeliste hinzu und versuche es erneut."
        )
    }

    static var updateChecking: String { t("Checking for updates...", "正在检查更新...", "正在檢查更新...", "アップデートを確認中...", "업데이트 확인 중...", "Aktualisierungen werden gesucht...") }
    static func updateSkipped(target: String, current: String) -> String {
        t(
            "Auto-update skipped: \(target) reports as \(current). Reinstall manually.",
            "已跳过自动更新：\(target) 显示为 \(current)。请手动重新安装。",
            "已跳過自動更新：\(target) 顯示為 \(current)。請手動重新安裝。",
            "自動アップデートをスキップしました：\(target) は \(current) と表示されています。手動で再インストールしてください。",
            "자동 업데이트를 건너뜀: \(target)이(가) \(current)(으)로 표시됩니다. 수동으로 재설치하세요.",
            "Automatische Aktualisierung übersprungen: \(target) meldet sich als \(current). Bitte manuell neu installieren."
        )
    }
    static var upToDateTitle: String { t("You're Up to Date", "已是最新版本", "已是最新版本", "最新の状態です", "최신 버전입니다", "Du bist auf dem neuesten Stand") }
    static func upToDateMessage(_ version: String) -> String {
        t("Version \(version) is the latest version.", "\(version) 已是最新版本。", "\(version) 已是最新版本。", "バージョン \(version) は最新です。", "버전 \(version)이(가) 최신입니다.", "Version \(version) ist die neueste Version.")
    }
    static var updateCheckFailedTitle: String { t("Update Check Failed", "检查更新失败", "檢查更新失敗", "アップデートの確認に失敗", "업데이트 확인 실패", "Aktualisierungssuche fehlgeschlagen") }
    static var manualCheckHint: String { t("You can also check manually:", "你也可以手动检查：", "你也可以手動檢查：", "手動で確認することもできます：", "수동으로 확인할 수도 있습니다:", "Du kannst auch manuell nachsehen:") }
    static func newVersionTitle(_ version: String) -> String {
        t("New Version Available — \(version)", "发现新版本 — \(version)", "發現新版本 — \(version)", "新しいバージョンがあります — \(version)", "새 버전 사용 가능 — \(version)", "Neue Version verfügbar — \(version)")
    }
    static var downloadInstallButton: String { t("Download & Install", "下载并安装", "下載並安裝", "ダウンロードしてインストール", "다운로드 및 설치", "Herunterladen & installieren") }
    static var viewOnGitHubButton: String { t("View on GitHub", "在 GitHub 查看", "在 GitHub 檢視", "GitHub で見る", "GitHub에서 보기", "Auf GitHub ansehen") }
    static var laterButton: String { t("Later", "稍后", "稍後", "後で", "나중에", "Später") }
    static func updateCurrentLine(current: String, target: String) -> String {
        t(
            "Version \(target) is available. You have \(current).",
            "新版本 \(target) 可供更新，当前版本为 \(current)。",
            "新版本 \(target) 可供更新，目前版本為 \(current)。",
            "バージョン \(target) が利用可能です。現在のバージョンは \(current) です。",
            "버전 \(target)을(를) 사용할 수 있습니다. 현재 버전은 \(current)입니다.",
            "Version \(target) ist verfügbar. Du hast \(current)."
        )
    }
    static func updateSize(_ size: String) -> String { t("Size: \(size) MB", "大小：\(size) MB", "大小：\(size) MB", "サイズ：\(size) MB", "크기: \(size) MB", "Größe: \(size) MB") }
    static var downloadFailedTitle: String { t("Download Failed", "下载失败", "下載失敗", "ダウンロードに失敗", "다운로드 실패", "Download fehlgeschlagen") }
    static var invalidDownloadURL: String {
        t("Invalid download URL.\n\nYou can download manually from the Releases page.", "下载 URL 无效。\n\n你可以从 Releases 页面手动下载。", "下載 URL 無效。\n\n你可以從 Releases 頁面手動下載。", "ダウンロード URL が無効です。\n\nReleases ページから手動でダウンロードできます。", "다운로드 URL이 잘못되었습니다.\n\nReleases 페이지에서 수동으로 다운로드할 수 있습니다.", "Ungültige Download-URL.\n\nDu kannst manuell von der Releases-Seite herunterladen.")
    }
    static var manualDownloadHint: String {
        t("You can download manually from the Releases page.", "你可以从 Releases 页面手动下载。", "你可以從 Releases 頁面手動下載。", "Releases ページから手動でダウンロードできます。", "Releases 페이지에서 수동으로 다운로드할 수 있습니다.", "Du kannst manuell von der Releases-Seite herunterladen.")
    }
    static var downloadingUnknown: String { t("Downloading…", "正在下载…", "正在下載…", "ダウンロード中…", "다운로드 중…", "Wird heruntergeladen…") }
    static func downloadingPercent(_ pct: Int) -> String { t("Downloading \(pct)%...", "正在下载 \(pct)%...", "正在下載 \(pct)%...", "ダウンロード中 \(pct)%...", "다운로드 중 \(pct)%...", "Wird heruntergeladen: \(pct)%...") }
    static func downloadingProgress(pct: Int, receivedMB: String, totalMB: String) -> String {
        t("Downloading \(pct)% (\(receivedMB)/\(totalMB) MB)", "正在下载 \(pct)%（\(receivedMB)/\(totalMB) MB）", "正在下載 \(pct)%（\(receivedMB)/\(totalMB) MB）", "ダウンロード中 \(pct)%（\(receivedMB)/\(totalMB) MB）", "다운로드 중 \(pct)% (\(receivedMB)/\(totalMB) MB)", "Wird heruntergeladen: \(pct)% (\(receivedMB)/\(totalMB) MB)")
    }
    static func updateProgressTitle(_ version: String) -> String {
        t("Updating to \(version)…", "正在更新到 \(version)…", "正在更新到 \(version)…", "\(version) にアップデート中…", "\(version)(으)로 업데이트 중…", "Aktualisierung auf \(version)…")
    }
    static var installing: String { t("Installing...", "正在安装...", "正在安裝...", "インストール中...", "설치 중...", "Wird installiert...") }
    static var restarting: String { t("Restarting...", "正在重启...", "正在重啟...", "再起動中...", "재시작 중...", "Wird neu gestartet...") }
    static var installationFailedTitle: String { t("Installation Failed", "安装失败", "安裝失敗", "インストールに失敗", "설치 실패", "Installation fehlgeschlagen") }
    static var manualInstallHint: String {
        t("Please drag TT-Plus into Applications manually.", "请手动将 TT-Plus 拖入“应用程序”。", "請手動將 TT-Plus 拖入“應用程式”。", "TT-Plus を手動で「アプリケーション」にドラッグしてください。", "TT-Plus를 수동으로 응용 프로그램 폴더로 드래그하세요.", "Bitte ziehe TT-Plus manuell in den Ordner „Programme“.")
    }
    static var updateCompleteTitle: String { t("Update Complete", "更新完成", "更新完成", "アップデート完了", "업데이트 완료", "Aktualisierung abgeschlossen") }
    static var updateCompleteMessage: String {
        t("New version installed to /Applications. Please restart manually.", "新版本已安装到 /Applications。请手动重启。", "新版本已安裝到 /Applications。請手動重啟。", "新しいバージョンを /Applications にインストールしました。手動で再起動してください。", "새 버전을 /Applications에 설치했습니다. 수동으로 재시작하세요.", "Neue Version in /Applications installiert. Bitte manuell neu starten.")
    }
    static var openReleasesPageButton: String { t("Open Releases Page", "打开 Releases 页面", "開啟 Releases 頁面", "Releases ページを開く", "Releases 페이지 열기", "Releases-Seite öffnen") }
    static var okButton: String { t("OK", "好", "好", "OK", "확인", "OK") }
    static func networkRequestFailed(code: Int) -> String {
        t("Network request failed (HTTP \(code)). Check your connection or proxy settings.", "网络请求失败（HTTP \(code)）。请检查网络连接或代理设置。", "網路請求失敗（HTTP \(code)）。請檢查網路連線或代理設定。", "ネットワークリクエストに失敗しました（HTTP \(code)）。接続またはプロキシ設定を確認してください。", "네트워크 요청에 실패했습니다 (HTTP \(code)). 연결 또는 프록시 설정을 확인하세요.", "Netzwerkanfrage fehlgeschlagen (HTTP \(code)). Prüfe deine Verbindung oder Proxy-Einstellungen.")
    }
    static var emptyServerResponse: String { t("Server returned an empty response.", "服务器返回了空响应。", "伺服器返回了空響應。", "サーバーが空の応答を返しました。", "서버가 빈 응답을 반환했습니다.", "Der Server hat eine leere Antwort zurückgegeben.") }
    static var fileDownloadFailed: String { t("File download failed. This may be a network issue.", "文件下载失败，可能是网络问题。", "檔案下載失敗，可能是網路問題。", "ファイルのダウンロードに失敗しました。ネットワークの問題の可能性があります。", "파일 다운로드에 실패했습니다. 네트워크 문제일 수 있습니다.", "Dateidownload fehlgeschlagen. Möglicherweise liegt ein Netzwerkproblem vor.") }
    static func installFailed(_ reason: String) -> String { t("Installation failed: \(reason)", "安装失败：\(reason)", "安裝失敗：\(reason)", "インストールに失敗しました：\(reason)", "설치에 실패했습니다: \(reason)", "Installation fehlgeschlagen: \(reason)") }
    static var noReleaseAvailable: String { t("No release available.", "暂无可用发布版本。", "暫無可用釋出版本。", "利用可能なリリースがありません。", "사용 가능한 릴리스가 없습니다.", "Keine Version verfügbar.") }
    static var updateRateLimitedStatus: String {
        t("GitHub API rate limited. Try again later.", "GitHub API 已限流，请稍后重试。", "GitHub API 已限流，請稍後重試。", "GitHub API がレート制限中のため、しばらくしてから再試行してください。", "GitHub API 사용량이 제한되었습니다. 잠시 후 다시 시도하세요.", "GitHub-API-Limit erreicht. Versuche es später erneut.")
    }
    static func updateRateLimitedRetryAt(_ time: String) -> String {
        t("GitHub API can be retried after: \(time)", "GitHub 接口可重试时间：\(time)", "GitHub 介面可重試時間：\(time)", "GitHub API の再試行可能日時：\(time)", "GitHub API 재시도 가능 시간: \(time)", "GitHub-API wieder verfügbar ab: \(time)")
    }
    static var updateUnexpectedRedirect: String {
        t("The update server returned an unexpected redirect.", "更新服务器返回了意外的跳转。", "更新伺服器回傳了意外的跳轉。", "アップデートサーバーが予期しないリダイレクトを返しました。", "업데이트 서버가 예상치 못한 리디렉션을 반환했습니다.", "Der Update-Server hat eine unerwartete Weiterleitung zurückgegeben.")
    }
    static var updateAssetSizeUnavailable: String {
        t("The update file size is unavailable.", "无法获取更新文件大小。", "無法取得更新檔案大小。", "更新ファイルのサイズを取得できません。", "업데이트 파일 크기를 가져올 수 없습니다.", "Die Größe der Update-Datei ist nicht verfügbar.")
    }

    static func minutesAgo(_ n: Int) -> String { t("\(n)m ago", "\(n) 分钟前", "\(n) 分鐘前", "\(n)分前", "\(n)분 전", "vor \(n) Min.") }
    static func hoursAgo(_ n: Int) -> String { t("\(n)h ago", "\(n) 小时前", "\(n) 小時前", "\(n)時間前", "\(n)시간 전", "vor \(n) Std.") }
    static func daysAgo(_ n: Int) -> String { t("\(n)d ago", "\(n) 天前", "\(n) 天前", "\(n)日前", "\(n)일 전", "vor \(n) T.") }
    static func activeDays(_ n: Int) -> String { t("\(n) active days", "\(n) 个活跃日", "\(n) 個活躍日", "\(n) アクティブ日", "활동일 \(n)일", "\(n) aktive Tage") }
    static func activeDaysThisWeek(_ n: Int) -> String { t("\(n) active days this week", "本周 \(n) 个活跃日", "本週 \(n) 個活躍日", "今週 \(n) アクティブ日", "이번 주 활동일 \(n)일", "diese Woche \(n) aktive Tage") }
    static func tokensToday(_ tokens: String) -> String { t("📊 Today: \(tokens) tokens", "📊 今日：\(tokens) tokens", "📊 今日：\(tokens) tokens", "📊 今日：\(tokens) tokens", "📊 오늘: \(tokens) tokens", "📊 Heute: \(tokens) Token") }
    static func tokensSpentToday(tokens: String, cost: String) -> String {
        t("📈 \(tokens) tokens — \(cost) spent today", "📈 今日 \(tokens) tokens，花费 \(cost)", "📈 今日 \(tokens) tokens，花費 \(cost)", "📈 今日 \(tokens) tokens、\(cost) 使用", "📈 오늘 \(tokens) tokens, \(cost) 지출", "📈 \(tokens) Token — heute \(cost) ausgegeben")
    }
    static func aiInvestedToday(_ cost: String) -> String { t("💰 \(cost) invested in AI so far", "💰 今日 AI 投入：\(cost)", "💰 今日 AI 投入：\(cost)", "💰 これまでの AI 投資：\(cost)", "💰 지금까지 AI 투자: \(cost)", "💰 Bisher \(cost) in KI investiert") }
    static func billToday(cost: String, tokens: String) -> String {
        t("🧾 Today's bill: \(cost) for \(tokens) tokens", "🧾 今日账单：\(cost)，\(tokens) tokens", "🧾 今日賬單：\(cost)，\(tokens) tokens", "🧾 今日の請求：\(cost)（\(tokens) tokens）", "🧾 오늘 청구: \(cost), \(tokens) tokens", "🧾 Heutige Rechnung: \(cost) für \(tokens) Token")
    }
    static func aiTabToday(_ cost: String) -> String { t("💳 AI tab today: \(cost)", "💳 今日 AI 账单：\(cost)", "💳 今日 AI 賬單：\(cost)", "💳 今日の AI 利用料：\(cost)", "💳 오늘 AI 비용: \(cost)", "💳 KI-Rechnung heute: \(cost)") }
    static func sevenDayTotal(_ tokens: String) -> String { t("📅 7-day total: \(tokens) tokens", "📅 7 天总计：\(tokens) tokens", "📅 7 天總計：\(tokens) tokens", "📅 7日間合計：\(tokens) tokens", "📅 7일 합계: \(tokens) tokens", "📅 7-Tage-Summe: \(tokens) Token") }
    static var perfectStreak: String { t("🏆 7/7 active days — perfect streak!", "🏆 7/7 活跃日，完美连续！", "🏆 7/7 活躍日，完美連續！", "🏆 7/7 アクティブ日 — 完璧な連続記録！", "🏆 7/7 활동일 — 완벽한 연속 기록!", "🏆 7/7 aktive Tage — perfekte Serie!") }
    static func thirtyDayTotal(_ tokens: String) -> String { t("📆 30-day total: \(tokens) tokens", "📆 30 天总计：\(tokens) tokens", "📆 30 天總計：\(tokens) tokens", "📆 30日間合計：\(tokens) tokens", "📆 30일 합계: \(tokens) tokens", "📆 30-Tage-Summe: \(tokens) Token") }
    static func averagingPerDay(_ tokens: String) -> String { t("📊 Averaging ~\(tokens)/day this month", "📊 本月平均约 \(tokens)/天", "📊 本月平均約 \(tokens)/天", "📊 今月は平均約 \(tokens)/日", "📊 이번 달 하루 평균 ~\(tokens)", "📊 Diesen Monat im Schnitt ~\(tokens)/Tag") }
    static func streakDays(_ n: Int) -> String { t("🔥 \(n)-day streak! Keep it going", "🔥 连续 \(n) 天！继续保持", "🔥 連續 \(n) 天！繼續保持", "🔥 \(n)日連続！この調子で", "🔥 \(n)일 연속! 계속 가요", "🔥 \(n) Tage in Folge! Weiter so") }
    static func activeDaysAllTime(_ n: Int) -> String { t("📈 \(n) active days all-time!", "📈 累计 \(n) 个活跃日！", "📈 累計 \(n) 個活躍日！", "📈 累計 \(n) アクティブ日！", "📈 누적 활동일 \(n)일!", "📈 Insgesamt \(n) aktive Tage!") }
    static func topModel(_ name: String, _ percent: String) -> String { t("🥇 Top model: \(name) (\(percent))", "🥇 最常用模型：\(name)（\(percent)）", "🥇 最常用模型：\(name)（\(percent)）", "🥇 最も使用したモデル：\(name)（\(percent)）", "🥇 최다 사용 모델: \(name) (\(percent))", "🥇 Top-Modell: \(name) (\(percent))") }
    static func runnerUp(_ name: String, _ percent: String) -> String { t("🥈 Runner-up: \(name) at \(percent)", "🥈 第二名：\(name)，\(percent)", "🥈 第二名：\(name)，\(percent)", "🥈 2位：\(name)（\(percent)）", "🥈 2위: \(name), \(percent)", "🥈 Zweiter: \(name) mit \(percent)") }
    static func modelCount(_ count: Int) -> String { t("🧰 Using \(count) different models", "🧰 使用了 \(count) 个不同模型", "🧰 使用了 \(count) 個不同模型", "🧰 \(count) 種類のモデルを使用中", "🧰 서로 다른 모델 \(count)개 사용 중", "🧰 \(count) verschiedene Modelle im Einsatz") }
    static func multiToolSetup(_ names: String) -> String { t("🔀 Multi-tool setup: \(names)", "🔀 多工具组合：\(names)", "🔀 多工具組合：\(names)", "🔀 マルチツール構成：\(names)", "🔀 멀티 툴 구성: \(names)", "🔀 Multi-Tool-Setup: \(names)") }
    static func conversationsToday(_ count: Int) -> String {
        t("💬 \(count) conversation\(count == 1 ? "" : "s") today", "💬 今日 \(count) 次对话", "💬 今日 \(count) 次對話", "💬 今日 \(count) 件の会話", "💬 오늘 대화 \(count)건", "💬 Heute \(count) Unterhaltung\(count == 1 ? "" : "en")")
    }
    static func busyTalker(_ count: Int) -> String { t("🗣️ \(count) chats! Busy talker today", "🗣️ \(count) 次聊天，今天很忙", "🗣️ \(count) 次聊天，今天很忙", "🗣️ \(count) 回のチャット！今日はおしゃべり", "🗣️ 채팅 \(count)회! 오늘 수다스럽네요", "🗣️ \(count) Chats! Heute viel geredet") }

    static var syncingQuips: [String] {
        tArr(
            ["⏳ Crunching numbers...", "📡 Fetching latest data!", "🔄 One moment, syncing...", "🧮 Counting your tokens~"],
            ["⏳ 正在计算数据...", "📡 正在获取最新数据！", "🔄 稍等，正在同步...", "🧮 正在统计 tokens~"],
            ["⏳ 正在計算資料...", "📡 正在獲取最新資料！", "🔄 稍等，正在同步...", "🧮 正在統計 tokens~"],
            ["⏳ 計算中...", "📡 最新データを取得中！", "🔄 少々お待ちを、同期中...", "🧮 トークンを数えています~"],
            ["⏳ 계산 중...", "📡 최신 데이터 가져오는 중!", "🔄 잠시만요, 동기화 중...", "🧮 토큰을 세는 중~"],
            ["⏳ Zahlen werden berechnet...", "📡 Neueste Daten werden abgerufen!", "🔄 Einen Moment, wird synchronisiert...", "🧮 Deine Token werden gezählt~"]
        )
    }
    static var emptyTodayQuips: [String] {
        tArr(
            ["😴 No tokens yet today", "💬 Start chatting to wake me up!", "🌙 Quiet day so far...", "⌨️ Waiting for your first prompt", "💤 Zzz... nothing to count", "🌅 The calm before the storm?", "✨ I'm ready when you are!"],
            ["😴 今天还没有 tokens", "💬 发起一次对话来唤醒我！", "🌙 今天暂时很安静...", "⌨️ 等待你的第一个 prompt", "💤 Zzz... 还没有可统计内容", "🌅 风暴前的平静？", "✨ 我已经准备好了！"],
            ["😴 今天還沒有 tokens", "💬 發起一次對話來喚醒我！", "🌙 今天暫時很安靜...", "⌨️ 等待你的第一個 prompt", "💤 Zzz... 還沒有可統計內容", "🌅 風暴前的平靜？", "✨ 我已經準備好了！"],
            ["😴 今日はまだトークンなし", "💬 話しかけて起こして！", "🌙 今のところ静かな一日...", "⌨️ 最初のプロンプトを待っています", "💤 Zzz... 数えるものがありません", "🌅 嵐の前の静けさ？", "✨ いつでも準備OK！"],
            ["😴 오늘은 아직 토큰이 없어요", "💬 말을 걸어 깨워주세요!", "🌙 아직은 조용한 하루...", "⌨️ 첫 프롬프트를 기다리는 중", "💤 Zzz... 셀 게 없네요", "🌅 폭풍 전의 고요?", "✨ 준비됐어요!"],
            ["😴 Heute noch keine Token", "💬 Fang an zu chatten, um mich zu wecken!", "🌙 Bisher ein ruhiger Tag...", "⌨️ Warte auf deinen ersten Prompt", "💤 Zzz... nichts zu zählen", "🌅 Die Ruhe vor dem Sturm?", "✨ Ich bin bereit, wenn du es bist!"]
        )
    }
    static var warmupQuips: [String] {
        tArr(["☕ Just warming up!", "🌱 A gentle start"], ["☕ 刚刚热身！", "🌱 温和开局"], ["☕ 剛剛熱身！", "🌱 溫和開局"], ["☕ ウォームアップ中！", "🌱 穏やかな滑り出し"], ["☕ 이제 막 시동 중!", "🌱 잔잔한 출발"], ["☕ Erst mal aufwärmen!", "🌱 Ein sanfter Start"])
    }
    static var flowQuips: [String] {
        tArr(["🎯 Getting into the flow!", "💪 Solid progress today"], ["🎯 开始进入状态！", "💪 今天进展不错"], ["🎯 開始進入狀態！", "💪 今天進展不錯"], ["🎯 調子が出てきた！", "💪 今日は順調"], ["🎯 흐름을 타는 중!", "💪 오늘 순조로워요"], ["🎯 Komme in den Flow!", "💪 Solider Fortschritt heute"])
    }
    static var busyQuips: [String] {
        tArr(["🔥 Busy day!", "⚡ You're on a roll!"], ["🔥 今天很忙！", "⚡ 状态正佳！"], ["🔥 今天很忙！", "⚡ 狀態正佳！"], ["🔥 忙しい一日！", "⚡ 絶好調！"], ["🔥 바쁜 하루!", "⚡ 물 올랐어요!"], ["🔥 Geschäftiger Tag!", "⚡ Du bist in Bestform!"])
    }
    static var heavyQuips: [String] {
        tArr(["🚀 Heavy usage today!", "🖨️ Token machine goes brrr"], ["🚀 今天用量很高！", "🖨️ Token 机器启动"], ["🚀 今天用量很高！", "🖨️ Token 機器啟動"], ["🚀 今日は使用量が多い！", "🖨️ トークンマシン全開"], ["🚀 오늘 사용량 많네요!", "🖨️ 토큰 머신 풀가동"], ["🚀 Heute intensive Nutzung!", "🖨️ Die Token-Maschine läuft"])
    }
    static var massiveQuips: [String] {
        tArr(["🤯 MASSIVE day!", "🔥 Token counter on fire!"], ["🤯 今天用量爆表！", "🔥 Token 计数器燃起来了！"], ["🤯 今天用量爆表！", "🔥 Token 計數器燃起來了！"], ["🤯 爆発的な一日！", "🔥 トークンカウンター炎上中！"], ["🤯 폭발적인 하루!", "🔥 토큰 카운터 불났어요!"], ["🤯 Massiver Tag!", "🔥 Der Token-Zähler brennt!"])
    }
    static var personalityQuips: [String] {
        tArr(
            ["👆 Tap me for more!", "📋 I count so you don't have to", "✨ Every token tells a story", "🤝 Your AI spending buddy", "👋 Hey there~"],
            ["👆 点我查看更多！", "📋 我来帮你计数", "✨ 每个 token 都有故事", "🤝 你的 AI 花费伙伴", "👋 你好呀~"],
            ["👆 點我檢視更多！", "📋 我來幫你計數", "✨ 每個 token 都有故事", "🤝 你的 AI 花費夥伴", "👋 你好呀~"],
            ["👆 タップして詳細表示！", "📋 数えるのは私にお任せ", "✨ どのトークンにも物語がある", "🤝 あなたの AI 支出の相棒", "👋 やあ~"],
            ["👆 더 보려면 탭하세요!", "📋 세는 건 제가 할게요", "✨ 모든 토큰엔 이야기가 있죠", "🤝 당신의 AI 지출 친구", "👋 안녕하세요~"],
            ["👆 Tippe mich für mehr an!", "📋 Ich zähle, damit du es nicht musst", "✨ Jeder Token erzählt eine Geschichte", "🤝 Dein KI-Ausgaben-Buddy", "👋 Hallo~"]
        )
    }

    static func limitAccessibility(toolName: String, label: String, percent: Int, reset: String?, modeSuffix: String) -> String {
        let base = t("\(toolName) \(label) limit, \(percent)% \(modeSuffix)", "\(toolName) \(label) 限额，\(percent)% \(modeSuffix)", "\(toolName) \(label) 限額，\(percent)% \(modeSuffix)", "\(toolName) \(label) 上限、\(percent)% \(modeSuffix)", "\(toolName) \(label) 한도, \(percent)% \(modeSuffix)", "\(toolName) \(label)-Limit, \(percent) % \(modeSuffix)")
        guard let reset else { return base }
        return t("\(base), resets in \(reset)", "\(base)，\(reset) 后重置", "\(base)，\(reset) 後重置", "\(base)、\(reset) 後にリセット", "\(base), \(reset) 후 초기화", "\(base), Zurücksetzung in \(reset)")
    }

    /// One window's line in the explain popover. Adds only what the bar doesn't
    /// already show: pace status + a current-rate projection. Concise on purpose.
    static func limitWindowExplainLine(label: String, used: Int, expected: Int?, over: Bool, runsOutEta: String?, projectedEnd: Int?, remainingMode: Bool) -> String {
        // In remaining mode every percentage flips to "how much is left".
        func projection(_ usedPct: Int) -> Int { remainingMode ? 100 - usedPct : usedPct }
        guard expected != nil else {
            if remainingMode {
                let left = projection(used)
                return t("\(label): \(left)% left", "\(label)：剩余 \(left)%", "\(label)：剩餘 \(left)%", "\(label)：残り \(left)%", "\(label): \(left)% 남음", "\(label): \(left) % verbleibend")
            }
            return t("\(label): \(used)% used", "\(label)：已用 \(used)%", "\(label)：已用 \(used)%", "\(label)：\(used)% 使用", "\(label): \(used)% 사용", "\(label): \(used) % verbraucht")
        }
        if over {
            if let eta = runsOutEta {
                return t("\(label): ahead of pace, ~\(eta) to limit",
                         "\(label)：偏快，约 \(eta) 后用完",
                         "\(label)：偏快，約 \(eta) 後用完",
                         "\(label)：速い、約 \(eta) で上限",
                         "\(label): 빠름, 약 \(eta) 후 소진", "\(label): schneller als geplant, ~\(eta) bis zum Limit")
            }
            let pct = projection(projectedEnd ?? 100)
            if remainingMode {
                return t("\(label): ahead of pace, ~\(pct)% left by reset",
                         "\(label)：偏快，预计剩余 \(pct)%",
                         "\(label)：偏快，預計剩餘 \(pct)%",
                         "\(label)：速い、リセットまでに残り約 \(pct)%",
                         "\(label): 빠름, 초기화 전 약 \(pct)% 남음", "\(label): schneller als geplant, bis zum Reset ~\(pct) % übrig")
            }
            return t("\(label): ahead of pace, ~\(pct)% by reset",
                     "\(label)：偏快，预计用到 \(pct)%",
                     "\(label)：偏快，預計用到 \(pct)%",
                     "\(label)：速い、リセットまでに約 \(pct)%",
                     "\(label): 빠름, 초기화 전 약 \(pct)%", "\(label): schneller als geplant, bis zum Reset ~\(pct) %")
        }
        let pct = projection(projectedEnd ?? used)
        if remainingMode {
            return t("\(label): on track, ~\(pct)% left by reset",
                     "\(label)：节奏正常，预计剩余 \(pct)%",
                     "\(label)：節奏正常，預計剩餘 \(pct)%",
                     "\(label)：順調、リセットまでに残り約 \(pct)%",
                     "\(label): 양호, 초기화 전 약 \(pct)% 남음", "\(label): im Plan, bis zum Reset ~\(pct) % übrig")
        }
        return t("\(label): on track, ~\(pct)% by reset",
                 "\(label)：节奏正常，预计用到 \(pct)%",
                 "\(label)：節奏正常，預計用到 \(pct)%",
                 "\(label)：順調、リセットまでに約 \(pct)%",
                 "\(label): 양호, 초기화 전 약 \(pct)%", "\(label): im Plan, bis zum Reset ~\(pct) %")
    }

    /// Explanation shown in the side popover when a provider block is clicked.
    /// Teaches how to read the bars — especially the pace mark.
    static func limitsExplainBody(remaining: Bool) -> String {
        if remaining {
            // Remaining mode fills with leftover quota: ahead = fill falls short.
            return t(
                "The mark is the even-pace point; fill short of it means you're ahead.",
                "竖标为匀速到现在应到的位置，填充不足即为偏快。",
                "豎標為勻速到現在應到的位置，填充不足即為偏快。",
                "目盛りは一定ペースの位置。塗りが届かないと速いペースです。",
                "표시선은 균일 페이스 위치이며, 채움이 못 미치면 빠른 편입니다.",
                "Die Markierung ist der Punkt für gleichmäßiges Tempo; bleibt die Füllung darunter, bist du schneller unterwegs."
            )
        }
        return t(
            "The mark is the even-pace point; fill past it means you're ahead.",
            "竖标为匀速到现在应到的位置，填充超过即为偏快。",
            "豎標為勻速到現在應到的位置，填充超過即為偏快。",
            "目盛りは一定ペースの位置。塗りが超えると速いペースです。",
            "표시선은 균일 페이스 위치이며, 채움이 넘으면 빠른 편입니다.",
            "Die Markierung ist der Punkt für gleichmäßiges Tempo; reicht die Füllung darüber hinaus, bist du schneller unterwegs."
        )
    }

    static func randomTokenIncrementMessage(delta: String) -> String {
        let pool = tArr(
            [
                "Gulp! Swallowed +\(delta) tokens! 😋",
                "Claude had a feast of +\(delta)! 🍲",
                "Summoned +\(delta) tokens! ✨",
                "Huff puff... processed +\(delta)! 📝",
                "Brainstorming! Consumed +\(delta) tokens 🧠",
                "Done! Swallowed +\(delta) tokens 🚀"
            ],
            [
                "咕噜，吞掉了 +\(delta) 个 Token！😋",
                "Claude 饱餐了 +\(delta) 个 Token！🍲",
                "刚刚召唤了 +\(delta) 个 Token！✨",
                "呼哧呼哧...搞定了 +\(delta)！📝",
                "脑暴中！消耗了 +\(delta) 🧠",
                "完成！吞噬了 +\(delta) 个 Token 🚀"
            ],
            [
                "咕嚕，吞掉了 +\(delta) 個 Token！😋",
                "Claude 飽餐了 +\(delta) 個 Token！🍲",
                "剛剛召喚了 +\(delta) 個 Token！✨",
                "呼哧呼哧...搞定了 +\(delta)！📝",
                "腦暴中！消耗了 +\(delta) 🧠",
                "完成！吞噬了 +\(delta) 個 Token 🚀"
            ],
            [
                "ゴクッ！+\(delta) トークンを飲み込みました！😋",
                "Claude が +\(delta) トークンを平らげました！🍲",
                "+\(delta) トークンを召喚しました！✨",
                "ふぅふぅ...+\(delta) トークンを処理しました！📝",
                "ブレインストーミング中！+\(delta) トークン消費 🧠",
                "完了！+\(delta) トークンを吸収しました 🚀"
            ],
            [
                "꿀꺽! 토큰 +\(delta)개 삼켰어요! 😋",
                "Claude가 +\(delta)개 토큰을 해치웠어요! 🍲",
                "토큰 +\(delta)개 소환 완료! ✨",
                "영차영차... +\(delta)개 처리했어요! 📝",
                "브레인스토밍 중! 토큰 +\(delta)개 소비 🧠",
                "완료! 토큰 +\(delta)개 삼켰습니다 🚀"
            ],
            ["Schluck! +\(delta) Token verschluckt! 😋", "Claude hat sich +\(delta) Token einverleibt! 🍲", "+\(delta) Token herbeigezaubert! ✨", "Puh, puh... +\(delta) verarbeitet! 📝", "Brainstorming! +\(delta) Token verbraucht 🧠", "Fertig! +\(delta) Token verschluckt 🚀"]
        )
        return pool.randomElement() ?? "AI Model · +\(delta)"
    }
}
