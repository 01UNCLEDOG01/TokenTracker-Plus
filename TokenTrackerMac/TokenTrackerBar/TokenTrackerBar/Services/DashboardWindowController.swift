import AppKit
import SwiftUI
import WebKit

/// Every dashboard page the fork ships, in the order the native 页面 menu lists
/// them. Playbook: `.ci-logs/mac-b-plan/porting-spec.md` §2.
///
/// One catalog feeds both the `页面` submenu (`StatusBarController`) and the
/// `tokentracker://open?path=…` deep link (`AppDelegate`), so the menu and the
/// URL scheme cannot drift apart. Routes mirror `dashboard/src/App.jsx`.
enum DashboardPage: String, CaseIterable {
    case usage
    case sessions
    case limits
    case leaderboard
    case globalModels
    case achievements
    case widgets
    case petSettings
    case skills
    case ipCheck
    case perks
    case serviceStatus
    case settings

    var path: String {
        switch self {
        case .usage: return "/dashboard"
        case .sessions: return "/sessions"
        case .limits: return "/limits"
        case .leaderboard: return "/leaderboard"
        case .globalModels: return "/global-models"
        case .achievements: return "/achievements"
        case .widgets: return "/widgets"
        case .petSettings: return "/pet-settings"
        case .skills: return "/skills"
        case .ipCheck: return "/ip-check"
        case .perks: return "/perks"
        case .serviceStatus: return "/service-status"
        case .settings: return "/settings"
        }
    }

    var title: String {
        switch self {
        case .usage: return Strings.pageUsage
        case .sessions: return Strings.pageSessions
        case .limits: return Strings.pageLimits
        case .leaderboard: return Strings.pageLeaderboard
        case .globalModels: return Strings.pageGlobalModels
        case .achievements: return Strings.pageAchievements
        case .widgets: return Strings.pageWidgets
        case .petSettings: return Strings.pageDesktopPet
        case .skills: return Strings.pageSkills
        case .ipCheck: return Strings.pageIpCheck
        case .perks: return Strings.pagePerks
        case .serviceStatus: return Strings.pageServiceStatus
        case .settings: return Strings.menuSettings
        }
    }

    /// Resolves a deep-link path (`/limits`, `/limits/`, `/perks?x=1`) to a known
    /// page. Anything else is rejected so `tokentracker://` can never drive the
    /// webview to an arbitrary route.
    static func matching(path rawPath: String) -> DashboardPage? {
        var path = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        if let cut = path.firstIndex(where: { $0 == "?" || $0 == "#" }) {
            path = String(path[..<cut])
        }
        while path.count > 1 && path.hasSuffix("/") { path.removeLast() }
        if !path.hasPrefix("/") { path = "/" + path }
        return allCases.first { $0.path == path }
    }
}

@MainActor
final class DashboardWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {

    /// Matches the `AppLayout` main content gutter `lg:pr-3 lg:pb-3` (12pt) in `dashboard`,
    /// used to approximate concentric rounding between the main card and the window.
    private enum DashboardChromeMetrics {
        /// AppKit does not expose the outer window corner radius. Use 28pt so
        /// `28 - 12pt gutter = 16px`, matching the previous `rounded-2xl` approximation.
        static let approxWindowOuterCornerRadius: CGFloat = 28
        static let mainGutterPoints: CGFloat = 12
        static var mainCardCornerRadiusPixels: Int {
            Int(max(8, approxWindowOuterCornerRadius - mainGutterPoints))
        }
    }

    static let shared = DashboardWindowController()

    private var window: NSWindow?
    /// True when `theme === "system"`: leave the window `appearance` nil to follow the system; otherwise pin light/dark.
    private var chromeFollowsSystem = false
    private var effectiveAppearanceObservation: NSKeyValueObservation?
    private var webView: WKWebView?
    /// In-flight WKDownloads. `WKDownload.delegate` is weak and WebKit does not
    /// keep the delegate side alive for us, so hold the downloads until they
    /// finish or fail; otherwise the destination callback never runs.
    private var activeDownloads: [WKDownload] = []
    private var loadingOverlay: NSView?
    private var loadingHostingController: NSHostingController<AnyView>?
    /// Non-nil while the window is parked on the "couldn't load" state, which is
    /// also how a reopen tells that the window needs a fresh load rather than a
    /// plain order-front.
    private var loadFailureOverlay: NSView?
    private var loadFailureHostingController: NSHostingController<AnyView>?
    /// A newly launched app may overlap the previous version briefly while the
    /// updater relaunches it. Keep every WKWebView request queued until
    /// ServerManager has replaced the listener on the fixed dashboard port.
    private var dashboardNavigationAllowed = false
    private var pendingDashboardURL: URL?
    /// Route requested by the 页面 menu or a `tokentracker://open?path=…` deep
    /// link while the window still has no live SPA document (cold start, reopen
    /// after a load failure). Applied once `didFinish` lands the app shell, so a
    /// deep link costs one document load instead of two.
    private var pendingPagePath: String?
    /// Retry count for load failures.
    private var retryCount = 0
    private let maxRetries = 5

    /// Shared process pool — ensures cookies are consistent across webView recreations
    private static let sharedProcessPool = WKProcessPool()
    private static let qaDataStore = WKWebsiteDataStore.nonPersistent()

    private override init() {
        super.init()
    }

    // MARK: - Public

    /// Opens the process-lifetime navigation gate after local server startup has
    /// settled. The window can be visible behind its loading overlay before this
    /// point, but it must not receive HTML from the previous app version.
    func allowDashboardNavigation() {
        guard !dashboardNavigationAllowed else { return }
        dashboardNavigationAllowed = true
        guard let pendingDashboardURL else { return }
        self.pendingDashboardURL = nil
        loadDashboard(pendingDashboardURL)
    }

    /// Window-only presentation. App-wide activation/Dock policy is owned by
    /// `DashboardPresentationCoordinator` so every open/close entry shares the
    /// same lifecycle contract.
    func presentWindow() {
        // Close the menu bar popover.
        for window in NSApp.windows where window.className.contains("Popover") {
            window.close()
        }

        // Reuse existing window if possible
        if let window {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            // Reopening a window that never loaded must start a new attempt,
            // otherwise the user keeps landing on the same dead overlay.
            if loadFailureOverlay != nil {
                reload()
                return
            }
            syncChromeAppearanceFromWebView()
            injectMainCardCornerRadius()
            return
        }

        // Create WKWebView with persistent data store and shared process pool
        let contentController = WKUserContentController()
        if let profile = NativeQAProfile.current {
            guard let script = try? profile.transportScript() else { fatalError("Native QA transport unavailable") }
            contentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        contentController.add(self, name: "nativeBridge")
        // Earliest paint: transparent root so NSVisualEffectView is visible (index.html also sets native-app via nativeBridge).
        let transparencyBootstrap = """
        (function(){
          // Local snapshot export only. The hosted `__TOKENTRACKER_CLOUD_EXPORT__`
          // flag was vendored from upstream and is gone (hosted-only, no cloud in TT-Plus).
          window.__TOKENTRACKER_LOCAL_EXPORT__ = true;
          document.documentElement.classList.add('native-app');
          var s=document.createElement('style');
          s.textContent='html,html.dark{background:transparent!important}body{background:transparent!important}';
          (document.head||document.documentElement).appendChild(s);
        })();
        """
        let bootstrapScript = WKUserScript(
            source: transparencyBootstrap,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        contentController.addUserScript(bootstrapScript)
        let webConfig = WKWebViewConfiguration()
        webConfig.userContentController = contentController
        webConfig.processPool = Self.sharedProcessPool
        webConfig.websiteDataStore = NativeQAProfile.current == nil ? WKWebsiteDataStore.default() : Self.qaDataStore
        let webView = WKWebView(frame: .zero, configuration: webConfig)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        self.webView = webView

        // Container: Liquid Glass (macOS 26+) or NSVisualEffectView under a transparent WKWebView (sidebar + chrome see through).
        let container = NSView()
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor.clear.cgColor

        let dashboardBackground = DashboardBackgroundView.makeFullWindowBackground()
        container.addSubview(dashboardBackground)

        webView.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(webView)

        NSLayoutConstraint.activate([
            dashboardBackground.topAnchor.constraint(equalTo: container.topAnchor),
            dashboardBackground.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            dashboardBackground.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            dashboardBackground.trailingAnchor.constraint(equalTo: container.trailingAnchor),
        ])

        // Titlebar drag area — transparent, sits above webView so window is draggable
        let dragBar = TitlebarDragView()
        dragBar.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(dragBar)

        // Loading overlay with spinner
        installLoadingOverlay(in: container)

        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: container.topAnchor),
            webView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            dragBar.topAnchor.constraint(equalTo: container.topAnchor),
            dragBar.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            dragBar.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            // Must match dashboard `AppLayout` top `h-7` (28pt) drag strip. A taller bar covers
            // sidebar controls, causing mouseDown to be consumed by performDrag.
            dragBar.heightAnchor.constraint(equalToConstant: 28),
        ])

        // Create window
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 1000),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.minSize = NSSize(width: 800, height: 600)
        // Branding: this title is hidden in the titlebar (titleVisibility .hidden) but it is
        // what the Window menu, Mission Control and accessibility report, so it must be
        // the fork product name, not the upstream one.
        window.title = NativeQAProfile.current == nil ? Strings.appTitle : "\(Strings.appTitle) QA"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        let toolbar = NSToolbar(identifier: "DashboardToolbar")
        toolbar.showsBaselineSeparator = false
        window.toolbar = toolbar
        window.toolbarStyle = .unifiedCompact
        window.contentView = container
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.setFrameAutosaveName("DashboardWindow")
        window.center()
        // Clear window so native glass / vibrancy + transparent WKWebView show material (not an opaque gray sheet).
        window.isOpaque = false
        window.backgroundColor = .clear
        // Dashboard is a primary work window: it can enter full screen, but must not attach to another app's full-screen Space.
        window.collectionBehavior = [.managed, .fullScreenPrimary]
        self.window = window

        // Wire bridge so SettingsPage can read/write menu-bar prefs
        if NativeQAProfile.current == nil { NativeBridge.shared.webView = webView }

        // Always observe NSApp.effectiveAppearance so the frontend module-level cache stays current,
        // avoiding an async round trip to know the current system light/dark value when switching light -> system.
        registerEffectiveAppearanceObserverIfNeeded()

        // Load dashboard
        retryCount = 0
        if let url = URL(string: Constants.serverBaseURL + "?app=1") {
            loadDashboard(url)
        }

        // Show window after switching to regular app (shows dock icon).
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    /// Restart the dashboard load from a clean state: clears the failure view,
    /// resets the retry budget and puts the loading overlay back up. Shared by
    /// the in-window Retry button, the menu-bar Retry button and a reopen of a
    /// window parked on the failure state. A no-op when no window is open.
    func reload() {
        guard let container = window?.contentView else { return }
        dismissLoadFailureOverlay()
        retryCount = 0
        installLoadingOverlay(in: container)
        if let current = webView?.url, isLocalDashboardURL(current) {
            loadDashboard(current)
        } else if let url = URL(string: Constants.serverBaseURL + "?app=1") {
            loadDashboard(url)
        }
    }

    // MARK: - Page navigation (fork pages)

    /// Opens a fork dashboard page in the single shared dashboard window and
    /// navigates the live SPA in place (`history.pushState` + a `popstate`
    /// dispatch, the primitive React Router's browser history subscribes to)
    /// instead of running a full document load, which used to throw the SPA state
    /// away on every page change.
    ///
    /// - Parameter path: a local dashboard route such as `/limits` or
    ///   `/widgets?app=1`; schemes, hosts and whitespace are rejected.
    func presentPage(path: String) {
        guard let route = Self.sanitizedPagePath(path) else { return }
        DashboardPresentationCoordinator.shared.showDashboard()
        applyPageNavigation(route)
    }

    /// Completes the system-browser OAuth round trip. The provider redirects to
    /// tokentracker://auth/callback?code=…, and this host re-enters the local
    /// callback so the WebView — the only place holding the PKCE verifier —
    /// exchanges the code. Mirrors TokenTrackerWin's NativeReturnUri contract.
    func handleNativeAuthCallback(insforgeCode: String) {
        let code = insforgeCode.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !code.isEmpty else { return }
        DashboardPresentationCoordinator.shared.showDashboard()
        loadNativeAuthCallback(code: code, attempt: 0)
    }

    private func loadNativeAuthCallback(code: String, attempt: Int) {
        if let webView,
           var components = URLComponents(string: Constants.serverBaseURL + "/auth/callback") {
            components.queryItems = [
                URLQueryItem(name: "insforge_code", value: code),
                URLQueryItem(name: "app", value: "1"),
            ]
            if let url = components.url {
                webView.load(URLRequest(url: url))
            }
            return
        }
        guard attempt < 20 else { return }
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 250_000_000)
            self?.loadNativeAuthCallback(code: code, attempt: attempt + 1)
        }
    }

    /// Normalizes `limits` / `/limits` / `/limits?app=1` into a route and rejects
    /// anything that could leave the local SPA.
    static func sanitizedPagePath(_ rawPath: String) -> String? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains("://"),
              !trimmed.contains(" "),
              !trimmed.contains("\n") else { return nil }
        return trimmed.hasPrefix("/") ? trimmed : "/" + trimmed
    }

    /// Absolute URL for a dashboard route. Keeps the `app=1` embed flag the
    /// native host always loads with (`App.jsx` reads it via `isNativeApp()`).
    private static func url(forPagePath path: String) -> URL? {
        let route = path.contains("?") ? path : path + "?app=1"
        return URL(string: Constants.serverBaseURL + route)
    }

    /// Route path without its query string — what `location.pathname` must equal
    /// after an in-place navigation.
    private static func pathname(of route: String) -> String {
        route.split(separator: "?", maxSplits: 1).first.map(String.init) ?? route
    }

    private static func javascriptString(_ value: String) -> String {
        value
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "'", with: "\\'")
            .replacingOccurrences(of: "\n", with: "\\n")
            .replacingOccurrences(of: "\r", with: "\\r")
    }

    private func applyPageNavigation(_ path: String) {
        guard let target = Self.url(forPagePath: path) else { return }
        // A window that is still loading (cold start), parked on the load-failure
        // overlay, or not on the local origin has no live SPA document to push
        // into: load the route directly and let `didFinish` settle the overlay.
        guard let webView, !webView.isLoading, loadFailureOverlay == nil,
              let currentURL = webView.url, isLocalDashboardURL(currentURL) else {
            pendingPagePath = path
            if loadFailureOverlay != nil {
                dismissLoadFailureOverlay()
                retryCount = 0
                if let container = window?.contentView { installLoadingOverlay(in: container) }
            }
            loadDashboard(target)
            return
        }
        navigateInPlace(to: path, target: target)
    }

    /// Pushes a route into the live SPA. `didFinish` never fires for a pushState
    /// navigation, so success is asserted from JS (`location.pathname`); anything
    /// other than `ok` falls back to a real document load.
    private func navigateInPlace(to path: String, target: URL) {
        guard let webView else { return }
        let route = Self.javascriptString(path)
        let expected = Self.javascriptString(Self.pathname(of: path))
        let script = """
        (function(route, expected){
          try {
            if (!window.history || !window.history.pushState) return 'unsupported';
            var state = window.history.state;
            var index = state && typeof state.idx === 'number' ? state.idx : 0;
            window.history.pushState(
              { usr: null, key: 'native-' + Date.now().toString(36), idx: index + 1 },
              '',
              route
            );
            window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
            return window.location.pathname === expected ? 'ok' : 'mismatch:' + window.location.pathname;
          } catch (error) {
            return 'error:' + error;
          }
        })('\(route)', '\(expected)')
        """
        webView.evaluateJavaScript(script) { [weak self] result, error in
            guard let self else { return }
            let outcome = result as? String ?? ""
            self.pendingPagePath = nil
            guard error == nil, outcome == "ok" else {
                // pushState was refused (e.g. the document changed under us):
                // fall back to a real document load so the page still opens.
                self.loadDashboard(target)
                return
            }
        }
    }

    /// Applies a route queued while the window had no live SPA document.
    private func applyPendingPageNavigation() {
        guard let pending = pendingPagePath,
              let webView,
              let currentURL = webView.url,
              isLocalDashboardURL(currentURL),
              let target = Self.url(forPagePath: pending) else { return }
        // The document that just loaded may already be the requested route (the
        // cold-start path loads it directly): do not stack a duplicate entry.
        if currentURL.path == Self.pathname(of: pending) {
            pendingPagePath = nil
            return
        }
        navigateInPlace(to: pending, target: target)
    }

    private func loadDashboard(_ url: URL) {
        guard dashboardNavigationAllowed else {
            pendingDashboardURL = url
            return
        }
        pendingDashboardURL = nil
        var request = URLRequest(url: url)
        if let profile = NativeQAProfile.current {
            request.setValue(profile.serverChallenge, forHTTPHeaderField: "X-TokenTracker-QA-Challenge")
        }
        webView?.load(request)
    }

    /// Match dashboard light/dark so native glass / `NSVisualEffectView` + window chrome follow the web theme.
    /// - `theme`: `"system"` | `"light"` | `"dark"` (matches `tokentracker-theme` in `localStorage`).
    func applyChromeAppearance(theme: String, resolvedIsDark: Bool) {
        switch theme {
        case "system":
            chromeFollowsSystem = true
            window?.appearance = nil
        case "light":
            chromeFollowsSystem = false
            window?.appearance = NSAppearance(named: .aqua)
        case "dark":
            chromeFollowsSystem = false
            window?.appearance = NSAppearance(named: .darkAqua)
        default:
            chromeFollowsSystem = false
            window?.appearance = NSAppearance(named: resolvedIsDark ? .darkAqua : .aqua)
        }
        registerEffectiveAppearanceObserverIfNeeded()
        // When switching to system, immediately push the current system appearance to the frontend.
        // KVO only fires on appearance changes, so light/dark -> system does not fire if the system appearance is unchanged.
        if chromeFollowsSystem {
            DispatchQueue.main.async { [weak self] in
                self?.pushCurrentSystemAppearanceToWeb()
            }
        }
    }

    /// Pushes the current system appearance to the frontend regardless of `chromeFollowsSystem`,
    /// keeping the frontend module-level cache (`getCachedNativeSystemDark`) current.
    func pushCurrentSystemAppearanceToWeb() {
        let isDark = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        pushSystemAppearanceToWeb(isDark: isDark)
    }

    /// Always registers one KVO observer, independent of `chromeFollowsSystem`:
    /// - If the user changes system appearance while manually pinned to light/dark, the frontend cache still updates.
    /// - When switching back to system, the frontend already has the correct value without an async round trip.
    private func registerEffectiveAppearanceObserverIfNeeded() {
        guard effectiveAppearanceObservation == nil else { return }
        // `NSApp.effectiveAppearance` follows the system when NSApp.appearance is nil.
        // AppKit docs recommend observing it with KVO for light/dark changes.
        effectiveAppearanceObservation = NSApp.observe(\.effectiveAppearance, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async {
                self?.pushCurrentSystemAppearanceToWeb()
            }
        }
    }

    private func pushSystemAppearanceToWeb(isDark: Bool) {
        // Upstream TT #1113 (2026-11-13): only write the class directly when the
        // dashboard follows the system. When the user pinned light/dark in the
        // page (`tokentracker-theme`), a direct write would hijack the pinned
        // theme; the event alone refreshes the frontend cache.
        let js = """
        (function(){
          var d = \(isDark ? "true" : "false");
          try {
            var t = localStorage.getItem('tokentracker-theme') || 'system';
            if (t === 'system') {
              if (d) { document.documentElement.classList.add('dark'); } else { document.documentElement.classList.remove('dark'); }
            }
          } catch (e) {}
          window.dispatchEvent(new CustomEvent('native:systemAppearanceChanged', { detail: { isDark: d } }));
        })();
        """
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func syncChromeAppearanceFromWebView() {
        let js = """
        (function(){
          try {
            var t = localStorage.getItem('tokentracker-theme') || 'system';
            var d = document.documentElement.classList.contains('dark');
            return JSON.stringify({ theme: t, isDark: d });
          } catch (e) {
            return JSON.stringify({ theme: 'system', isDark: false });
          }
        })()
        """
        webView?.evaluateJavaScript(js) { [weak self] result, _ in
            guard let self,
                  let json = result as? String,
                  let data = json.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let theme = obj["theme"] as? String,
                  let isDark = obj["isDark"] as? Bool else { return }
            applyChromeAppearance(theme: theme, resolvedIsDark: isDark)
        }
    }

    /// Main content white-card radius: approximates concentric rounding with the visible window corner
    /// (outer radius minus gutter), then writes `--tt-main-card-radius`.
    private func injectMainCardCornerRadius() {
        let px = DashboardChromeMetrics.mainCardCornerRadiusPixels
        let js = "document.documentElement.style.setProperty('--tt-main-card-radius', '\(px)px');"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    // MARK: - Loading Overlay

    private func makeLoadingOverlay() -> NSView {
        let overlay = PassthroughOverlayView()
        overlay.wantsLayer = true
        overlay.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor

        // Base size is about 60x64pt; scaling by 1.2x gives about 72x76.8.
        let hosting = NSHostingController(
            rootView: AnyView(
                ClawdCompanionView.LoadingMascotView()
                    .scaleEffect(1.2)
                    .frame(width: 72, height: 76.8)
            )
        )
        self.loadingHostingController = hosting
        hosting.view.translatesAutoresizingMaskIntoConstraints = false
        hosting.view.wantsLayer = true
        hosting.view.layer?.contentsScale = NSScreen.main?.backingScaleFactor ?? 2.0
        overlay.addSubview(hosting.view)

        let label = NSTextField(labelWithString: "Loading Dashboard…")
        label.font = .systemFont(ofSize: 13)
        label.textColor = .secondaryLabelColor
        label.translatesAutoresizingMaskIntoConstraints = false
        overlay.addSubview(label)

        NSLayoutConstraint.activate([
            hosting.view.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
            hosting.view.centerYAnchor.constraint(equalTo: overlay.centerYAnchor, constant: -12),
            hosting.view.widthAnchor.constraint(equalToConstant: 72),
            hosting.view.heightAnchor.constraint(equalToConstant: 76.8),
            label.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
            label.topAnchor.constraint(equalTo: hosting.view.bottomAnchor, constant: 8),
        ])
        return overlay
    }

    private func installLoadingOverlay(in container: NSView) {
        guard loadingOverlay == nil else { return }
        let overlay = makeLoadingOverlay()
        overlay.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(overlay)
        NSLayoutConstraint.activate([
            overlay.topAnchor.constraint(equalTo: container.topAnchor),
            overlay.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            overlay.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            overlay.trailingAnchor.constraint(equalTo: container.trailingAnchor),
        ])
        loadingOverlay = overlay
    }

    private func dismissLoadingOverlay() {
        guard let overlay = loadingOverlay else { return }
        // Keep drawsBackground false so native glass / vibrancy shows through non-painted areas (sidebar + window chrome).
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.3
            overlay.animator().alphaValue = 0
        } completionHandler: { [weak self] in
            overlay.removeFromSuperview()
            self?.loadingOverlay = nil
            self?.loadingHostingController = nil
        }
    }

    // MARK: - Load Failure

    /// Replaces the loading overlay with an actionable error once the retry
    /// budget is spent. The previous silent `return` left the mascot spinning
    /// forever with no way back inside the app (issue #557).
    private func presentLoadFailure(reason: String) {
        guard let container = window?.contentView else { return }
        dismissLoadingOverlay()
        dismissLoadFailureOverlay()

        let hosting = NSHostingController(
            rootView: AnyView(
                DashboardLoadFailureView(reason: reason) { [weak self] in
                    self?.reload()
                }
            )
        )
        let overlay = hosting.view
        overlay.wantsLayer = true
        overlay.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
        overlay.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(overlay)
        NSLayoutConstraint.activate([
            overlay.topAnchor.constraint(equalTo: container.topAnchor),
            overlay.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            overlay.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            overlay.trailingAnchor.constraint(equalTo: container.trailingAnchor),
        ])
        loadFailureOverlay = overlay
        loadFailureHostingController = hosting
    }

    private func dismissLoadFailureOverlay() {
        loadFailureOverlay?.removeFromSuperview()
        loadFailureOverlay = nil
        loadFailureHostingController = nil
    }

    /// Single failure path for both provisional and committed navigation errors.
    private func handleNavigationFailure(_ error: Error) {
        // `stopLoading()` and ordinary navigation replacement report a cancel;
        // neither means the dashboard is unreachable.
        if (error as NSError).code == NSURLErrorCancelled { return }
        retryCount += 1
        guard retryCount <= maxRetries else {
            presentLoadFailure(reason: error.localizedDescription)
            return
        }
        let delay = min(Double(retryCount) * 2, 10)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self, let url = URL(string: Constants.serverBaseURL + "?app=1") else { return }
            self.loadDashboard(url)
        }
    }

    /// Requests a close only when the Dashboard is currently visible.
    /// Returning whether a close began lets Cmd+Q fall back to a real app quit
    /// when the menu-bar agent has no Dashboard window to close.
    @discardableResult
    func closeWindow() -> Bool {
        guard let window, window.isVisible else { return false }
        window.performClose(nil)
        return true
    }

    // MARK: - NSWindowDelegate

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard sender === window else { return true }
        return DashboardPresentationCoordinator.shared.dashboardWindowShouldClose()
    }

    func windowWillClose(_ notification: Notification) {
        guard let closingWindow = notification.object as? NSWindow,
              closingWindow === window else { return }
        DashboardPresentationCoordinator.shared.dashboardWindowWillClose()
        releaseDashboardResources(closingWindow: closingWindow)
    }

    private func releaseDashboardResources(closingWindow: NSWindow) {
        guard closingWindow === window else { return }

        if let webView {
            webView.stopLoading()
            webView.navigationDelegate = nil
            webView.uiDelegate = nil
            webView.configuration.userContentController.removeScriptMessageHandler(forName: "nativeBridge")
            webView.removeFromSuperview()
        }
        if NativeQAProfile.current == nil { NativeBridge.shared.webView = nil }
        closingWindow.delegate = nil
        closingWindow.contentView = nil
        loadingOverlay = nil
        loadingHostingController = nil
        loadFailureOverlay = nil
        loadFailureHostingController = nil
        pendingDashboardURL = nil
        self.webView = nil
        self.window = nil
    }

    // MARK: - WKScriptMessageHandler

    nonisolated func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        let name = message.name
        let body = message.body
        let sourceURL = message.frameInfo.request.url
        let mainFrame = message.frameInfo.isMainFrame
        let sender = message.webView
        Task { @MainActor [weak self] in
            self?.handleScriptMessage(name: name, body: body, sourceURL: sourceURL, mainFrame: mainFrame, sender: sender)
        }
    }

    private func handleScriptMessage(name: String, body: Any, sourceURL: URL?, mainFrame: Bool, sender: WKWebView?) {
        if name == "nativeBridge", let message = body as? [String: Any],
           message["type"] as? String == "saveLocalUsageExport", let sender {
            // Local snapshot export only; the hosted cloud-export message is gone
            // (hosted-only, no cloud in TT-Plus).
            let expected = NativeQAProfile.current?.baseURL ?? URL(string: Constants.serverBaseURL)!
            let permitted = UsageExport.permitsSource(sourceURL, current: webView?.url, expected: expected,
                                                      mainFrame: mainFrame, ownWebView: sender === webView)
            NativeBridge.shared.saveLocalUsageExport(message: message, source: sender, permitted: permitted)
            return
        }
        if let profile = NativeQAProfile.current {
            guard name == "nativeBridge", mainFrame, let sourceURL, isLocalDashboardURL(sourceURL),
                  let message = body as? [String: Any], profile.permitsNativeMessage(message) else {
                let rejected = body as? [String: Any]
                let rawType = rejected?["type"] as? String ?? ""
                let rawKey = rejected?["key"] as? String ?? ""
                let safeType = ["getSettings", "getSystemAppearance", "getPetSettings", "getNotificationStatus", "setChromeAppearance", "setSetting", "action"].contains(rawType) ? rawType : "unknown"
                let safeKey = ["locale", "currency", "currencySymbol", "exchangeRate", "tokenUnitSystem"].contains(rawKey) ? rawKey : "unknown"
                NSLog("Native QA guard rejected channelOK=%d mainFrame=%d sourcePresent=%d localOrigin=%d type=%@ key=%@", name == "nativeBridge", mainFrame, sourceURL != nil,
                      sourceURL.map { isLocalDashboardURL($0) } ?? false, safeType, safeKey)
                fatalError("Native QA script message rejected")
            }
            NativeBridge.shared.webView = webView
            NativeBridge.shared.handle(message: message)
            return
        }
        if name == "nativeBridge" {
            NativeBridge.shared.handle(message: body)
        }
    }

    /// Open the dashboard and navigate directly to the Settings page.
    /// Shares `presentPage(path:)` so ⌘, and the 页面 menu behave identically
    /// (one window, in-place SPA navigation, no reload flash).
    func showSettings() {
        presentPage(path: DashboardPage.settings.path)
    }

    private func openExternalURL(_ url: URL) {
        if let profile = NativeQAProfile.current {
            Task { @MainActor in
                guard await profile.approveExternalURL(url) else { fatalError("Native QA external URL rejected") }
                Self.openInPreferredBrowser(url)
            }
        } else { Self.openInPreferredBrowser(url) }
    }

    private static func openInPreferredBrowser(_ url: URL) {
        let opener = Process()
        opener.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        // Edge/Safari can swallow a cold-start URL on this macOS build; Chrome
        // reliably lands it and supports passkeys.
        let chrome = URL(fileURLWithPath: "/Applications/Google Chrome.app")
        opener.arguments = FileManager.default.fileExists(atPath: chrome.path)
            ? ["-a", "Google Chrome", url.absoluteString]
            : [url.absoluteString]
        try? opener.run()
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            openExternalURL(url)
        }
        return nil
    }

    /// WKWebView never opens a picker for `<input type="file">` on its own — without
    /// this delegate method the dashboard's pet/skill import buttons silently no-op.
    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        guard NativeQAProfile.current == nil else { completionHandler(nil); return }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        let finish: (NSApplication.ModalResponse) -> Void = { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
        if let window {
            panel.beginSheetModal(for: window, completionHandler: finish)
        } else {
            finish(panel.runModal())
        }
    }

    // MARK: - WKNavigationDelegate

    private func isLocalDashboardURL(_ url: URL) -> Bool {
        if let profile = NativeQAProfile.current {
            return url.scheme == "http" && url.host == "127.0.0.1" && url.port == profile.baseURL.port &&
                url.user == nil && url.password == nil
        }
        return url.host == "localhost" || url.host == "127.0.0.1"
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        // The dashboard's Local data export saves snapshot/full-backup blobs via
        // `URL.createObjectURL` + `<a download>.click()`. A download-attribute
        // click must become a WKDownload here: without this branch WebKit treats
        // the blob URL as an ordinary navigation, which renders the raw snapshot
        // in place of the dashboard (and never writes a file).
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        // Allow local dashboard navigation
        if isLocalDashboardURL(url) {
            decisionHandler(.allow)
            return
        }
        if let profile = NativeQAProfile.current {
            if url.absoluteString == "about:blank" { decisionHandler(.allow); return }
            guard profile.permitsExternalURL(url) else { fatalError("Native QA navigation rejected") }
            openExternalURL(url)
            decisionHandler(.cancel)
            return
        }

        let isMainFrameNavigation = navigationAction.targetFrame?.isMainFrame ?? true
        // OAuth hand-off: provider pages (GitHub, the Supabase auth host) must
        // run in the real browser so passkeys and 2FA work. The provider then
        // redirects to tokentracker://auth/callback and the host loads the local
        // callback with the code (same contract as TokenTrackerWin).
        if url.scheme == "https", let host = url.host, isMainFrameNavigation,
           host == "github.com" || host == "www.github.com" || host.hasSuffix(".supabase.co") {
            openExternalURL(url)
            decisionHandler(.cancel)
            return
        }
        // Only promote top-level user clicks to the system browser. Subframe
        // clicks (e.g. the Cloud IP Check iframe) should stay inside the
        // iframe so embedded tools can navigate normally.
        if (url.scheme == "http" || url.scheme == "https"),
           navigationAction.navigationType == .linkActivated,
           isMainFrameNavigation {
            openExternalURL(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    /// A response WebKit cannot render (e.g. an `application/gzip` attachment)
    /// is a download, not a page. Everything renderable keeps the previous
    /// behaviour (allow), so dashboard navigation is unchanged.
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if !navigationResponse.canShowMIMEType {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    // MARK: - WKDownloadDelegate

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        adoptDownload(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        adoptDownload(download)
    }

    private func adoptDownload(_ download: WKDownload) {
        if !activeDownloads.contains(where: { $0 === download }) {
            activeDownloads.append(download)
        }
        download.delegate = self
    }

    /// Same destination as WebView2's default download handling on Windows and
    /// the retired native export IPC: the user's Downloads folder. Native QA
    /// builds stay inside their sandbox run directory.
    private func downloadsDirectory() -> URL? {
        if let profile = NativeQAProfile.current {
            let directory = URL(fileURLWithPath: profile.runDirectory).appendingPathComponent("Downloads", isDirectory: true)
            do {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                        attributes: [.posixPermissions: 0o700])
                return directory
            } catch {
                return nil
            }
        }
        return try? FileManager.default.url(for: .downloadsDirectory, in: .userDomainMask,
                                            appropriateFor: nil, create: true)
    }

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        guard let directory = downloadsDirectory() else {
            // Cancelling here surfaces through didFailWithError, which shows the
            // failure alert instead of silently dropping the export.
            completionHandler(nil)
            return
        }
        let filename = Self.sanitizedDownloadFilename(suggestedFilename)
        completionHandler(Self.uniqueDestination(in: directory, filename: filename))
    }

    func downloadDidFinish(_ download: WKDownload) {
        activeDownloads.removeAll { $0 === download }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        activeDownloads.removeAll { $0 === download }
        // Same convention as the in-window load failure: never fail silently.
        let alert = NSAlert()
        alert.messageText = "Download failed"
        alert.informativeText = error.localizedDescription
        alert.alertStyle = .warning
        alert.addButton(withTitle: "OK")
        if let window {
            alert.beginSheetModal(for: window, completionHandler: nil)
        } else {
            alert.runModal()
        }
    }

    private static func sanitizedDownloadFilename(_ suggested: String) -> String {
        let invalid = CharacterSet(charactersIn: "/\\:*?\"<>|")
        let cleaned = suggested.components(separatedBy: invalid).joined()
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let base = cleaned.isEmpty || cleaned.hasPrefix(".") ? "tokentracker-export" : cleaned
        return String(base.prefix(180))
    }

    private static func uniqueDestination(in directory: URL, filename: String) -> URL {
        let base = directory.appendingPathComponent(filename)
        guard FileManager.default.fileExists(atPath: base.path) else { return base }
        let ext = base.pathExtension
        let stem = base.deletingPathExtension().lastPathComponent
        for index in 1..<1000 {
            let name = ext.isEmpty ? "\(stem)-\(index)" : "\(stem)-\(index).\(ext)"
            let candidate = directory.appendingPathComponent(name)
            if !FileManager.default.fileExists(atPath: candidate.path) { return candidate }
        }
        return base
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        retryCount = 0
        dismissLoadFailureOverlay()
        // Disable text selection and leave top spacing for the transparent titlebar.
        let css = """
            * { -webkit-user-select: none !important; } \
            input, textarea { -webkit-user-select: text !important; } \
            .native-app header { padding-top: 36px !important; } \
            ::-webkit-scrollbar { display: none !important; }
            """
        let escapedCSS = css
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "'", with: "\\'")
            .replacingOccurrences(of: "\n", with: " ")
        let js = "document.documentElement.classList.add('native-app');var s=document.createElement('style');s.textContent='\(escapedCSS)';document.head.appendChild(s);"
        webView.evaluateJavaScript(js)

        // Wait for next animation frame so the page has actually painted before dismissing overlay
        let waitForPaint = "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))).then(() => 'ready')"
        webView.evaluateJavaScript(waitForPaint) { [weak self] _, _ in
            DispatchQueue.main.async {
                self?.syncChromeAppearanceFromWebView()
                // After the page is ready, immediately push the current system appearance into the
                // module-level cache so switching to system later can read the correct value synchronously.
                self?.pushCurrentSystemAppearanceToWeb()
                self?.injectMainCardCornerRadius()
                self?.dismissLoadingOverlay()
                // A 页面 menu click / deep link that arrived while the shell was
                // still loading lands here: push the queued route into the now
                // live document instead of starting a second full load.
                self?.applyPendingPageNavigation()
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        handleNavigationFailure(error)
    }

    /// A main document that started loading and then failed leaves the loading
    /// overlay up just as a provisional failure does, so it takes the same path.
    func webView(
        _ webView: WKWebView,
        didFail navigation: WKNavigation!,
        withError error: Error
    ) {
        handleNavigationFailure(error)
    }
}

// MARK: - Titlebar Drag View

/// Transparent view overlaying the titlebar area to enable window dragging
/// while WKWebView is fullSizeContentView.
private final class TitlebarDragView: NSView {
    override var mouseDownCanMoveWindow: Bool { true }

    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }
}

/// Visual-only overlay for the initial dashboard load.
///
/// WKWebView navigation can swap the page under it while this overlay is
/// fading or waiting to be removed. Keeping it out of hit-testing prevents a
/// transparent stale overlay from swallowing button clicks in the WebView.
private final class PassthroughOverlayView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        nil
    }
}
