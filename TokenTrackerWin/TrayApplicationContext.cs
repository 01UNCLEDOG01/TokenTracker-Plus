using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Text.Json.Nodes;
using Microsoft.Win32;

namespace TokenTrackerWin;

/// <summary>
/// The resident tray controller — Windows counterpart of
/// <c>StatusBarController.swift</c>. Owns the NotifyIcon, the right-click menu,
/// the server lifecycle, the usage poller and the (lazily created) dashboard window.
/// </summary>
internal sealed class TrayApplicationContext : ApplicationContext
{
    private readonly System.Windows.Threading.Dispatcher _uiDispatcher =
        System.Windows.Application.Current?.Dispatcher
        ?? System.Windows.Threading.Dispatcher.CurrentDispatcher;
    private readonly NotifyIcon _trayIcon;
    private readonly ServerManager _server = new();
    private readonly WidgetWebViewEnvironment _widgetWebViewEnvironment = new();
    private readonly UsagePoller _poller;
    private DashboardWindow? _dashboard;
    private PetWindow? _petWindow;
    private QuotaWidgetWindow? _quotaWindow;
    private readonly ToolStripMenuItem _quotaItem;
    private MonitorWidgetWindow? _monitorWindow;
    private readonly ToolStripMenuItem _monitorItem;
    private readonly ContextMenuStrip _monitorMenu;
    private readonly ToolStripMenuItem _monitorOpenItem;
    private readonly ToolStripMenuItem _monitorSyncItem;
    private readonly ToolStripMenuItem _monitorIslandModeItem;
    private readonly ToolStripMenuItem _monitorFloatModeItem;
    private readonly ToolStripMenuItem _monitorHideItem;
    private readonly ToolStripMenuItem _trayStyleItem;
    private readonly ToolStripMenuItem _trayStyleCat;
    private readonly ToolStripMenuItem _trayStyleMascot;
    private readonly ToolStripMenuItem _trayStyleLightning;
    private string _trayStyle = "cat";
    private readonly Icon?[] _catDarkIcons = new Icon?[5];
    private readonly Icon?[] _catLightIcons = new Icon?[5];
    private Icon? _appIcon;
    private Icon? _classicLightningDark;
    private Icon? _classicLightningLight;
    private readonly System.Windows.Forms.Timer _trayAnimTimer = new() { Interval = 400 };
    private int _catFrameIndex;
    private DateTime _sprintUntil = DateTime.MinValue;
    private FileSystemWatcher? _queueWatcher;

    private readonly ContextMenuStrip _menu;
    private readonly TrayMenuRenderer _menuRenderer;
    private readonly ToolStripMenuItem _summaryItem;
    private readonly ToolStripMenuItem _openDashboardItem;
    private readonly ToolStripMenuItem _syncItem;
    private readonly ToolStripMenuItem _petItem;
    private readonly ToolStripMenuItem _petSizeItem;
    private readonly ToolStripMenuItem _petSizeSmall;
    private readonly ToolStripMenuItem _petSizeMedium;
    private readonly ToolStripMenuItem _petSizeLarge;
    private readonly ToolStripMenuItem _petCharacterItem;
    private readonly ToolStripMenuItem _petCharacterClawd;
    private readonly ToolStripMenuItem _petCharacterSprout;
    private readonly ToolStripMenuItem _petCharacterByte;
    private readonly ToolStripMenuItem _petCharacterEmber;
    private readonly ToolStripMenuItem _petCharacterBot;
    private readonly ToolStripMenuItem _startupItem;
    private readonly ToolStripMenuItem _checkUpdatesItem;

    // Right-click-the-pet context menu (separate ToolStrip items — an item can't
    // live in two menus at once).
    private readonly ContextMenuStrip _petMenu;
    private readonly ToolStripMenuItem _petCtxOpen;
    private readonly ToolStripMenuItem _petCtxSync;
    private readonly ToolStripMenuItem _petCtxSizeItem;
    private readonly ToolStripMenuItem _petCtxSizeSmall;
    private readonly ToolStripMenuItem _petCtxSizeMedium;
    private readonly ToolStripMenuItem _petCtxSizeLarge;
    private readonly ToolStripMenuItem _petCtxCharacterItem;
    private readonly ToolStripMenuItem _petCtxCharacterClawd;
    private readonly ToolStripMenuItem _petCtxCharacterSprout;
    private readonly ToolStripMenuItem _petCtxCharacterByte;
    private readonly ToolStripMenuItem _petCtxCharacterEmber;
    private readonly ToolStripMenuItem _petCtxCharacterBot;
    private readonly ToolStripMenuItem _petCtxClose;
    private readonly ToolStripMenuItem _starItem;
    private readonly ToolStripMenuItem _quitItem;

    private UsagePoller.UsageStats? _lastStats;
    private string? _lastLimitsJson;
    private bool _isSyncing;
    private string _localePreference = NativeLocalization.CurrentPreference;
    private string _themePreference = NativeTheme.CurrentPreference;
    private TrayStrings _strings = TrayStrings.For(NativeLocalization.CurrentResolvedLocale);
    private TrayMenuRenderer.Palette _menuPalette =
        TrayMenuRenderer.PaletteFor(NativeTheme.ResolveIsLight(NativeTheme.CurrentPreference));
    private Font? _menuFont;
    private Font? _summaryFont;

    private readonly UpdateChecker _updateChecker = new();
    private UpdateStrings _updateStrings = UpdateStrings.For(NativeLocalization.CurrentResolvedLocale);

    // Theme and tray state refresh independently of WebView script execution.
    private readonly System.Windows.Forms.Timer _refreshTimer = new() { Interval = 2000 };
    // Background cloud sync cadence. The server enforces its own upload
    // interval (the sync command honours next_allowed_at / sync_interval_seconds),
    // so this timer only decides how often the machine wakes up to scan the
    // local sources and push. Every cycle is a full local scan (measured ~51s
    // on this machine) and it evicts the cross-device aggregate cache on the
    // cloud, so a shorter cadence only burns CPU and makes the account view
    // colder. Ten minutes keeps the cross-device view within ~15 minutes
    // (upload cadence + the 5 minute aggregate cache) while the local view
    // stays live.
    private const int BackgroundSyncIntervalMs = 10 * 60 * 1000;
    private const int InitialSyncFallbackMs = 15_000;
    private const int SignedInSyncDelayMs = 2_500;
    private readonly System.Windows.Forms.Timer _syncTimer = new() { Interval = BackgroundSyncIntervalMs };
    private readonly System.Windows.Forms.Timer _initialSyncTimer = new() { Interval = InitialSyncFallbackMs };
    private DashboardWindow.CloudUsageSyncIntent? _lastCloudUsageSyncIntent;
    // Coalesce timer, menu, and poller callbacks into the latest summary.
    private Task? _summaryRefreshTask;
    private bool _summaryRefreshRequested;
    private (string Symbol, decimal Rate) _summaryCurrency = Currency.ReadPersisted() ?? ("$", 1m);
    private int _currencyReadRevision;

    public TrayApplicationContext(bool showPetOnLaunch = false)
    {
        _poller = new UsagePoller(() => _server.BaseUrl);
        SystemEvents.UserPreferenceChanged += OnSystemUserPreferenceChanged;
        _menuRenderer = new TrayMenuRenderer(_menuPalette);

        _summaryItem = CreateMenuItem("", (_, _) => OpenDashboard());
        _openDashboardItem = CreateMenuItem("", (_, _) => OpenDashboard());
        _syncItem = CreateMenuItem("", (_, _) => _server.TriggerSync());
        _quotaItem = CreateMenuItem("", (_, _) => ToggleQuota());
        _monitorItem = CreateMenuItem("", (_, _) => ToggleMonitor());
        _petItem = CreateMenuItem("", (_, _) => TogglePet());
        _petSizeSmall = CreateMenuItem("", (_, _) => SetPetSize(PetWindow.SizeSmall));
        _petSizeMedium = CreateMenuItem("", (_, _) => SetPetSize(PetWindow.SizeMedium));
        _petSizeLarge = CreateMenuItem("", (_, _) => SetPetSize(PetWindow.SizeLarge));
        _petSizeItem = CreateMenuItem("", (_, _) => { });
        _petSizeItem.DropDownItems.Add(_petSizeSmall);
        _petSizeItem.DropDownItems.Add(_petSizeMedium);
        _petSizeItem.DropDownItems.Add(_petSizeLarge);
        StyleSubmenu(_petSizeItem.DropDown);
        _petCharacterClawd = CreateMenuItem("", (_, _) => SetPetCharacter(PetWindow.CharacterClawd));
        _petCharacterBot = CreateMenuItem("", (_, _) => SetPetCharacter(PetWindow.CharacterBot));
        _petCharacterSprout = CreateMenuItem("", (_, _) => SetPetCharacter(PetWindow.CharacterSprout));
        _petCharacterByte = CreateMenuItem("", (_, _) => SetPetCharacter(PetWindow.CharacterByte));
        _petCharacterEmber = CreateMenuItem("", (_, _) => SetPetCharacter(PetWindow.CharacterEmber));
        _petCharacterItem = CreateMenuItem("", (_, _) => { });
        _petCharacterItem.DropDownItems.AddRange([
            _petCharacterClawd, _petCharacterBot, _petCharacterSprout, _petCharacterByte, _petCharacterEmber]);
        StyleSubmenu(_petCharacterItem.DropDown);

        // Pet right-click context menu: open/close dashboard / size / close pet.
        // The first item toggles the dashboard; its label flips to "Close" while it's open.
        _petCtxOpen = CreateMenuItem("", (_, _) => ToggleDashboard());
        _petCtxSync = CreateMenuItem("", (_, _) => _server.TriggerSync());
        _petCtxSizeSmall = CreateMenuItem("", (_, _) => SetPetSize(PetWindow.SizeSmall));
        _petCtxSizeMedium = CreateMenuItem("", (_, _) => SetPetSize(PetWindow.SizeMedium));
        _petCtxSizeLarge = CreateMenuItem("", (_, _) => SetPetSize(PetWindow.SizeLarge));
        _petCtxSizeItem = CreateMenuItem("", (_, _) => { });
        _petCtxSizeItem.DropDownItems.Add(_petCtxSizeSmall);
        _petCtxSizeItem.DropDownItems.Add(_petCtxSizeMedium);
        _petCtxSizeItem.DropDownItems.Add(_petCtxSizeLarge);
        _petCtxCharacterClawd = CreateMenuItem("", (_, _) => SetPetCharacter(PetWindow.CharacterClawd));
        _petCtxCharacterBot = CreateMenuItem("", (_, _) => SetPetCharacter(PetWindow.CharacterBot));
        _petCtxCharacterSprout = CreateMenuItem("", (_, _) => SetPetCharacter(PetWindow.CharacterSprout));
        _petCtxCharacterByte = CreateMenuItem("", (_, _) => SetPetCharacter(PetWindow.CharacterByte));
        _petCtxCharacterEmber = CreateMenuItem("", (_, _) => SetPetCharacter(PetWindow.CharacterEmber));
        _petCtxCharacterItem = CreateMenuItem("", (_, _) => { });
        _petCtxCharacterItem.DropDownItems.AddRange([
            _petCtxCharacterClawd, _petCtxCharacterBot, _petCtxCharacterSprout, _petCtxCharacterByte, _petCtxCharacterEmber]);
        _petCtxClose = CreateMenuItem("", (_, _) => ClosePet());
        _petMenu = new ContextMenuStrip
        {
            AllowTransparency = true,
            DropShadowEnabled = false,
            Renderer = _menuRenderer,
            BackColor = _menuPalette.MenuBackground,
            ForeColor = _menuPalette.Text,
            Padding = new Padding(6),
            ShowCheckMargin = true,
            ShowImageMargin = false,
        };
        _petMenu.Items.Add(_petCtxOpen);
        _petMenu.Items.Add(_petCtxSync);
        _petMenu.Items.Add(_petCtxSizeItem);
        _petMenu.Items.Add(_petCtxCharacterItem);
        _petMenu.Items.Add(CreateSeparator());
        _petMenu.Items.Add(_petCtxClose);
        StyleSubmenu(_petCtxSizeItem.DropDown);
        StyleSubmenu(_petCtxCharacterItem.DropDown);
        _petMenu.Opened += (_, _) => TrayMenuRenderer.ApplyRoundedRegion(_petMenu);
        _petMenu.SizeChanged += (_, _) => TrayMenuRenderer.ApplyRoundedRegion(_petMenu);
        _petMenu.Opening += (_, _) => { RebuildCustomPetMenus(); UpdatePetSizeChecks(); UpdatePetCharacterChecks(); UpdatePetDashboardItem(); };

        // Token Monitor right-click menu: same chrome as the tray, own items
        // (an item can't live in two menus at once).
        _monitorOpenItem = CreateMenuItem("", (_, _) => OpenDashboard());
        _monitorSyncItem = CreateMenuItem("", (_, _) => _server.TriggerSync());
        _monitorIslandModeItem = CreateMenuItem("", (_, _) => SetMonitorIslandMode(true));
        _monitorFloatModeItem = CreateMenuItem("", (_, _) => SetMonitorIslandMode(false));
        _monitorHideItem = CreateMenuItem("", (_, _) => ToggleMonitor());
        _monitorMenu = new ContextMenuStrip
        {
            AllowTransparency = true,
            DropShadowEnabled = false,
            Renderer = _menuRenderer,
            BackColor = _menuPalette.MenuBackground,
            ForeColor = _menuPalette.Text,
            Padding = new Padding(6),
            ShowCheckMargin = true,
            ShowImageMargin = false,
        };
        _monitorMenu.Items.Add(_monitorOpenItem);
        _monitorMenu.Items.Add(_monitorSyncItem);
        _monitorMenu.Items.Add(CreateSeparator());
        _monitorMenu.Items.Add(_monitorIslandModeItem);
        _monitorMenu.Items.Add(_monitorFloatModeItem);
        _monitorMenu.Items.Add(CreateSeparator());
        _monitorMenu.Items.Add(_monitorHideItem);

        _trayStyleCat = CreateMenuItem("", (_, _) => SetTrayStyle("cat"));
        _trayStyleMascot = CreateMenuItem("", (_, _) => SetTrayStyle("mascot"));
        _trayStyleLightning = CreateMenuItem("", (_, _) => SetTrayStyle("lightning"));
        _trayStyleItem = CreateMenuItem("", (_, _) => { });
        _trayStyleItem.DropDownItems.AddRange([_trayStyleCat, _trayStyleMascot, _trayStyleLightning]);
        StyleSubmenu(_trayStyleItem.DropDown);
        _trayStyle = MonitorWidgetSettings.Load().TrayStyle ?? "cat";
        LoadAllTrayIcons();
        _trayAnimTimer.Tick += OnTrayAnimTick;
        StartQueueWatcher();
        _monitorMenu.Opened += (_, _) => TrayMenuRenderer.ApplyRoundedRegion(_monitorMenu);
        _monitorMenu.SizeChanged += (_, _) => TrayMenuRenderer.ApplyRoundedRegion(_monitorMenu);

        _startupItem = CreateMenuItem("", OnToggleStartup);
        _startupItem.Checked = LaunchAtStartup.IsEnabled;
        _startupItem.CheckOnClick = false;
        _checkUpdatesItem = CreateMenuItem("", (_, _) => OnCheckUpdatesClicked());
        _starItem = CreateMenuItem("", (_, _) => OpenInBrowser(Constants.GitHubUrl));
        _quitItem = CreateMenuItem("", (_, _) => Quit());

        _menu = new ContextMenuStrip
        {
            AllowTransparency = true,
            DropShadowEnabled = false,
            Renderer = _menuRenderer,
            BackColor = _menuPalette.MenuBackground,
            ForeColor = _menuPalette.Text,
            Padding = new Padding(6),
            ShowCheckMargin = true,
            ShowImageMargin = false,
        };
        _menu.Items.Add(_summaryItem);
        _menu.Items.Add(CreateSeparator());
        _menu.Items.Add(_openDashboardItem);
        _menu.Items.Add(_syncItem);
        _menu.Items.Add(_quotaItem);
        _menu.Items.Add(_monitorItem);
        _menu.Items.Add(_petItem);
        _menu.Items.Add(_petSizeItem);
        _menu.Items.Add(_petCharacterItem);
        _menu.Items.Add(_trayStyleItem);
        _menu.Items.Add(CreateSeparator());
        _menu.Items.Add(_startupItem);
        _menu.Items.Add(_checkUpdatesItem);
        _menu.Items.Add(_starItem);
        _menu.Items.Add(CreateSeparator());
        _menu.Items.Add(_quitItem);
        ApplyLocaleToMenu();
        _menu.Opened += (_, _) => TrayMenuRenderer.ApplyRoundedRegion(_menu);
        _menu.SizeChanged += (_, _) => TrayMenuRenderer.ApplyRoundedRegion(_menu);

        // Re-read the currency every time the menu opens so the cost is always
        // current (belt-and-suspenders alongside the WebView change notification).
        _menu.Opening += (_, _) =>
        {
            RefreshThemeFromDashboard();
            RefreshLocaleFromDashboard();
            RefreshSummary();
            UpdatePetMenuText();
            RebuildCustomPetMenus();
            UpdatePetSizeChecks();
            UpdatePetCharacterChecks();
        };

        _trayIcon = new NotifyIcon
        {
            Icon = LoadTrayIcon(),
            Text = Constants.AppDisplayName,   // tooltip (≤63 chars)
            Visible = true,
            ContextMenuStrip = _menu,
        };
        // Left-click toggles the dashboard, matching the macOS popover.
        _trayIcon.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left) ToggleDashboard();
        };

        _server.StatusChanged += OnServerStatusChanged;
        _server.SyncStarted += OnSyncStarted;
        _server.SyncCompleted += OnSyncCompleted;
        _poller.StatsUpdated += OnStatsUpdated;
        _poller.LimitsUpdated += OnLimitsUpdated;
        _poller.LimitsFailed += () => PostToUi(() => _quotaWindow?.MarkFailed());
        _refreshTimer.Tick += (_, _) => RefreshSummary();
        _syncTimer.Tick += (_, _) => TriggerBackgroundSync();
        _initialSyncTimer.Tick += (_, _) => RunInitialBackgroundSync();
        _refreshTimer.Start();
        _ = _server.EnsureServerRunningAsync();

        // Only explicit user actions check or install updates.
        _updateChecker.Changed += () => PostToUi(() =>
        {
            RefreshUpdateMenuItem();
            PushDashboardNativeSettings();
        });

        // A stored preference (user toggled the pet at least once) always wins;
        // only first launches fall back to the show-on-manual-run default.
        // Deferred onto the dispatcher so it shows once the message pump is running.
        _quotaWindow = new QuotaWidgetWindow(_server, OpenDashboard, _widgetWebViewEnvironment);
        _quotaWindow.EnabledChanged += () => { _quotaItem.Checked = _quotaWindow.Enabled; UpdateLimitsPolling(); PushDashboardPetSettings(); };
        _quotaItem.Checked = _quotaWindow.Enabled;
        if (_quotaWindow.Enabled)
            _uiDispatcher.BeginInvoke(new Action(() => { _quotaWindow.SetEnabled(true); UpdateLimitsPolling(); _poller.RefreshNow(); }));

        _monitorWindow = new MonitorWidgetWindow(OpenDashboard);
        _monitorWindow.MenuRequested += (x, y) => PostToUi(() =>
        {
            if (_monitorWindow is { Enabled: true })
                _monitorMenu.Show(new System.Drawing.Point(x, y));
        });
        _monitorWindow.EnabledChanged += () =>
        {
            _monitorItem.Checked = _monitorWindow.Enabled;
            // Keep the pet page's toggle in step when the tray toggles the pill.
            PushDashboardPetSettings();
        };
        _monitorWindow.IslandModeChanged += () => UpdateMonitorMenuChecks();
        _monitorItem.Checked = _monitorWindow.Enabled;
        _monitorWindow.ApplyTheme(NativeTheme.ResolveIsLight(_themePreference));
        _monitorWindow.ApplyCharacter(PetWindow.CurrentCharacter);
        _monitorWindow.ApplyStyle(_trayStyle, PetWindow.CurrentCharacter);
        if (_monitorWindow.Enabled)
            _uiDispatcher.BeginInvoke(new Action(() => { _monitorWindow.SetEnabled(true); _poller.RefreshNow(); }));

        if (PetWindow.StoredVisible ?? showPetOnLaunch)
        {
            _uiDispatcher.BeginInvoke(new Action(() =>
            {
                EnsurePet();
                _petWindow!.ShowPet();
                _poller.IncludeRichStats = true;   // gather the pet's quip-pool stats
                UpdateLimitsPolling();
                UpdatePetMenuText();
                RefreshSummary();
            }));
        }
    }

    private void UpdateLimitsPolling() => _poller.IncludeLimits = _petWindow?.IsVisible == true || _quotaWindow?.Enabled == true;

    private void SetQuotaEnabled(bool enable)
    {
        _quotaWindow ??= new QuotaWidgetWindow(_server, OpenDashboard, _widgetWebViewEnvironment);
        if (_quotaWindow.Enabled != enable)
        {
            _quotaWindow.SetEnabled(enable);
            _quotaItem.Checked = _quotaWindow.Enabled;
            if (_lastLimitsJson is not null && enable) _quotaWindow.ApplyLimits(_lastLimitsJson);
            UpdateLimitsPolling();
            if (enable) _poller.RefreshNow();
            PushDashboardPetSettings();
        }
    }

    private void ToggleQuota()
    {
        _quotaWindow ??= new QuotaWidgetWindow(_server, OpenDashboard, _widgetWebViewEnvironment);
        _quotaWindow.SetEnabled(!_quotaWindow.Enabled);
        _quotaItem.Checked = _quotaWindow.Enabled;
        if (_lastLimitsJson is not null) _quotaWindow.ApplyLimits(_lastLimitsJson);
        UpdateLimitsPolling();
        if (_quotaWindow.Enabled) _poller.RefreshNow();
        PushDashboardPetSettings();
    }

    private void ToggleMonitor()
    {
        _monitorWindow ??= new MonitorWidgetWindow(OpenDashboard);
        _monitorWindow.SetEnabled(!_monitorWindow.Enabled);
        _monitorItem.Checked = _monitorWindow.Enabled;
        if (_monitorWindow.Enabled)
        {
            // Fill the pill immediately instead of waiting for the next tick,
            // and re-apply the last currency/theme the tray knows about.
            var (symbol, rate) = _summaryCurrency;
            _monitorWindow.ApplyStats(_lastStats, symbol, rate, TokenUnits.UsesChinese);
            _monitorWindow.ApplyTheme(NativeTheme.ResolveIsLight(_themePreference));
            _monitorWindow.ApplyFont(_strings.FontFamily);
            _poller.RefreshNow();
        }
    }

    private ToolStripMenuItem CreateMenuItem(string text, EventHandler onClick)
    {
        return new ToolStripMenuItem(text, null, onClick)
        {
            BackColor = _menuPalette.MenuBackground,
            ForeColor = _menuPalette.Text,
            // No horizontal item padding: WinForms ignores it in the menu width
            // calc but includes it in the item bounds, so it overflows right and
            // pushes submenus away from the parent. The left gutter comes from the
            // framework's check-margin column (ShowCheckMargin) instead.
            Margin = new Padding(0, 1, 0, 1),
            Padding = new Padding(0, 6, 0, 6),
        };
    }

    /// <summary>
    /// Match a submenu / popup to the main menu's chrome: shared custom renderer,
    /// background, and — crucially — the rounded Region + DWM corners (without this
    /// the popup is a square window and the rounded paint leaves jagged corner pixels).
    /// </summary>
    private void StyleSubmenu(ToolStripDropDown dropDown)
    {
        dropDown.Renderer = _menuRenderer;
        dropDown.BackColor = _menuPalette.MenuBackground;
        dropDown.Padding = new Padding(6);   // same inner gutter as the main menu
        // The auto-created submenu defaults to ShowImageMargin=true (a left icon
        // column) — turn it off so its layout matches the top-level menu and our
        // padding / check positioning apply consistently.
        if (dropDown is ToolStripDropDownMenu m)
        {
            m.ShowCheckMargin = true;
            m.ShowImageMargin = false;
        }
        dropDown.Opened += (_, _) => TrayMenuRenderer.ApplyRoundedRegion(dropDown);
        dropDown.SizeChanged += (_, _) => TrayMenuRenderer.ApplyRoundedRegion(dropDown);
    }

    private ToolStripSeparator CreateSeparator()
    {
        return new ToolStripSeparator
        {
            BackColor = _menuPalette.MenuBackground,
            ForeColor = _menuPalette.Border,
            Margin = new Padding(0, 4, 0, 4),
        };
    }

    private void ApplyLocaleToMenu()
    {
        _strings = TrayStrings.For(NativeLocalization.ResolveLocale(_localePreference));
        _updateStrings = UpdateStrings.For(NativeLocalization.ResolveLocale(_localePreference));

        _menuFont?.Dispose();
        _summaryFont?.Dispose();
        _menuFont = new Font(_strings.FontFamily, 9.5f, FontStyle.Regular, GraphicsUnit.Point);
        _summaryFont = new Font(_strings.FontFamily, 9.5f, FontStyle.Bold, GraphicsUnit.Point);

        _menu.Font = _menuFont;
        _summaryItem.Font = _summaryFont;
        _summaryItem.Text = $"{_strings.TodayTitle}: {_strings.NoData}";
        _openDashboardItem.Text = _strings.OpenDashboard;
        _syncItem.Text = _strings.SyncNow;
        _quotaItem.Text = _strings.DesktopQuota;
        _quotaWindow?.ApplyLocale(NativeLocalization.ResolveLocale(_localePreference));
        _monitorItem.Text = _strings.MonitorWidget;
        _monitorWindow?.ApplyFont(_strings.FontFamily);
        _monitorMenu.Font = _menuFont;
        _monitorOpenItem.Text = _strings.OpenDashboard;
        _monitorSyncItem.Text = _strings.SyncNow;
        _monitorIslandModeItem.Text = _strings.IslandModeTop;
        _monitorFloatModeItem.Text = _strings.IslandModeFloat;
        _monitorHideItem.Text = _strings.HideMonitor;
        _trayStyleItem.Text = _strings.TrayIconStyle;
        _trayStyleCat.Text = _strings.TrayStyleRunningCat;
        _trayStyleMascot.Text = _strings.TrayStyleMascot;
        _trayStyleLightning.Text = _strings.TrayStyleLightning;
        UpdateTrayStyleChecks();
        UpdateMonitorMenuChecks();
        UpdatePetMenuText();
        _petSizeItem.Text = _strings.PetSize;
        _petSizeSmall.Text = _strings.SizeSmall;
        _petSizeMedium.Text = _strings.SizeMedium;
        _petSizeLarge.Text = _strings.SizeLarge;
        _petCharacterItem.Text = _strings.PetCharacter;
        _petCharacterClawd.Text = _strings.CharacterClawd;
        _petCharacterSprout.Text = _strings.CharacterSprout;
        _petCharacterByte.Text = _strings.CharacterByte;
        _petCharacterEmber.Text = _strings.CharacterEmber;
        _petCharacterBot.Text = _strings.CharacterBot;
        // Pet right-click context menu.
        _petMenu.Font = _menuFont;
        _petCtxOpen.Text = _strings.OpenDashboard;
        _petCtxSync.Text = _strings.SyncNow;
        _petCtxSizeItem.Text = _strings.PetSize;
        _petCtxSizeSmall.Text = _strings.SizeSmall;
        _petCtxSizeMedium.Text = _strings.SizeMedium;
        _petCtxSizeLarge.Text = _strings.SizeLarge;
        _petCtxCharacterItem.Text = _strings.PetCharacter;
        _petCtxCharacterClawd.Text = _strings.CharacterClawd;
        _petCtxCharacterSprout.Text = _strings.CharacterSprout;
        _petCtxCharacterByte.Text = _strings.CharacterByte;
        _petCtxCharacterEmber.Text = _strings.CharacterEmber;
        _petCtxCharacterBot.Text = _strings.CharacterBot;
        _petCtxClose.Text = _strings.ClosePet;
        UpdatePetSizeChecks();
        UpdatePetCharacterChecks();
        _startupItem.Text = _strings.LaunchAtLogin;
        _starItem.Text = _strings.StarOnGitHub;
        _quitItem.Text = _strings.Quit;
        RefreshUpdateMenuItem();

        ApplyThemeToMenu();

        RefreshSummary();
    }

    private void ApplyThemeToMenu()
    {
        _menuRenderer.SetPalette(_menuPalette);
        _menu.BackColor = _menuPalette.MenuBackground;
        _menu.ForeColor = _menuPalette.Text;

        foreach (ToolStripItem item in _menu.Items)
        {
            item.BackColor = _menuPalette.MenuBackground;
            item.ForeColor = item is ToolStripSeparator
                ? _menuPalette.Border
                : item.Enabled ? _menuPalette.Text : _menuPalette.DisabledText;
        }

        _menu.Invalidate(true);

        // Pet right-click menu shares the renderer; just keep its background in sync
        // (text/hover are painted by the renderer from the current palette).
        if (_petMenu is not null)
        {
            _petMenu.BackColor = _menuPalette.MenuBackground;
            _petMenu.Invalidate(true);
        }
    }

    private void ApplyThemePreference(string preference)
    {
        var normalized = NativeTheme.NormalizePreference(preference);
        var light = NativeTheme.ResolveIsLight(normalized);
        _quotaWindow?.ApplyTheme(light);
        _monitorWindow?.ApplyTheme(light);
        _petWindow?.ApplyTheme(light);
        var nextPalette = TrayMenuRenderer.PaletteFor(NativeTheme.ResolveIsLight(normalized));
        if (_themePreference == normalized && _menuPalette == nextPalette) return;

        _themePreference = normalized;
        _menuPalette = nextPalette;
        NativeTheme.StorePreference(normalized);
        ApplyThemeToMenu();
    }

    private async void RefreshThemeFromDashboard()
    {
        var preference = _dashboard is not null
            ? await _dashboard.ReadThemePreferenceAsync()
            : NativeTheme.CurrentPreference;
        ApplyThemePreference(preference);
    }

    private void OnSystemUserPreferenceChanged(object? sender, UserPreferenceChangedEventArgs e)
    {
        if (e.Category is not (UserPreferenceCategory.Color or UserPreferenceCategory.General)) return;
        PostToUi(RefreshThemeFromDashboard);
    }

    private async void RefreshLocaleFromDashboard()
    {
        var preference = _dashboard is not null
            ? await _dashboard.ReadLocalePreferenceAsync()
            : NativeLocalization.CurrentPreference;
        preference = NativeLocalization.NormalizePreference(preference);
        if (_localePreference == preference) return;

        _localePreference = preference;
        NativeLocalization.StorePreference(preference);
        ApplyLocaleToMenu();
    }

    public void ActivateDashboard() => PostToUi(OpenDashboard);

    private void OpenDashboard()
    {
        EnsureDashboard();
        _dashboard!.ShowDashboard();
    }

    private void ToggleDashboard()
    {
        EnsureDashboard();
        _dashboard!.ToggleDashboard();
    }

    private void TogglePet()
    {
        EnsurePet();
        _petWindow!.TogglePet();
        _petWindow.StoreVisible(_petWindow.IsVisible);
        UpdatePetMenuText();
        // The pet's quip pool needs the heatmap + model-breakdown stats; only gather them
        // (two extra calls per poll) while the pet is actually on screen.
        _poller.IncludeRichStats = _petWindow.IsVisible;
        UpdateLimitsPolling();
        if (_petWindow.IsVisible)
        {
            RefreshSummary();      // push the current numbers right away
            _poller.RefreshNow();  // and fetch the freshest (now incl. rich stats)
        }
        PushDashboardPetSettings();
    }

    private void EnsurePet()
    {
        if (_petWindow is not null) return;
        _petWindow = new PetWindow(_server, _widgetWebViewEnvironment);
        // Right-clicking the pet pops a context menu (open dashboard / size / close).
        _petWindow.ContextMenuRequested += () => PostToUi(ShowPetContextMenu);
    }

    /// <summary>Toggle the menu label between "Show" / "Hide" based on current visibility.</summary>
    private void UpdatePetMenuText()
    {
        var visible = _petWindow?.IsVisible == true;
        _petItem.Text = visible ? _strings.HidePet : _strings.ShowPet;
    }

    /// <summary>Apply the web slider's continuous pet scale (1.27.0 parity with macOS).</summary>
    private void SetPetScale(string? value)
    {
        if (!double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var scale)) return;
        if (_petWindow is not null) _petWindow.ApplyScale(scale);
        else PetWindow.PersistScale(scale);
        UpdatePetSizeChecks(PetScale.NearestSize(scale));
        PushDashboardPetSettings();
    }

    private void SetPetSize(string size)
    {
        var normalized = PetWindow.NormalizeSize(size);
        if (_petWindow is not null) _petWindow.ApplySize(normalized);
        else PetWindow.PersistSize(normalized);
        UpdatePetSizeChecks(normalized);
        PushDashboardPetSettings();
    }

    /// <summary>Tick the active size in both the tray submenu and the pet context menu.</summary>
    private void UpdatePetSizeChecks(string? size = null)
    {
        var s = PetWindow.NormalizeSize(size ?? PetWindow.CurrentSize);
        _petSizeSmall.Checked = s == PetWindow.SizeSmall;
        _petSizeMedium.Checked = s == PetWindow.SizeMedium;
        _petSizeLarge.Checked = s == PetWindow.SizeLarge;
        _petCtxSizeSmall.Checked = s == PetWindow.SizeSmall;
        _petCtxSizeMedium.Checked = s == PetWindow.SizeMedium;
        _petCtxSizeLarge.Checked = s == PetWindow.SizeLarge;
    }

    private void SetPetCharacter(string character)
    {
        var normalized = PetWindow.NormalizeCharacter(character);
        if (_petWindow is not null) _petWindow.ApplyCharacter(normalized);
        else PetWindow.PersistCharacter(normalized);
        // The monitor pill follows the companion's hue so the two floating
        // surfaces read as one feature.
        _monitorWindow?.ApplyCharacter(normalized);
        UpdatePetCharacterChecks(normalized);
        PushDashboardPetSettings();
    }

    private void UpdatePetCharacterChecks(string? character = null)
    {
        var selected = PetWindow.NormalizeCharacter(character ?? PetWindow.CurrentCharacter);
        _petCharacterClawd.Checked = selected == PetWindow.CharacterClawd;
        _petCharacterSprout.Checked = selected == PetWindow.CharacterSprout;
        _petCharacterByte.Checked = selected == PetWindow.CharacterByte;
        _petCharacterEmber.Checked = selected == PetWindow.CharacterEmber;
        _petCharacterBot.Checked = selected == PetWindow.CharacterBot;
        _petCtxCharacterClawd.Checked = selected == PetWindow.CharacterClawd;
        _petCtxCharacterSprout.Checked = selected == PetWindow.CharacterSprout;
        _petCtxCharacterByte.Checked = selected == PetWindow.CharacterByte;
        _petCtxCharacterEmber.Checked = selected == PetWindow.CharacterEmber;
        _petCtxCharacterBot.Checked = selected == PetWindow.CharacterBot;
        foreach (ToolStripItem item in _petCharacterItem.DropDownItems)
        {
            if (item.Tag is string id) ((ToolStripMenuItem)item).Checked = selected == id;
        }
        foreach (ToolStripItem item in _petCtxCharacterItem.DropDownItems)
        {
            if (item.Tag is string id) ((ToolStripMenuItem)item).Checked = selected == id;
        }
    }

    private static IEnumerable<(string Id, string Name)> InstalledCustomPets()
    {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var root = Path.Combine(home, ".tokentracker", "pets");
        var legacyRoot = Path.Combine(home, ".codex", "pets");
        var migrationComplete = File.Exists(Path.Combine(root, ".migrated-v1"));
        // The tray can build its menu before the embedded Node server migrates
        // legacy packages. Keep a read-only fallback until Node writes the marker.
        var roots = migrationComplete ? new[] { root } : new[] { root, legacyRoot };
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var sourceRoot in roots)
        {
            if (!Directory.Exists(sourceRoot)) continue;
            foreach (var directory in Directory.EnumerateDirectories(sourceRoot))
            {
                var id = Path.GetFileName(directory).ToLowerInvariant();
                if (seen.Contains(id) || PetWindow.NormalizeCharacter(id) != id || id is PetWindow.CharacterClawd or PetWindow.CharacterBot or PetWindow.CharacterSprout or PetWindow.CharacterByte or PetWindow.CharacterEmber) continue;
                var manifestPath = Path.Combine(directory, "pet.json");
                var spritesheetPath = Path.Combine(directory, "spritesheet.webp");
                if (!File.Exists(manifestPath) || !File.Exists(spritesheetPath)) continue;
                string name = id;
                try
                {
                    var manifest = JsonNode.Parse(File.ReadAllText(manifestPath))?.AsObject();
                    if (manifest?["id"]?.GetValue<string>()?.ToLowerInvariant() != id) continue;
                    name = manifest?["displayName"]?.GetValue<string>()?.Trim() is { Length: > 0 } displayName
                        ? displayName
                        : id;
                }
                catch { continue; }
                seen.Add(id);
                yield return (id, name);
            }
        }
    }

    private void RebuildCustomPetMenus()
    {
        _petCharacterSprout.Visible = !PetWindow.IsBuiltinCharacterHidden(PetWindow.CharacterSprout);
        _petCharacterByte.Visible = !PetWindow.IsBuiltinCharacterHidden(PetWindow.CharacterByte);
        _petCharacterEmber.Visible = !PetWindow.IsBuiltinCharacterHidden(PetWindow.CharacterEmber);
        _petCtxCharacterSprout.Visible = _petCharacterSprout.Visible;
        _petCtxCharacterByte.Visible = _petCharacterByte.Visible;
        _petCtxCharacterEmber.Visible = _petCharacterEmber.Visible;

        static void RemoveCustom(ToolStripItemCollection items)
        {
            foreach (var item in items.Cast<ToolStripItem>().Where(item => item.Tag is string).ToArray())
                items.Remove(item);
        }
        RemoveCustom(_petCharacterItem.DropDownItems);
        RemoveCustom(_petCtxCharacterItem.DropDownItems);
        foreach (var (id, name) in InstalledCustomPets().OrderBy(pet => pet.Name, StringComparer.CurrentCultureIgnoreCase))
        {
            var trayItem = CreateMenuItem(name, (_, _) => SetPetCharacter(id));
            trayItem.Tag = id;
            _petCharacterItem.DropDownItems.Add(trayItem);
            var contextItem = CreateMenuItem(name, (_, _) => SetPetCharacter(id));
            contextItem.Tag = id;
            _petCtxCharacterItem.DropDownItems.Add(contextItem);
        }
        StyleSubmenu(_petCharacterItem.DropDown);
        StyleSubmenu(_petCtxCharacterItem.DropDown);
    }

    /// <summary>True while the dashboard window is shown (not hidden / minimized).</summary>
    private bool IsDashboardOpen()
        => _dashboard is not null
           && _dashboard.IsVisible
           && _dashboard.WindowState != System.Windows.WindowState.Minimized;

    /// <summary>Flip the pet menu's first item between "Open" and "Close Dashboard".</summary>
    private void UpdatePetDashboardItem()
        => _petCtxOpen.Text = IsDashboardOpen() ? _strings.CloseDashboard : _strings.OpenDashboard;

    /// <summary>Show the pet's right-click context menu at the cursor.</summary>
    private void ShowPetContextMenu()
    {
        UpdatePetMenuText();
        UpdatePetDashboardItem();
        UpdatePetSizeChecks();
        UpdatePetCharacterChecks();
        _petMenu.Show(System.Windows.Forms.Cursor.Position);
    }

    /// <summary>Hide the floating pet (from its context menu) and remember it's closed.</summary>
    private void ClosePet()
    {
        if (_petWindow is null) return;
        _petWindow.HidePet();
        _petWindow.StoreVisible(false);
        _poller.IncludeRichStats = false;   // stop gathering the pet-only stats
        UpdateLimitsPolling();
        UpdatePetMenuText();
        PushDashboardPetSettings();
    }

    private void EnsureDashboard()
    {
        if (_dashboard is not null) return;
        var dashboard = new DashboardWindow(_server);
        _dashboard = dashboard;
        // Re-render the cost when the dashboard reports a currency change (and once
        // it has loaded, so we pick up the user's chosen currency right away), and cache
        // it natively so a future cold-launched pet shows the same unit before the
        // dashboard exists. CurrencyChanged only fires once the page is loaded, so the
        // read here is real (never the transient USD default).
        _dashboard.CurrencyChanged += () => PostToUi(PersistCurrencyFromDashboard);
        _dashboard.LocaleChanged += () => PostToUi(RefreshLocaleFromDashboard);
        _dashboard.ThemeChanged += () => PostToUi(RefreshThemeFromDashboard);
        _dashboard.PetSettingsRequested += () => PostToUi(PushDashboardPetSettings);
        _dashboard.PetSettingChanged += (key, value) => PostToUi(() => ApplyDashboardPetSetting(key, value));
        _dashboard.NativeSettingsRequested += () => PostToUi(PushDashboardNativeSettings);
        _dashboard.NativeSettingChanged += (key, value) => PostToUi(() => ApplyDashboardNativeSetting(key, value));
        _dashboard.NativeActionRequested += name => PostToUi(() => RunDashboardNativeAction(name));
        _dashboard.DashboardDataReady += RunInitialBackgroundSync;
        _dashboard.CloudUsageSyncRequested += ScheduleSignedInSync;
        _dashboard.NotificationRequested += (title, body) => PostToUi(() =>
            _trayIcon.ShowBalloonTip(7000, title, body, ToolTipIcon.Warning));
    }

    /// <summary>
    /// Recreate the visible dashboard WebView after a narrowly classified
    /// disposal race reaches WPF's dispatcher-level handler.
    /// </summary>
    internal bool RecoverDashboardWebView(Exception exception)
    {
        if (_dashboard is null) return false;
        return _dashboard.RecoverFromDispatcherException(exception);
    }

    private void ApplyDashboardPetSetting(string key, string? value)
    {
        switch (key)
        {
            case "visible":
                EnsurePet();
                if (string.Equals(value, "true", StringComparison.OrdinalIgnoreCase))
                {
                    _petWindow!.ShowPet();
                    _petWindow.StoreVisible(true);
                    _poller.IncludeRichStats = true;
                    UpdateLimitsPolling();
                    _poller.RefreshNow();
                }
                else
                {
                    _petWindow!.HidePet();
                    _petWindow.StoreVisible(false);
                    _poller.IncludeRichStats = false;
                    UpdateLimitsPolling();
                }
                UpdatePetMenuText();
                // Echo the applied state back; the size/character cases push inside
                // SetPetSize / SetPetCharacter already, so no unconditional re-push.
                PushDashboardPetSettings();
                break;
            case "size":
                SetPetSize(value ?? PetWindow.SizeMedium);
                break;
            case "petScale":
                SetPetScale(value);
                break;
            case "character":
                SetPetCharacter(value ?? PetWindow.CharacterClawd);
                break;
            case "monitor":
            {
                var enable = string.Equals(value, "true", StringComparison.OrdinalIgnoreCase);
                _monitorWindow?.SetEnabled(enable);
                _monitorItem.Checked = _monitorWindow?.Enabled == true;
                if (_monitorWindow is { Enabled: true })
                {
                    var (symbol, rate) = _summaryCurrency;
                    _monitorWindow.ApplyStats(_lastStats, symbol, rate, TokenUnits.UsesChinese);
                    _monitorWindow.ApplyTheme(NativeTheme.ResolveIsLight(_themePreference));
                    _monitorWindow.ApplyFont(_strings.FontFamily);
                    _poller.RefreshNow();
                }
                PushDashboardPetSettings();
                break;
            }
            case "botColor":
                SetPetBotColor(value ?? "auto");
                break;
            case "actionLock":
                SetPetActionLock(value);
                break;
            case "islandMode":
                SetMonitorIslandMode(string.Equals(value, "true", StringComparison.OrdinalIgnoreCase));
                break;
            case "quota":
                SetQuotaEnabled(string.Equals(value, "true", StringComparison.OrdinalIgnoreCase));
                break;
            case "trayStyle":
                SetTrayStyle(value ?? "cat");
                break;
        }
    }

    private void SetPetBotColor(string colorId)
    {
        if (_petWindow is not null) _petWindow.ApplyBotColor(colorId);
        else PetWindow.PersistBotColor(colorId);
        PushDashboardPetSettings();
    }

    private void SetPetActionLock(string? value)
    {
        if (_petWindow is not null) _petWindow.ApplyActionLock(value);
        else PetWindow.PersistActionLock(value);
        PushDashboardPetSettings();
    }

    private void PushDashboardPetSettings()
    {
        _dashboard?.PushPetSettings(
            _petWindow?.IsVisible == true,
            PetWindow.CurrentSize,
            PetWindow.CurrentScale,
            PetWindow.CurrentCharacter,
            PetWindow.CurrentBotColor,
            _monitorWindow?.Enabled == true,
            PetWindow.CurrentActionLock,
            _monitorWindow?.IslandMode == true,
            _quotaWindow?.Enabled == true,
            _trayStyle);
    }

    /// <summary>Send the Windows-native settings consumed by the dashboard.</summary>
    private void PushDashboardNativeSettings()
    {
        if (_dashboard is null) return;

        string? updateStatus = _updateInstallBusy ? _updateStrings.PreparingInstall : _updateChecker.State switch
        {
            UpdateChecker.UpdateState.Checking => _updateStrings.Checking,
            UpdateChecker.UpdateState.UpdateAvailable => string.Format(
                _updateStrings.UpstreamStatus, _updateChecker.LatestVersion ?? "", _updateChecker.CurrentVersion),
            _ => null,
        };

        _dashboard.PushNativeSettings(new
        {
            platform = "windows",
            launchAtLogin = LaunchAtStartup.IsEnabled,
            // Startup can still be toggled from the tray menu; keep the
            // macOS-specific settings row out of the Windows page.
            launchAtLoginSupported = false,
            updateStatus,
            updateBusy = _updateInstallBusy || _updateChecker.State is UpdateChecker.UpdateState.Checking,
            isSyncing = _isSyncing,
            version = _updateChecker.CurrentVersion,
            // These capabilities are macOS-only. Omitting their controls keeps the
            // Windows settings page focused on features that are actually supported.
            dynamicIslandSupported = false,
            widgetsSupported = false,
        });
    }

    private void ApplyDashboardNativeSetting(string key, object? value)
    {
        switch (key)
        {
            case "launchAtLogin" when value is bool launch:
                if (launch) LaunchAtStartup.Enable();
                else LaunchAtStartup.Disable();
                break;
            case TokenUnits.SettingKey when value is string unitSystem:
                // Display-only preference: persist it, then re-render the tray summary
                // and pet so they pick up 万/亿 vs K/M/B without waiting for a poll.
                TokenUnits.Store(unitSystem);
                RefreshSummary();
                return;
            default:
                return;
        }
        PushDashboardNativeSettings();
    }

    private void RunDashboardNativeAction(string name)
    {
        switch (name)
        {
            case "syncNow":
                _server.TriggerSync();
                break;
            case "checkForUpdates":
                OnCheckUpdatesClicked();
                break;
            case "openAbout":
                OpenInBrowser(Constants.GitHubUrl);
                break;
        }
    }

    /// <summary>
    /// Handle a <c>tokentracker://</c> deep link (forwarded from a second launch, or a
    /// cold start argument). OAuth codes return to their callback page.
    /// </summary>
    public void HandleDeepLink(string url)
    {
        DiagLog($"HandleDeepLink present={!string.IsNullOrEmpty(url)} len={url?.Length ?? 0}");
        if (!NativeReturnUri.TryGetAuthCode(url, out var code))
        {
            DiagLog("HandleDeepLink type=unsupported");
            return;
        }
        var resolved = code;
        DiagLog($"HandleDeepLink type=oauth code.len={resolved.Length}");
        PostToUi(() =>
        {
            EnsureDashboard();
            _dashboard!.HandleAuthCallback(resolved);
        });
    }

    /// <summary>Diagnostics → %LOCALAPPDATA%\TokenTracker\windows-host.log (shared with ServerManager).</summary>
    private static void DiagLog(string message) => Diag.Log("tray", message);

    private void OnToggleStartup(object? sender, EventArgs e)
    {
        LaunchAtStartup.Toggle();
        _startupItem.Checked = LaunchAtStartup.IsEnabled;
    }

    private bool _updateInstallBusy;

    private void OnCheckUpdatesClicked()
    {
        if (_updateInstallBusy) return;
        _ = RunManualCheckAsync();
    }

    private async Task RunManualCheckAsync()
    {
        var outcome = await _updateChecker.CheckAsync(silent: false);
        switch (outcome)
        {
            case UpdateChecker.CheckOutcome.UpdateAvailable:
                if (SignedWindowsUpdate.PublicKey is { Length: > 0 } publicKey &&
                    Environment.ProcessPath is { } executable &&
                    SignedWindowsUpdate.IsInstalled(executable) &&
                    _updateChecker.LatestVersion is { } version)
                {
                    var install = MessageBox.Show(
                        string.Format(_updateStrings.InstallPrompt, version),
                        _updateStrings.UpdateFoundTitle,
                        MessageBoxButtons.YesNo, MessageBoxIcon.Information, MessageBoxDefaultButton.Button2);
                    if (install == DialogResult.Yes)
                        await InstallSignedUpdateAsync(version, executable, publicKey);
                    break;
                }
                var openReleasePage = MessageBox.Show(
                    string.Format(_updateStrings.UpdateFoundPrompt, _updateChecker.LatestVersion, _updateChecker.CurrentVersion),
                    _updateStrings.UpdateFoundTitle,
                    MessageBoxButtons.YesNo, MessageBoxIcon.Information);
                if (openReleasePage == DialogResult.Yes)
                    OpenInBrowser(UpdateReleaseClient.ReleasePageUrl);
                break;
            case UpdateChecker.CheckOutcome.UpToDate:
                MessageBox.Show(
                    string.Format(_updateStrings.UpToDateMessage, _updateChecker.CurrentVersion),
                    _updateStrings.UpToDateTitle,
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                break;
            case UpdateChecker.CheckOutcome.Failed:
                var message = _updateStrings.ErrorMessage;
                if (_updateChecker.ApiRetryAt is { } retryAt && retryAt > DateTimeOffset.UtcNow)
                    message += "\n\n" + string.Format(_updateStrings.ApiRetryAtMessage,
                        retryAt.ToLocalTime().ToString("g", CultureInfo.CurrentCulture));
                message += "\n\n" + _updateStrings.OpenReleasePagePrompt;
                var openOnError = MessageBox.Show(
                    message, _updateStrings.ErrorTitle,
                    MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
                if (openOnError == DialogResult.Yes)
                    OpenInBrowser(UpdateReleaseClient.ReleasePageUrl);
                break;
            // Skipped: nothing to report.
        }
    }

    private async Task InstallSignedUpdateAsync(string version, string executable, string publicKey)
    {
        _updateInstallBusy = true;
        RefreshUpdateMenuItem();
        PushDashboardNativeSettings();
        try
        {
            await SignedWindowsUpdate.DownloadAndLaunchAsync(version, _updateChecker.CurrentVersion, executable, publicKey);
        }
        catch (Exception ex)
        {
            Diag.Log("update", $"signed update could not start: {ex.GetType().Name}");
            var open = MessageBox.Show(
                _updateStrings.InstallError, _updateStrings.ErrorTitle,
                MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
            if (open == DialogResult.Yes) OpenInBrowser(UpdateReleaseClient.ReleasePageUrl);
            return;
        }
        finally
        {
            _updateInstallBusy = false;
            RefreshUpdateMenuItem();
            PushDashboardNativeSettings();
        }
        Diag.Log("update", $"signed update installer launched version={version}");
        Quit();
    }

    private void RefreshUpdateMenuItem()
    {
        if (_updateInstallBusy)
        {
            _checkUpdatesItem.Text = _updateStrings.PreparingInstall;
            _checkUpdatesItem.Enabled = false;
            return;
        }
        switch (_updateChecker.State)
        {
            case UpdateChecker.UpdateState.Checking:
                _checkUpdatesItem.Text = _updateStrings.Checking;
                _checkUpdatesItem.Enabled = false;
                break;
            case UpdateChecker.UpdateState.UpdateAvailable:
                _checkUpdatesItem.Text = string.Format(_updateStrings.UpstreamAvailable, _updateChecker.LatestVersion);
                _checkUpdatesItem.Enabled = true;
                break;
            default: // Idle
                _checkUpdatesItem.Text = _updateStrings.CheckForUpdates;
                _checkUpdatesItem.Enabled = true;
                break;
        }
        _checkUpdatesItem.ForeColor = _checkUpdatesItem.Enabled ? _menuPalette.Text : _menuPalette.DisabledText;
    }

    private void OnServerStatusChanged(ServerManager.ServerStatus status)
    {
        PostToUi(() =>
        {
            if (_server.Status != status) return;
            _petWindow?.ApplyConnected(status == ServerManager.ServerStatus.Running);
            if (status == ServerManager.ServerStatus.Running)
            {
                _poller.Start();   // begin (or resume) polling once the server answers
                _poller.RefreshNow();
                // Give the opening dashboard a chance to draw before a full scan.
                // A hidden dashboard or a missing paint signal still syncs on time.
                _initialSyncTimer.Interval = InitialSyncFallbackMs;
                _initialSyncTimer.Start();
            }
            else
            {
                _initialSyncTimer.Stop();
                _syncTimer.Stop();
                if (status == ServerManager.ServerStatus.Failed)
                {
                    var message = _server.LastError ?? "The local server stopped responding.";
                    _trayIcon.ShowBalloonTip(5000, Constants.AppDisplayName, message, ToolTipIcon.Warning);
                }
            }
        });
    }

    private void RunInitialBackgroundSync()
    {
        if (!_initialSyncTimer.Enabled || _server.Status != ServerManager.ServerStatus.Running
            || !_server.TriggerBackgroundSync()) return;
        _initialSyncTimer.Stop();
        _syncTimer.Start();
    }

    private void ScheduleSignedInSync(DashboardWindow.CloudUsageSyncIntent intent)
    {
        if (_server.Status != ServerManager.ServerStatus.Running || _lastCloudUsageSyncIntent == intent) return;
        if (_server.LastCloudUsageReceipt is { } receipt && receipt.OwnerId == intent.OwnerId
            && receipt.BaseUrl == intent.BaseUrl && receipt.StartedAtMs > intent.CutoffAtMs
            && (intent.DeviceId.Length == 0 || receipt.DeviceId == intent.DeviceId)) return;
        _lastCloudUsageSyncIntent = intent;
        if (_initialSyncTimer.Enabled) return; // an already scheduled first scan covers this account
        _syncTimer.Stop();
        _initialSyncTimer.Interval = SignedInSyncDelayMs;
        _initialSyncTimer.Start();
    }

    private void TriggerBackgroundSync()
    {
        if (_server.Status != ServerManager.ServerStatus.Running) return;
        _server.TriggerBackgroundSync();
    }

    private void OnSyncStarted()
    {
        _isSyncing = true;
        PostToUi(() =>
        {
            _petWindow?.ApplySyncing(true);
            PushDashboardNativeSettings();
        });
    }

    private void OnSyncCompleted()
    {
        _isSyncing = false;
        _poller.RefreshNow(forceAccount: false);
        PostToUi(() =>
        {
            _petWindow?.ApplySyncing(false);
            PushDashboardNativeSettings();
            _dashboard?.PushCloudUsageReceipt();
        });
    }

    private void OnStatsUpdated(UsagePoller.UsageStats stats)
    {
        if (_lastStats != null && stats.TodayTokens > _lastStats.Value.TodayTokens)
        {
            NoteActivity();
        }
        _lastStats = stats;
        PostToUi(RefreshSummary);
    }

    private void OnLimitsUpdated(string limitsJson)
    {
        // The JSON is parsed and safely re-serialized by PetWindow before it is
        // sent into WebView2; this callback only crosses the thread boundary.
        PostToUi(() =>
        {
            _lastLimitsJson = limitsJson;
            _petWindow?.ApplyLimits(limitsJson);
            _quotaWindow?.ApplyLimits(limitsJson);
        });
    }

    /// <summary>Render the today summary into the menu + tooltip, in the user's currency.</summary>
    private void RefreshSummary()
    {
        _summaryRefreshRequested = true;
        if (_summaryRefreshTask is { IsCompleted: false }) return;
        _summaryRefreshTask = RefreshSummaryLoopAsync();
    }

    private async Task RefreshSummaryLoopAsync()
    {
        while (_summaryRefreshRequested)
        {
            _summaryRefreshRequested = false;
            try
            {
                await RefreshSummaryOnceAsync();
            }
            catch (Exception ex)
            {
                // WebView2 can be disposed while a script is in flight. Keep
                // timer/menu callbacks harmless and leave the last summary
                // visible until the next successful pass.
                DiagLog($"RefreshSummary failed: {ex}");
            }
        }
    }

    private Task RefreshSummaryOnceAsync()
    {
        // CurrencyChanged reads once when the value changes or the page loads.
        var (symbol, rate) = _summaryCurrency;
        // Push currency + language to the pet even before the first usage poll lands, so
        // a freshly launched pet never sits in default USD/English until polling finishes
        // (connection state is owned by OnServerStatusChanged).
        _petWindow?.ApplyCurrency(symbol, rate);
        _petWindow?.ApplyLocale(NativeLocalization.ResolveLocale(_localePreference));
        _petWindow?.ApplyTokenUnitSystem(TokenUnits.Current);
        _petWindow?.ApplyLimits(_lastLimitsJson);

        if (_lastStats is not { } s)
        {
            _petWindow?.ApplyStats(default);
            _monitorWindow?.ApplyStats(null, _summaryCurrency.Symbol, _summaryCurrency.Rate, TokenUnits.UsesChinese);
            _summaryItem.Text = $"{_strings.TodayTitle}: {_strings.NoData}";
            return Task.CompletedTask;
        }

        // Feed the floating pet the SAME numbers the tray shows (same poller, same moment).
        _petWindow?.ApplyStats(s);
        _petWindow?.ApplyConnected(_server.Status == ServerManager.ServerStatus.Running);
        _monitorWindow?.ApplyStats(s, _summaryCurrency.Symbol, _summaryCurrency.Rate, TokenUnits.UsesChinese);
        var cost = symbol + (s.TodayCostUsd * rate).ToString("0.00", CultureInfo.InvariantCulture);
        var text = s.TodayTokens <= 0
            ? $"{_strings.TodayTitle}: {_strings.NoData}"
            : $"{_strings.TodayTitle}: {UsagePoller.FormatTokens(s.TodayTokens, TokenUnits.UsesChinese)} {_strings.TokensUnit} · {cost}";

        _summaryItem.Text = text;
        // The tray-icon tooltip stays the app name (set once in the ctor). The floating
        // pet now surfaces live usage, so the hover tooltip no longer mirrors the summary.
        RefreshTrayIconForTheme();
        return Task.CompletedTask;
    }

    /// <summary>Cache the dashboard's current currency natively so a cold-launched pet
    /// (no dashboard WebView yet) can show the right unit. Only called from the
    /// CurrencyChanged handler, where the read reflects a real, loaded value.</summary>
    private void PersistCurrencyFromDashboard()
    {
        _ = PersistCurrencyFromDashboardAsync();
    }

    private async Task PersistCurrencyFromDashboardAsync()
    {
        try
        {
            if (_dashboard is null) return;
            var revision = ++_currencyReadRevision;
            var currency = await _dashboard.ReadCurrencyAsync();
            if (revision != _currencyReadRevision || currency is null) return;
            var (symbol, rate) = currency.Value;
            _summaryCurrency = (symbol, rate);
            Currency.Persist(symbol, rate);
            RefreshSummary();
        }
        catch (Exception ex)
        {
            DiagLog($"PersistCurrency failed: {ex.Message}");
        }
    }

    private void PostToUi(Action action)
    {
        if (_uiDispatcher.HasShutdownStarted || _uiDispatcher.HasShutdownFinished) return;
        if (_uiDispatcher.CheckAccess())
        {
            action();
            return;
        }
        _uiDispatcher.BeginInvoke(action);
    }

    private static void OpenInBrowser(string url)
    {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
        catch { /* ignore */ }
    }

    // ── Tray icon (Clawd mascot, themed to the taskbar) ────────────────

    private bool? _lastIconLight;

    private void LoadAllTrayIcons()
    {
        try
        {
            for (int i = 0; i < 5; i++)
            {
                _catDarkIcons[i] = LoadIconFile($"tray-cat-{i}-onDark.ico");
                _catLightIcons[i] = LoadIconFile($"tray-cat-{i}-onLight.ico");
            }
            _appIcon = LoadIconFile("trayicon.ico");
            _classicLightningDark = LoadIconFile("tray-mascot-onDark.ico");
            _classicLightningLight = LoadIconFile("tray-mascot-onLight.ico");
        }
        catch (Exception ex)
        {
            Diag.Log("tray", $"LoadAllTrayIcons error: {ex.Message}");
        }
    }

    private static Icon? LoadIconFile(string name)
    {
        try
        {
            var path = Path.Combine(AppContext.BaseDirectory, "assets", name);
            if (File.Exists(path)) return new Icon(path);
        }
        catch { /* fall through */ }
        return null;
    }

    private Icon LoadTrayIcon()
    {
        _lastIconLight = IsTaskbarLight();
        if (_trayStyle == "cat")
        {
            _trayAnimTimer.Interval = (DateTime.UtcNow < _sprintUntil) ? 80 : 400;
            _trayAnimTimer.Start();
            var icon = (_lastIconLight.Value ? _catLightIcons : _catDarkIcons)[0];
            return icon ?? _classicLightningDark ?? _appIcon ?? SystemIcons.Application;
        }
        if (_trayStyle == "lightning")
        {
            return (_lastIconLight.Value ? _classicLightningLight : _classicLightningDark) ?? _appIcon ?? SystemIcons.Application;
        }
        return _appIcon ?? (_lastIconLight.Value ? _classicLightningLight : _classicLightningDark) ?? SystemIcons.Application;
    }

    private void SyncTaskbarIcon()
    {
        bool light = IsTaskbarLight();
        _lastIconLight = light;
        if (_trayStyle == "cat")
        {
            if (!_trayAnimTimer.Enabled)
            {
                _trayAnimTimer.Interval = (DateTime.UtcNow < _sprintUntil) ? 80 : 400;
                _trayAnimTimer.Start();
            }
            var icon = (light ? _catLightIcons : _catDarkIcons)[_catFrameIndex] ?? _classicLightningDark ?? _appIcon;
            if (icon != null) _trayIcon.Icon = icon;
            return;
        }
        _trayAnimTimer.Stop();
        if (_trayStyle == "lightning")
        {
            var icon = (light ? _classicLightningLight : _classicLightningDark) ?? _appIcon;
            if (icon != null) _trayIcon.Icon = icon;
        }
        else
        {
            var icon = _appIcon ?? (light ? _classicLightningLight : _classicLightningDark);
            if (icon != null) _trayIcon.Icon = icon;
        }
    }

    private void OnTrayAnimTick(object? sender, EventArgs e)
    {
        if (_trayStyle != "cat")
        {
            _trayAnimTimer.Stop();
            return;
        }
        bool light = IsTaskbarLight();
        _catFrameIndex = (_catFrameIndex + 1) % 5;
        var icon = (light ? _catLightIcons : _catDarkIcons)[_catFrameIndex] ?? _classicLightningDark ?? _appIcon;
        if (icon != null) _trayIcon.Icon = icon;
        int targetInterval = (DateTime.UtcNow < _sprintUntil) ? 80 : 400;
        if (_trayAnimTimer.Interval != targetInterval) _trayAnimTimer.Interval = targetInterval;
    }

    private void NoteActivity()
    {
        _sprintUntil = DateTime.UtcNow.AddSeconds(30);
        _trayAnimTimer.Interval = 80;
        _uiDispatcher.BeginInvoke(new Action(() => _monitorWindow?.NoteActivity()));
    }

    private void StartQueueWatcher()
    {
        try
        {
            var trackerDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".tokentracker", "tracker");
            if (Directory.Exists(trackerDir))
            {
                _queueWatcher = new FileSystemWatcher(trackerDir, "queue.jsonl")
                {
                    NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.FileName,
                    EnableRaisingEvents = true,
                };
                _queueWatcher.Changed += (_, _) => NoteActivity();
                _queueWatcher.Created += (_, _) => NoteActivity();
            }
        }
        catch (Exception ex)
        {
            Diag.Log("tray", $"Queue watcher error: {ex.Message}");
        }
    }

    private void SetTrayStyle(string style)
    {
        _trayStyle = style;
        var s = MonitorWidgetSettings.Load();
        s.TrayStyle = style;
        s.Save();
        UpdateTrayStyleChecks();
        SyncTaskbarIcon();
        _monitorWindow?.ApplyStyle(style, PetWindow.CurrentCharacter);
        PushDashboardPetSettings();
    }

    private void UpdateTrayStyleChecks()
    {
        _trayStyleCat.Checked = _trayStyle == "cat";
        _trayStyleMascot.Checked = _trayStyle == "mascot";
        _trayStyleLightning.Checked = _trayStyle == "lightning";
    }

    private void SetMonitorIslandMode(bool islandMode)
    {
        _monitorWindow?.SetIslandMode(islandMode);
        UpdateMonitorMenuChecks();
        PushDashboardPetSettings();
    }

    private void UpdateMonitorMenuChecks()
    {
        _monitorIslandModeItem.Checked = _monitorWindow?.IslandMode == true;
        _monitorFloatModeItem.Checked = _monitorWindow?.IslandMode == false;
    }

    private void RefreshTrayIconForTheme()
    {
        bool light = IsTaskbarLight();
        if (_lastIconLight == light && _trayStyle != "cat") return;
        SyncTaskbarIcon();
    }

    private static bool IsTaskbarLight()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(
                @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            // SystemUsesLightTheme governs the taskbar/tray; 1 = light, 0/absent = dark.
            return (key?.GetValue("SystemUsesLightTheme") as int?) == 1;
        }
        catch
        {
            return false; // assume dark taskbar (Win11 default)
        }
    }

    private void Quit()
    {
        _quotaWindow?.Shutdown();
        _monitorWindow?.Shutdown();
        _refreshTimer.Stop();
        _initialSyncTimer.Stop();
        _syncTimer.Stop();
        _trayIcon.Visible = false;
        _poller.Dispose();
        _server.StopServer();
        ExitThread();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _trayAnimTimer.Dispose();
            _queueWatcher?.Dispose();
            for (int i = 0; i < 5; i++)
            {
                _catDarkIcons[i]?.Dispose();
                _catLightIcons[i]?.Dispose();
            }
            _appIcon?.Dispose();
            _classicLightningDark?.Dispose();
            _classicLightningLight?.Dispose();
            _refreshTimer.Dispose();
            _initialSyncTimer.Dispose();
            _syncTimer.Dispose();
            _poller.Dispose();
            SystemEvents.UserPreferenceChanged -= OnSystemUserPreferenceChanged;
            _server.Dispose();
            _trayIcon.Dispose();
            _menu.Dispose();
            _petMenu.Dispose();
            _menuFont?.Dispose();
            _summaryFont?.Dispose();
            _dashboard?.Shutdown();   // WPF Window has no Dispose; really close it
            _petWindow?.Shutdown();
            _quotaWindow?.Shutdown();
            _monitorWindow?.Shutdown();
            _monitorMenu?.Dispose();
        }
        base.Dispose(disposing);
    }
}
