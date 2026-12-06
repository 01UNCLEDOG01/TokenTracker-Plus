import Foundation
import Combine

extension Notification.Name {
    static let nativeSettingsChanged = Notification.Name("NativeSettingsChanged")
    static let menuBarIconFrameUpdated = Notification.Name("MenuBarIconFrameUpdated")
}

/// How the Usage Limits panel renders utilization values.
///
/// `used` is the historical default and matches the public API surface
/// (`utilization` / `used_percent` providers all report how much was burned).
/// `remaining` flips the rendering to "100 - used" so power users can read
/// limits as a countdown. Both modes still surface the same underlying number.
enum LimitDisplayMode: String, CaseIterable, Identifiable {
    case used
    case remaining

    var id: String { rawValue }

    /// Stable identifier used by the dashboard bridge payload.
    var bridgeKey: String { rawValue }
}

struct LimitsPreferencesSnapshot: Equatable {
    let displayMode: LimitDisplayMode
    let providerOrder: [String]
    let providerVisibility: [String: Bool]
    let updatedAt: Int64?
}

/// Persists provider visibility and display order for the Usage Limits panel.
final class LimitsSettingsStore: ObservableObject {

    static let shared = LimitsSettingsStore(userDefaults: .standard)

    /// All known provider identifiers, in default display order. Kept in the
    /// dashboard registry's order (dashboard/src/lib/limits-providers.js) so a
    /// provider appended on the web lands in the same slot natively; the parity
    /// test test/mac-limits-providers.test.js fails if this list ever misses a
    /// dashboard id.
    static let allProviders: [String] = ["claude", "codex", "cursor", "gemini", "kimi", "kiro", "grok", "copilot", "antigravity", "apigoto", "sensenova", "zcode", "opencodeGo", "commandCode", "qoder", "qoderCn", "codingPlan", "agentPlan", "devin", "workbuddy", "workbuddyAi", "raccoon", "deepseek", "minimax", "traeMain", "trae", "codearts", "clinePass", "agentRouter", "opendesign", "mistral", "openaiCredits", "minimaxCode", "hark", "todayCn", "teleagent", "astudio"]

    static let displayNames: [String: String] = [
        "claude": "Claude",
        "codex": "Codex",
        "cursor": "Cursor",
        "gemini": "Gemini",
        "kimi": "Kimi",
        "kiro": "Kiro",
        "grok": "Grok Build",
        "copilot": "GitHub Copilot",
        "antigravity": "Antigravity",
        "zcode": "ZCode",
        "opencodeGo": "OpenCode Go",
        "commandCode": "Command Code",
        "qoder": "Qoder",
        "qoderCn": "Qoder CN",
        "codingPlan": "Ark Coding Plan",
        "agentPlan": "Ark Agent Plan",
        "devin": "Devin",
        "workbuddy": "WorkBuddy",
        "workbuddyAi": "WorkBuddy AI",
        "deepseek": "DeepSeek",
        "apigoto": "APIGOTO",
        "sensenova": "SenseNova",
        "raccoon": "Raccoon",
        "minimax": "MiniMax",
        "trae": "Trae CN (2nd account)",
        "traeMain": "Trae CN (main)",
        "codearts": "CodeArts",
        "clinePass": "Cline Pass",
        "agentRouter": "AgentRouter",
        "opendesign": "OpenDesign",
        "mistral": "Mistral",
        "openaiCredits": "OpenAI API Credits",
        "minimaxCode": "MiniMax Code",
        "hark": "Hark",
        "todayCn": "Today",
        "teleagent": "TeleAgent",
        "astudio": "AStudio",
    ]

    /// Providers whose visibility switch is also the consent to fetch them.
    /// They default OFF: only an explicit stored `true` may enable the
    /// credential-reading quota request.
    static let optInProviders: Set<String> = ["devin"]

    static let iconNames: [String: String] = [
        "claude": "ClaudeLogo",
        "codex": "CodexLogo",
        "cursor": "CursorLogo",
        "gemini": "GeminiLogo",
        "kimi": "KimiLogo",
        "kiro": "KiroLogo",
        "copilot": "CopilotLogo",
        "antigravity": "AntigravityLogo",
        "qoder": "QoderLogo",
        "qoderCn": "QoderCnLogo",
        // B3b fork provider marks. Rendered by UsageLimitsView.brandIcon from
        // the BrandLogos resources (registered in project.pbxproj); the settings
        // and island surfaces resolve the same names through Image(_:).
        // openaiCredits/opendesign have no shipped brand file on the dashboard
        // (inline mono marks), so they intentionally carry no asset name.
        "apigoto": "ApigotoLogo",
        "sensenova": "SensenovaLogo",
        "raccoon": "RaccoonLogo",
        "minimax": "MinimaxLogo",
        "trae": "TraeLogo",
        "traeMain": "TraeLogo",
        "codearts": "CodeartsLogo",
        "clinePass": "ClinePassLogo",
        "agentRouter": "AgentRouterLogo",
        "mistral": "MistralLogo",
        "minimaxCode": "MinimaxLogo",
    ]

    // MARK: - Published state

    /// Ordered list of provider IDs reflecting the user's preferred order, limited
    /// to the providers this build can render. This is what the native UI lists.
    @Published private(set) var providerOrder: [String]

    /// Full provider order as the dashboard registry defines it, including ids
    /// this build cannot render yet (the web ships 33, native knows 20). The
    /// bridge echoes THIS list — filtering to `allProviders` truncated the web
    /// ordering on every exchange and echoed the truncation back, which made
    /// entries the user had sorted jump to the tail after the first round trip
    /// (porting-spec §3.4). `providerOrder` is its native-renderable subset.
    private(set) var bridgeProviderOrder: [String]

    /// Visibility per provider. `true` = shown.
    @Published private(set) var providerVisibility: [String: Bool]

    /// Global rendering mode for utilization values. Default `.used` so
    /// users on existing installs see no change after upgrade.
    @Published private(set) var displayMode: LimitDisplayMode

    /// Millisecond Unix timestamp for the last user-authored preference change.
    @Published private(set) var updatedAt: Int64?

    private let preferencesChangedSubject = PassthroughSubject<Void, Never>()
    var preferencesDidChange: AnyPublisher<Void, Never> {
        preferencesChangedSubject.eraseToAnyPublisher()
    }

    // MARK: - UserDefaults keys

    private static let orderKey = "LimitsProviderOrder"
    private static let visibilityKey = "LimitsProviderVisibility"
    private static let displayModeKey = "LimitsDisplayMode"
    /// Legacy key for the vendored hosted subscription-manager toggle. The
    /// feature was removed (hosted-only, no cloud in TT-Plus); init deletes the
    /// dead preference so an upgraded install does not keep carrying it.
    private static let legacyShowSubscriptionsKey = "LimitsShowSubscriptions"
    private static let updatedAtKey = "LimitsPreferencesUpdatedAt"
    private let userDefaults: UserDefaults

    // MARK: - Init

    init(userDefaults: UserDefaults) {
        self.userDefaults = userDefaults
        let savedOrder = userDefaults.stringArray(forKey: Self.orderKey)
        let savedVis = userDefaults.dictionary(forKey: Self.visibilityKey)

        let completeOrder = Self.normalizeProviderOrder(savedOrder)
        self.bridgeProviderOrder = completeOrder
        self.providerOrder = Self.nativeProviderOrder(from: completeOrder)
        self.providerVisibility = Self.normalizeProviderVisibility(savedVis)
        self.displayMode = Self.readDisplayMode(from: userDefaults)
        self.updatedAt = Self.readUpdatedAt(from: userDefaults)

        // Migration: the hosted subscription-manager toggle is gone, so a value
        // stored by an older build no longer maps to anything. Remove it once —
        // deleting an unused Bool cannot fail or crash on legacy prefs.
        userDefaults.removeObject(forKey: Self.legacyShowSubscriptionsKey)

        save()
    }

    private static func readDisplayMode(from userDefaults: UserDefaults) -> LimitDisplayMode {
        guard let raw = userDefaults.string(forKey: displayModeKey),
              let parsed = LimitDisplayMode(rawValue: raw) else {
            return .used
        }
        return parsed
    }

    private static func readUpdatedAt(from userDefaults: UserDefaults) -> Int64? {
        parseUpdatedAt(userDefaults.object(forKey: updatedAtKey))
    }

    // MARK: - Helpers

    var limitsPreferencesPayload: [String: Any] {
        [
            "displayMode": displayMode.bridgeKey,
            // Echo the full (pass-through) order, never the native-only subset.
            "providerOrder": bridgeProviderOrder,
            "providerVisibility": providerVisibility,
            "updatedAt": updatedAt.map { NSNumber(value: $0) } ?? NSNull(),
        ]
    }

    func isVisible(_ id: String) -> Bool {
        providerVisibility[id] ?? Self.defaultVisibility(forProvider: id)
    }

    /// Devin is opt-in (see `optInProviders`); every other provider defaults on.
    static func defaultVisibility(forProvider id: String) -> Bool {
        !optInProviders.contains(id)
    }

    /// Providers the user explicitly hid. Hiding is user-authored intent, so it
    /// also removes that provider's metrics from the menu bar — unlike a
    /// transient provider outage, which keeps an already-selected metric.
    var hiddenProviders: Set<String> {
        Set(providerVisibility.filter { !$0.value }.keys)
    }

    /// Formats a raw utilization percent for compact surfaces (menu bar,
    /// Dynamic Island wings), honoring the shared used/remaining display mode
    /// and rounding to the nearest integer so both surfaces always agree.
    static func formatPercentText(_ utilization: Double, defaults: UserDefaults = .standard) -> String {
        let raw = min(max(utilization, 0), 100)
        let displayed = readDisplayMode(from: defaults) == .remaining ? (100 - raw) : raw
        return "\(Int(displayed.rounded()))%"
    }

    func setDisplayModeFromMenu(_ mode: LimitDisplayMode) {
        guard mode != displayMode else { return }
        applySnapshot(LimitsPreferencesSnapshot(
            displayMode: mode,
            providerOrder: bridgeProviderOrder,
            providerVisibility: providerVisibility,
            updatedAt: nextLocalUpdatedAt()
        ), notifyBridge: true)
    }

    func setProviderVisibilityFromMenu(_ id: String, isVisible: Bool) {
        guard Self.allProviders.contains(id), providerVisibility[id] != isVisible else { return }
        var updated = providerVisibility
        updated[id] = isVisible
        applySnapshot(LimitsPreferencesSnapshot(
            displayMode: displayMode,
            providerOrder: bridgeProviderOrder,
            providerVisibility: Self.normalizeProviderVisibility(updated),
            updatedAt: nextLocalUpdatedAt()
        ), notifyBridge: true)
    }

    func moveProviderFromMenu(from source: IndexSet, to destination: Int) {
        let reorderedNative = Self.reorderedProviderOrder(providerOrder, moving: source, to: destination)
        guard reorderedNative != providerOrder else { return }

        applySnapshot(LimitsPreferencesSnapshot(
            displayMode: displayMode,
            providerOrder: Self.mergingNativeOrder(reorderedNative, into: bridgeProviderOrder),
            providerVisibility: providerVisibility,
            updatedAt: nextLocalUpdatedAt()
        ), notifyBridge: true)
    }

    /// `destination` follows SwiftUI `move(fromOffsets:toOffset:)` semantics on the original array.
    static func reorderedProviderOrder(_ currentOrder: [String], moving source: IndexSet, to destination: Int) -> [String] {
        var updated = normalizeProviderOrder(currentOrder)
        let indexes = source.filter { $0 >= 0 && $0 < updated.count }
        guard !indexes.isEmpty else { return updated }

        let items = indexes.map { updated[$0] }
        for index in indexes.sorted().reversed() {
            updated.remove(at: index)
        }

        let removedBeforeDestination = indexes.filter { $0 < destination }.count
        let insertAt = max(0, min(destination - removedBeforeDestination, updated.count))
        updated.insert(contentsOf: items, at: insertAt)
        return normalizeProviderOrder(updated)
    }

    func applyBridgeSnapshot(_ raw: [String: Any]) -> Bool {
        let snapshot = LimitsPreferencesSnapshot(
            displayMode: Self.normalizeDisplayMode(raw["displayMode"]),
            providerOrder: Self.normalizeProviderOrder(Self.rawProviderOrder(raw["providerOrder"])),
            providerVisibility: Self.normalizeProviderVisibility(raw["providerVisibility"] as? [String: Any]),
            updatedAt: Self.parseUpdatedAt(raw["updatedAt"])
        )
        guard shouldApplyBridgeSnapshot(snapshot) else {
            return false
        }
        applySnapshot(snapshot, notifyBridge: false)
        return true
    }

    func applyBridgeDisplayMode(_ raw: Any?) -> Bool {
        guard let raw = raw as? String,
              let mode = LimitDisplayMode(rawValue: raw) else {
            return false
        }
        guard updatedAt == nil else {
            return false
        }
        return applySnapshot(LimitsPreferencesSnapshot(
            displayMode: mode,
            providerOrder: bridgeProviderOrder,
            providerVisibility: providerVisibility,
            updatedAt: nil
        ), notifyBridge: false)
    }

    @discardableResult
    private func applySnapshot(_ snapshot: LimitsPreferencesSnapshot, notifyBridge: Bool) -> Bool {
        let normalizedBridgeOrder = Self.normalizeProviderOrder(snapshot.providerOrder)
        let normalizedNativeOrder = Self.nativeProviderOrder(from: normalizedBridgeOrder)
        let normalizedVisibility = Self.normalizeProviderVisibility(snapshot.providerVisibility)
        guard snapshot.displayMode != displayMode ||
            normalizedNativeOrder != providerOrder ||
            normalizedBridgeOrder != bridgeProviderOrder ||
            normalizedVisibility != providerVisibility ||
            snapshot.updatedAt != updatedAt else {
            return false
        }

        providerOrder = normalizedNativeOrder
        bridgeProviderOrder = normalizedBridgeOrder
        providerVisibility = normalizedVisibility
        displayMode = snapshot.displayMode
        updatedAt = snapshot.updatedAt
        save()

        // StatusBarController listens for this to refresh the composite image.
        NotificationCenter.default.post(name: .nativeSettingsChanged, object: nil)
        if notifyBridge {
            preferencesChangedSubject.send()
        }
        return true
    }

    private func shouldApplyBridgeSnapshot(_ snapshot: LimitsPreferencesSnapshot) -> Bool {
        switch (snapshot.updatedAt, updatedAt) {
        case let (incoming?, current?):
            return incoming >= current
        case (_?, nil):
            return true
        case (nil, nil):
            return true
        case (nil, _?):
            return false
        }
    }

    private func nextLocalUpdatedAt() -> Int64 {
        let now = Self.currentTimeMillis()
        guard let current = updatedAt, now <= current else {
            return now
        }
        return current == Int64.max ? current : current + 1
    }

    private static func currentTimeMillis() -> Int64 {
        Int64((Date().timeIntervalSince1970 * 1000).rounded(.down))
    }

    private static let maxProviderOrderCount = 256
    private static let maxProviderIDLength = 64

    /// Dashboard provider ids are camelCase ASCII keys (e.g. `opencodeGo`).
    /// Anything else is junk from an unknown/older snapshot and must not reach
    /// UserDefaults or the bridge echo.
    private static func isBridgeProviderID(_ id: String) -> Bool {
        guard !id.isEmpty, id.count <= maxProviderIDLength else { return false }
        return id.unicodeScalars.allSatisfy { scalar in
            scalar.isASCII && CharacterSet.alphanumerics.contains(scalar)
        }
    }

    /// The subset of a full order this build can render, keeping relative order.
    private static func nativeProviderOrder(from order: [String]) -> [String] {
        order.filter { allProviders.contains($0) }
    }

    /// Re-applies a reorder of the native-renderable providers to the full order
    /// without moving ids this build cannot render: each native id is replaced
    /// in place by the next entry of the reordered native list.
    static func mergingNativeOrder(_ reorderedNative: [String], into current: [String]) -> [String] {
        let nativeIDs = Set(reorderedNative)
        var next = reorderedNative.makeIterator()
        var merged: [String] = []
        for id in current {
            if nativeIDs.contains(id) {
                if let replacement = next.next() { merged.append(replacement) }
            } else {
                merged.append(id)
            }
        }
        while let extra = next.next() { merged.append(extra) }
        return normalizeProviderOrder(merged)
    }

    /// Normalizes a provider order **without dropping ids this build cannot
    /// render**. Unknown ids pass through in place; known ids missing from the
    /// snapshot keep their canonical slot at the tail. The native list is
    /// `nativeProviderOrder(from:)` of the result.
    private static func normalizeProviderOrder(_ raw: [String]?) -> [String] {
        var seen = Set<String>()
        var ordered: [String] = []
        for rawId in raw ?? [] {
            guard ordered.count < maxProviderOrderCount,
                  isBridgeProviderID(rawId), !seen.contains(rawId) else { continue }
            ordered.append(rawId)
            seen.insert(rawId)
        }
        for id in allProviders where !seen.contains(id) && ordered.count < maxProviderOrderCount {
            ordered.append(id)
        }
        return ordered
    }

    private static func normalizeProviderVisibility(_ raw: [String: Any]?) -> [String: Bool] {
        var visibility = Dictionary(uniqueKeysWithValues: allProviders.map { id in
            (id, rawBool(raw?[id]) ?? defaultVisibility(forProvider: id))
        })
        // Pass unknown ids through untouched (same reason as the order): the web
        // page reads its own entries back, and a dropped key would flip that
        // provider to this build's default visibility on the next echo.
        for (id, value) in raw ?? [:] where !allProviders.contains(id) {
            guard isBridgeProviderID(id), let visible = rawBool(value) else { continue }
            visibility[id] = visible
        }
        // The unified-row era folded both editions into one `workbuddy`
        // switch. The split rows keep an explicitly stored AI value; without
        // one the AI row inherits the unified switch so a user who had
        // WorkBuddy visible keeps seeing both editions, and a user who had
        // it hidden keeps both hidden.
        if let explicitAi = rawBool(raw?["workbuddyAi"]) {
            visibility["workbuddyAi"] = explicitAi
        } else if let unified = rawBool(raw?["workbuddy"]) {
            visibility["workbuddyAi"] = unified
        }
        return visibility
    }

    private static func normalizeProviderVisibility(_ raw: [String: Bool]) -> [String: Bool] {
        normalizeProviderVisibility(raw.mapValues { $0 as Any })
    }

    private static func normalizeDisplayMode(_ raw: Any?) -> LimitDisplayMode {
        guard let raw = raw as? String,
              let parsed = LimitDisplayMode(rawValue: raw) else {
            return .used
        }
        return parsed
    }

    private static func rawProviderOrder(_ raw: Any?) -> [String]? {
        if let ids = raw as? [String] {
            return ids
        }
        if let values = raw as? [Any] {
            return values.compactMap { $0 as? String }
        }
        return nil
    }

    private static func rawBool(_ raw: Any?) -> Bool? {
        guard let number = raw as? NSNumber,
              CFGetTypeID(number) == CFBooleanGetTypeID() else {
            return nil
        }
        return number.boolValue
    }

    private static func parseUpdatedAt(_ raw: Any?) -> Int64? {
        guard let raw, !(raw is NSNull) else {
            return nil
        }

        guard let number = raw as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID() else {
            return nil
        }

        switch String(cString: number.objCType) {
        case "c", "s", "i", "l", "q":
            return safeUpdatedAt(number.int64Value)
        case "C", "S", "I", "L", "Q":
            let value = number.uint64Value
            guard value <= UInt64(maxSafeUpdatedAt) else { return nil }
            return Int64(value)
        default:
            let value = number.doubleValue
            guard value.isFinite,
                  value.rounded(.towardZero) == value,
                  value >= Double(-maxSafeUpdatedAt),
                  value <= Double(maxSafeUpdatedAt) else {
                return nil
            }
            return Int64(value)
        }
    }

    private static let maxSafeUpdatedAt: Int64 = 9_007_199_254_740_991

    private static func safeUpdatedAt(_ value: Int64) -> Int64? {
        guard value >= -maxSafeUpdatedAt, value <= maxSafeUpdatedAt else {
            return nil
        }
        return value
    }

    private func save() {
        userDefaults.set(bridgeProviderOrder, forKey: Self.orderKey)
        userDefaults.set(providerVisibility, forKey: Self.visibilityKey)
        userDefaults.set(displayMode.rawValue, forKey: Self.displayModeKey)
        if let updatedAt {
            userDefaults.set(updatedAt, forKey: Self.updatedAtKey)
        } else {
            userDefaults.removeObject(forKey: Self.updatedAtKey)
        }
    }
}
