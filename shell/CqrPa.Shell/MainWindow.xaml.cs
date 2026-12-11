using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media.Imaging;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Application = System.Windows.Application;
using Forms = System.Windows.Forms;
using KeyEventArgs = System.Windows.Input.KeyEventArgs;
using OpenFileDialog = Microsoft.Win32.OpenFileDialog;

namespace CqrPa.Shell;

public partial class MainWindow : Window
{
    private readonly string _cqrRoot;
    private readonly int _port;
    private readonly ApiProcessHost _api;
    private readonly Thickness _restoredBorderThickness = new(2);
    private readonly WindowPlacementStore _windowPlacement;
    private readonly Dictionary<string, BrowserTab> _browserTabs = new(StringComparer.Ordinal);
    private string _activeBrowserTabId = DefaultBrowserTab;
    private int _browserTabSequence;
    private CoreWebView2Environment? _browserEnv;
    private bool _browserSurfaceAvailable;
    private Rect _browserSurface;
    private Forms.NotifyIcon? _trayIcon;
    private Forms.ContextMenuStrip? _trayMenu;
    private bool _allowExit;
    private bool _exitRequestInFlight;
    private bool _minimizeToTrayOnClose = LoadMinimizeToTrayPreference();
    private (bool Enabled, int IntervalMs) _updateSettings = LoadUpdateSettings();
    private string _shellThemePreference = "system";
    private bool _shellDark;

    private bool _workspaceLoading;

    internal UpdatePollingService? UpdatePolling { get; private set; }

    internal void ConfigureUpdatePolling(UpdatePollingService polling)
    {
        UpdatePolling = polling;
        polling.ApplySettings(_updateSettings.Enabled, _updateSettings.IntervalMs);
    }

    internal string CqrRoot => _cqrRoot;

    internal MainWindow(string cqrRoot, int port, ApiProcessHost api)
    {
        _cqrRoot = cqrRoot;
        _port = port;
        _api = api;
        InitializeComponent();
        InitializeWorkspaceWebView();
        InitializeExternalFileDrop();
        var cachedTheme = LoadShellThemePreference();
        ApplyShellTheme(cachedTheme.Preference, cachedTheme.Dark, persist: false);
        _windowPlacement = new WindowPlacementStore(
            this,
            () => MaximizeWorkArea.IsWorkAreaFilled,
            () => MaximizeWorkArea.GetPersistableBounds(this));
        TrySetWindowIcon();
        SourceInitialized += (_, _) =>
        {
            DarkTitleBar.TryApply(this, _shellDark);
            MaximizeWorkArea.Hook(this, () =>
            {
                MaximizeWorkArea.ApplyChrome(this, RootLayout, _restoredBorderThickness);
                UpdateMaximizeGlyph();
            });

            // Restore before the first frame is rendered. Deferring this work lets the
            // 1100x780 loading surface flash first and can leave that size on screen.
            if (_windowPlacement.ShouldRestoreWorkAreaFilled)
                MaximizeWorkArea.FillWorkArea(this);
        };
        Loaded += (_, _) => _windowPlacement.StartTracking();
        Loaded += OnLoaded;
        Closing += OnWindowClosing;
        Closed += (_, _) => DeleteBrowserCdpPortFile();
        Application.Current.SessionEnding += (_, _) => _allowExit = true;
        LocationChanged += (_, _) => MaximizeWorkArea.OnUserMovedOrResized(this);
        SizeChanged += (_, _) => MaximizeWorkArea.OnUserMovedOrResized(this);
        UpdateMaximizeGlyph();
        MaximizeWorkArea.ApplyChrome(this, RootLayout, _restoredBorderThickness);
    }

    private void PostCloseBehavior() => WebView.CoreWebView2?.PostWebMessageAsJson(
        JsonSerializer.Serialize(new { type = "app.closeBehavior.current", minimizeToTray = _minimizeToTrayOnClose }));

    private void PostUpdateSettings() => WebView.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new
    {
        type = "app.update.settings.current",
        enabled = _updateSettings.Enabled,
        pollIntervalMs = _updateSettings.IntervalMs,
    }));

    private void PostShellTheme() => WebView.CoreWebView2?.PostWebMessageAsJson(
        JsonSerializer.Serialize(new { type = "app.theme.current", preference = _shellThemePreference }));

    private void TrySetWindowIcon()
    {
        var candidates = new[]
        {
            Path.Combine(_cqrRoot, "ui", "assets", "my-agent-app.ico"),
            Path.Combine(AppContext.BaseDirectory, "my-agent-app.ico"),
        };

        foreach (var iconPath in candidates)
        {
            if (!File.Exists(iconPath)) continue;
            try
            {
                Icon = BitmapFrame.Create(new Uri(iconPath, UriKind.Absolute));
                return;
            }
            catch
            {
                /* optional icon */
            }
        }
    }

    private void OnWorkspaceNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (IsWorkspaceUri(e.Uri))
        {
            _workspaceNavigationId = e.NavigationId;
            _workspaceRetryGeneration++;
            return;
        }
        if (IsProviderAuthNoiseUri(e.Uri))
        {
            e.Cancel = true;
            NotifyProviderAuthBlocked(e.Uri);
            return;
        }
        e.Cancel = true;
        _ = OpenInAppBrowserAsync(e.Uri);
    }

    private void OnWorkspaceNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;
        if (IsProviderAuthNoiseUri(e.Uri))
        {
            NotifyProviderAuthBlocked(e.Uri);
            return;
        }
        _ = OpenInAppBrowserAsync(e.Uri);
    }

    private void OnWorkspaceWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var message = JsonDocument.Parse(e.WebMessageAsJson);
            var root = message.RootElement;
            if (!root.TryGetProperty("type", out var typeProperty)) return;
            var type = typeProperty.GetString();
            var url = root.TryGetProperty("url", out var urlProperty) ? urlProperty.GetString() : null;

            switch (type)
            {
                case "inAppBrowser.open":
                case "inAppBrowser.navigate":
                    _ = OpenInAppBrowserAsync(url);
                    break;
                case "inAppBrowser.getState":
                case "inAppBrowser.tab.list":
                    UpdateBrowserState();
                    break;
                case "inAppBrowser.tab.create":
                {
                    var tab = CreateTab(null);
                    ActivateTab(tab.Id);
                    break;
                }
                case "inAppBrowser.tab.close":
                    CloseTab(WorkspaceTabId(root));
                    break;
                case "inAppBrowser.tab.reset":
                    ResetBrowserTab(WorkspaceTabId(root));
                    break;
                case "inAppBrowser.tab.activate":
                    ActivateTab(WorkspaceTabId(root), userInitiated: true);
                    break;
                case "inAppBrowser.tab.takeOver":
                    TakeOverBrowserTab(WorkspaceTabId(root));
                    break;
                case "inAppBrowser.tab.handBack":
                    HandBackBrowserTab(WorkspaceTabId(root));
                    break;
                case "inAppBrowser.devtools":
                    OpenBrowserDevTools(WorkspaceTabId(root));
                    break;
                case "inAppBrowser.tab.return":
                    ReturnFromObservedBrowserTab();
                    break;
                case "inAppBrowser.tab.promote":
                    _ = PromoteBrowserTabAsync(url);
                    break;
                case "inAppBrowser.surface":
                    SetBrowserSurface(root);
                    break;
                case "inAppBrowser.resume":
                    ResumeInAppBrowser(url);
                    break;
                case "inAppBrowser.close":
                    CloseInAppBrowser();
                    break;
                case "inAppBrowser.back":
                {
                    var tab = ActiveTab;
                    if (tab.Core?.CanGoBack == true) tab.Core.GoBack();
                    break;
                }
                case "inAppBrowser.forward":
                {
                    var tab = ActiveTab;
                    if (tab.Core?.CanGoForward == true) tab.Core.GoForward();
                    break;
                }
                case "inAppBrowser.reload":
                {
                    var tab = ActiveTab;
                    if (tab.Core is null) _ = OpenInAppBrowserOnTabAsync(tab, tab.Url, false);
                    else tab.Core.Reload();
                    break;
                }
                case "inAppBrowser.stop":
                    ActiveTab.Core?.Stop();
                    break;
                case "inAppBrowser.openExternal":
                    OpenInDefaultBrowser(url ?? ActiveTab.Core?.Source);
                    break;
                case "app.closeBehavior.get":
                    PostCloseBehavior();
                    break;
                case "app.closeBehavior.set":
                    if (root.TryGetProperty("minimizeToTray", out var minimizeProperty)
                        && minimizeProperty.ValueKind is JsonValueKind.True or JsonValueKind.False)
                        SetMinimizeToTrayOnClose(minimizeProperty.GetBoolean());
                    PostCloseBehavior();
                    break;
                case "app.theme.get":
                    PostShellTheme();
                    break;
                case "app.theme.set":
                {
                    var themePreference = root.TryGetProperty("preference", out var preferenceProperty)
                        ? preferenceProperty.GetString()
                        : null;
                    var resolvedTheme = root.TryGetProperty("resolved", out var resolvedProperty)
                        ? resolvedProperty.GetString()
                        : null;
                    if (themePreference is "system" or "light" or "dark"
                        && resolvedTheme is "light" or "dark"
                        && (themePreference == "system" || themePreference == resolvedTheme))
                    {
                        ApplyShellTheme(themePreference, resolvedTheme == "dark", persist: themePreference != _shellThemePreference);
                        PostShellTheme();
                    }
                    break;
                }
                case "app.notification.show":
                    ShowSystemNotification(root);
                    break;
                case "app.update.check":
                {
                    var manualCheck = root.TryGetProperty("manual", out var manualProperty)
                        && manualProperty.ValueKind is JsonValueKind.True;
                    UpdatePolling?.TriggerFeedCheck(manualCheck);
                    break;
                }
                case "app.update.settings.get":
                    PostUpdateSettings();
                    break;
                case "app.update.settings":
                {
                    var settings = _updateSettings;
                    if (root.TryGetProperty("enabled", out var enabledProperty)
                        && enabledProperty.ValueKind is JsonValueKind.True or JsonValueKind.False)
                        settings.Enabled = enabledProperty.GetBoolean();
                    if (root.TryGetProperty("pollIntervalMs", out var pollProperty)
                        && pollProperty.ValueKind == JsonValueKind.Number && pollProperty.TryGetInt32(out var pollMs)
                        && pollMs is 900_000 or 1_800_000 or 3_600_000)
                    {
                        settings.IntervalMs = pollMs;
                    }
                    if (settings != _updateSettings)
                    {
                        _updateSettings = settings;
                        SaveShellSettings();
                        UpdatePolling?.ApplySettings(settings.Enabled, settings.IntervalMs);
                    }
                    PostUpdateSettings();
                    break;
                }
                case "filePicker.open":
                    // Let WebView2 finish dispatching the message before entering a modal
                    // Win32 loop. Otherwise the picker can be hidden behind custom chrome or
                    // fail to activate while the WebMessageReceived callback is still active.
                    var pickerRequest = root.Clone();
                    _ = Dispatcher.InvokeAsync(
                        () => OpenWorkspaceFilePicker(pickerRequest),
                        System.Windows.Threading.DispatcherPriority.Background);
                    break;
                case "composer.externalDrop.accept":
                    _ = UploadExternalFileDropAsync(root.Clone());
                    break;
                case "composer.externalDrop.reject":
                    RejectExternalFileDrop(root);
                    break;
                case "app.diagnostics.collect":
                    // Leave the WebMessageReceived callback before showing a modal dialog.
                    _ = Dispatcher.InvokeAsync(
                        CollectDiagnosticsInteractive,
                        System.Windows.Threading.DispatcherPriority.Background);
                    break;
                case "preview.detach":
                    var previewMode = root.TryGetProperty("mode", out var modeProperty)
                        ? modeProperty.GetString()
                        : "objects";
                    _ = OpenDetachedPreviewAsync(previewMode);
                    break;
            }
        }
        catch (JsonException)
        {
            // Ignore malformed messages from the workspace surface.
        }
    }

    private async Task OpenDetachedPreviewAsync(string? mode)
    {
        var allowedModes = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "objects", "document", "canvas", "media", "browser",
        };
        var safeMode = mode is not null && allowedModes.Contains(mode) ? mode : "objects";
        var modeLabel = safeMode.ToLowerInvariant() switch
        {
            "document" or "canvas" => "문서",
            "media" => "미디어",
            "browser" => "웹",
            _ => "작업물",
        };
        var preview = new Window
        {
            Title = $"MY Agent · {modeLabel}",
            Width = 960,
            Height = 720,
            MinWidth = 480,
            MinHeight = 320,
            WindowStartupLocation = WindowStartupLocation.CenterOwner,
            Owner = this,
        };
        var webView = new WebView2();
        preview.Background = Brush(_shellDark ? "#15171a" : "#dde1de");
        preview.SourceInitialized += (_, _) => DarkTitleBar.TryApply(preview, _shellDark);
        preview.Content = webView;
        preview.Show();

        var userData = Path.Combine(_cqrRoot, "data", "webview-user-data");
        Directory.CreateDirectory(userData);
        var env = await CoreWebView2Environment.CreateAsync(userDataFolder: userData);
        await webView.EnsureCoreWebView2Async(env);
        webView.DefaultBackgroundColor = WorkspaceBackgroundColor();
        webView.CoreWebView2.Settings.AreDevToolsEnabled = false;
        webView.CoreWebView2.Settings.AreBrowserAcceleratorKeysEnabled = false;
        webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
        webView.CoreWebView2.Navigate($"http://127.0.0.1:{_port}/?preview={Uri.EscapeDataString(safeMode)}");
    }

    private void OpenInDefaultBrowser(string? rawUrl)
    {
        if (!TryNormalizeBrowserUri(rawUrl, out var uri))
        {
            UpdateBrowserState("http 또는 https 주소만 열 수 있습니다.");
            return;
        }

        // Even explicit external open: avoid surprise OpenRouter login chrome during chat.
        if (IsProviderAuthNoiseUri(uri))
        {
            NotifyProviderAuthBlocked(uri);
            return;
        }

        try
        {
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
        }
        catch (Exception ex)
        {
            UpdateBrowserState($"기본 브라우저를 열 수 없습니다: {ex.Message}");
        }
    }

    private bool IsWorkspaceUri(string rawUrl) =>
        Uri.TryCreate(rawUrl, UriKind.Absolute, out var uri)
        && uri.Scheme == Uri.UriSchemeHttp
        && uri.Host == "127.0.0.1"
        && uri.Port == _port;

    /// <summary>
    /// OWUI OpenRouter integration often redirects/popups openrouter.ai for OAuth.
    /// That steals focus during chat/coding — block auto open; configure keys in vault/Manager.
    /// </summary>
    private static bool IsProviderAuthNoiseUri(string? rawUrl)
    {
        if (!Uri.TryCreate(rawUrl?.Trim(), UriKind.Absolute, out var uri)) return false;
        return IsProviderAuthNoiseUri(uri);
    }

    private static bool IsProviderAuthNoiseUri(Uri uri)
    {
        var host = uri.Host.ToLowerInvariant();
        return host == "openrouter.ai"
            || host.EndsWith(".openrouter.ai", StringComparison.Ordinal)
            || host == "openrouter.com"
            || host.EndsWith(".openrouter.com", StringComparison.Ordinal);
    }

    private void NotifyProviderAuthBlocked(string? rawUrl)
    {
        if (Uri.TryCreate(rawUrl?.Trim(), UriKind.Absolute, out var uri))
        {
            NotifyProviderAuthBlocked(uri);
            return;
        }
        UpdateBrowserState("OpenRouter 로그인 창은 자동으로 열지 않습니다. 설정 → 모델·프로바이더에서 API 키를 확인해 주세요.");
    }

    private void NotifyProviderAuthBlocked(Uri uri)
    {
        UpdateBrowserState(
            "OpenRouter 로그인 창은 자동으로 열지 않습니다. 설정 → 모델·프로바이더에서 API 키를 설정해 주세요.");
        if (WebView.CoreWebView2 is null) return;
        var payload = JsonSerializer.Serialize(new
        {
            type = "providerAuth.blocked",
            host = uri.Host,
            url = uri.AbsoluteUri,
            message = "OpenRouter 자동 팝업을 차단했습니다. 설정 → 모델·프로바이더에서 API 키를 확인해 주세요.",
        });
        WebView.CoreWebView2.PostWebMessageAsJson(payload);
    }

    private static bool IsAllowedExternalUri(string? rawUrl) =>
        Uri.TryCreate(rawUrl, UriKind.Absolute, out var uri)
        && (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps);

    private static bool TryNormalizeBrowserUri(string? rawUrl, out Uri uri)
    {
        uri = null!;
        var value = rawUrl?.Trim();
        if (string.IsNullOrWhiteSpace(value)) return false;
        if (!value.Contains("://", StringComparison.Ordinal)) value = $"https://{value}";
        return Uri.TryCreate(value, UriKind.Absolute, out uri)
            && (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps);
    }

    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        StartVisibleBrowserAutomation();
        await LoadWorkspaceAsync();
    }

    private async Task LoadWorkspaceAsync()
    {
        if (_workspaceLoading) return;
        _workspaceLoading = true;
        StartupOverlay.Visibility = Visibility.Visible;
        HideHwndWorkspaceWebViewForOverlay();
        ResetStartupOverlay("내부 실행 엔진을 시작하는 중…");
        var healthFailed = false;
        try
        {
            if (_api.NeedsRestart)
                await Task.Run(() => _api.TryRestartAfterExit());
            var healthy = await _api.WaitForHealthAsync(_api.RecommendedHealthTimeout);
            if (!healthy && _api.OwnedProcessRunning)
            {
                // Slow but alive (large data, AV scan right after boot): keep waiting instead of
                // showing a failure screen while node is about to answer.
                ShellStartupLog.Write($"api: health slow, {_api.DescribeNodeProcess()} — extending wait {ApiProcessHost.SlowStartGrace.TotalSeconds:0}s");
                StartupStatusText.Text = "시작 준비가 평소보다 조금 걸리고 있습니다. 백신 검사나 데이터 확인 중일 수 있으니 잠시만 기다려 주세요…";
                healthy = await _api.WaitForHealthAsync(ApiProcessHost.SlowStartGrace, stopWhenOwnedExited: true);
                if (healthy) ShellStartupLog.Write("api: health ready after extended wait");
            }
            if (!healthy)
            {
                healthFailed = true;
                throw new InvalidOperationException("내부 실행 엔진이 제한 시간 안에 준비되지 않았습니다.");
            }

            StartupStatusText.Text = "화면 구성요소를 준비하는 중…";
            if (WebView.CoreWebView2 is null)
            {
                var userData = Path.Combine(_cqrRoot, "data", "webview-user-data");
                Directory.CreateDirectory(userData);

                var env = await CoreWebView2Environment.CreateAsync(
                    browserExecutableFolder: null,
                    userDataFolder: userData,
                    options: new CoreWebView2EnvironmentOptions());

                await WebView.EnsureCoreWebView2Async(env);
                var initializedCore = WebView.CoreWebView2
                    ?? throw new InvalidOperationException("WebView2 코어를 만들지 못했습니다.");
                initializedCore.Settings.AreDevToolsEnabled = true;
                initializedCore.Settings.AreBrowserAcceleratorKeysEnabled = false;
                initializedCore.Settings.IsStatusBarEnabled = false;
                initializedCore.WebMessageReceived += OnWorkspaceWebMessageReceived;
                initializedCore.NavigationStarting += OnWorkspaceNavigationStarting;
                initializedCore.NavigationCompleted += OnWorkspaceNavigationCompleted;
                initializedCore.NewWindowRequested += OnWorkspaceNewWindowRequested;
                initializedCore.ProcessFailed += OnWorkspaceProcessFailed;
                WebView.DefaultBackgroundColor = WorkspaceBackgroundColor();
                // Explorer/OLE drops are owned by the WPF shell bridge. CompositionControl
                // does not reliably expose external files as DOM File objects on every
                // WebView2 runtime, so enabling both routes would be unreliable and could
                // upload the same drop twice.
                WebView.AllowExternalDrop = false;
            }
            StartupStatusText.Text = "작업 화면을 불러오는 중…";
            // Prepare the right-side browser while its panel is still collapsed.
            // The agent drives it only through the automation pipe (no CDP endpoint).
            await EnsureBrowserAsync(EnsurePrimaryTab());
            var workspaceCore = WebView.CoreWebView2
                ?? throw new InvalidOperationException("WebView2 코어가 준비되지 않았습니다.");
            workspaceCore.Navigate($"http://127.0.0.1:{_port}/");
        }
        catch (Exception ex)
        {
            ShellStartupLog.WriteException("workspace: load failed", ex);
            if (healthFailed)
            {
                ShowApiStartupProblem("MY Agent를 시작하지 못했습니다");
            }
            else if (ex is WebView2RuntimeNotFoundException)
            {
                ShowStartupProblem(
                    "화면 표시 구성요소가 설치되어 있지 않습니다",
                    "MY Agent 화면을 표시하는 Microsoft Edge WebView2 런타임을 찾지 못했습니다.",
                    "「설치 페이지 열기」에서 WebView2 런타임을 설치한 뒤 「다시 시도」를 눌러 주세요.",
                    new ShellProblemAction("설치 페이지 열기", () => Process.Start(new ProcessStartInfo(
                        "https://developer.microsoft.com/microsoft-edge/webview2/") { UseShellExecute = true })));
            }
            else if (ShellProblems.IsDiskLow(_cqrRoot))
            {
                ShowStartupProblem(
                    "화면을 준비하지 못했습니다",
                    $"디스크 여유 공간이 부족합니다 (약 {ShellProblems.FreeDiskMb(_cqrRoot)}MB).",
                    "필요 없는 파일을 정리한 뒤 「다시 시도」를 눌러 주세요.",
                    ShellProblems.DiskCleanupAction());
            }
            else
            {
                ShowStartupProblem(
                    "화면을 준비하지 못했습니다",
                    "화면 표시 구성요소(WebView2)를 시작하지 못했습니다.",
                    "「다시 시도」를 눌러 보고, 반복되면 PC를 다시 시작하거나 기록을 저장해 담당자에게 전달해 주세요.");
            }
        }
        finally
        {
            _workspaceLoading = false;
        }
    }

    private void OpenWorkspaceFilePicker(JsonElement request)
    {
        var requestId = request.TryGetProperty("requestId", out var requestIdProperty)
            ? requestIdProperty.GetString()
            : null;
        var purpose = request.TryGetProperty("purpose", out var purposeProperty)
            ? purposeProperty.GetString()
            : null;
        if (string.IsNullOrWhiteSpace(requestId)) return;
        if (purpose is not ("skillZip" or "organizationModuleZip")) return;

        var dialog = new OpenFileDialog
        {
            Title = purpose == "organizationModuleZip" ? "설치할 조직 모듈 ZIP 선택" : "설치할 스킬 ZIP 선택",
            Filter = "ZIP 압축 파일 (*.zip)|*.zip",
            DefaultExt = ".zip",
            AddExtension = true,
            CheckFileExists = true,
            CheckPathExists = true,
            Multiselect = false,
            DereferenceLinks = true,
        };
        var accepted = dialog.ShowDialog(this) == true;
        var selectedPath = accepted && string.Equals(Path.GetExtension(dialog.FileName), ".zip", StringComparison.OrdinalIgnoreCase)
            ? Path.GetFullPath(dialog.FileName)
            : null;
        var payload = JsonSerializer.Serialize(new
        {
            type = "filePicker.result",
            requestId,
            purpose,
            canceled = selectedPath is null,
            path = selectedPath,
        });
        WebView.CoreWebView2?.PostWebMessageAsJson(payload);
    }

    private void OnWorkspaceNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (sender != WebView.CoreWebView2 || e.NavigationId != _workspaceNavigationId) return;
        if (e.IsSuccess)
        {
            _workspaceNavigationRetries = 0;
            _workspaceRetryGeneration++;
            _startupProblemShown = false;
            StartupOverlay.Visibility = Visibility.Collapsed;
            WebViewElement.Visibility = Visibility.Visible;
            return;
        }
        if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
        var interrupted = e.WebErrorStatus == CoreWebView2WebErrorStatus.ConnectionAborted;
        // Reload may report abort before its replacement navigation starts. Give the
        // replacement a chance; a new navigation invalidates the scheduled retry.
        if (ScheduleWorkspaceNavigationRetry() && interrupted) return;
        ShellStartupLog.Write($"workspace: navigation failed status={e.WebErrorStatus}");
        if (_api.NeedsRestart)
        {
            ShowApiStartupProblem("작업 화면을 불러오지 못했습니다");
            return;
        }
        ShowStartupProblem(
            "작업 화면을 불러오지 못했습니다",
            $"화면 연결에 실패했습니다 ({e.WebErrorStatus}).",
            "다시 시도해 주세요.");
    }

    /// <summary>
    /// WebView2 renderer/GPU/browser process crashes used to leave only a blank or frozen
    /// window. Record kind, reason and exit code so "화면이 하얗게 됐다/멈춘다" is diagnosable.
    /// </summary>
    private void OnWorkspaceProcessFailed(object? sender, CoreWebView2ProcessFailedEventArgs e)
    {
        string detail;
        try
        {
            detail = $"kind={e.ProcessFailedKind} reason={e.Reason} exit_code={e.ExitCode} process={e.ProcessDescription}";
        }
        catch
        {
            detail = $"kind={e.ProcessFailedKind}";
        }
        ShellStartupLog.Write($"webview_process_failed: {detail} {ShellHealthMonitor.DescribeShellProcess()}");
        RecoverFromWorkspaceProcessFailure(e.ProcessFailedKind);
    }

    private void CollectDiagnosticsInteractive()
    {
        var message = ShellDiagnosticsBundle.CreateAndReveal(_cqrRoot);
        System.Windows.MessageBox.Show(this, message, "MY Agent 진단", MessageBoxButton.OK, MessageBoxImage.Information);
    }

    private async void OnStartupRetryClick(object sender, RoutedEventArgs e)
    {
        await RetryWorkspaceAsync();
    }

    private void OnMinimizeClick(object sender, RoutedEventArgs e) =>
        WindowState = WindowState.Minimized;

    private void OnMaximizeClick(object sender, RoutedEventArgs e)
    {
        MaximizeWorkArea.Toggle(this);
        MaximizeWorkArea.ApplyChrome(this, RootLayout, _restoredBorderThickness);
        UpdateMaximizeGlyph();
    }

    private static string TrayPreferencePath => Path.Combine(
        CqrPaths.LocalApplicationData(),
        "MYAgent",
        "shell-settings.json");

    private static string ShellThemePreferencePath => Path.Combine(
        CqrPaths.LocalApplicationData(),
        "MYAgent",
        "shell-theme.json");

    private static (string Preference, bool Dark) LoadShellThemePreference()
    {
        var preference = "system";
        try
        {
            if (File.Exists(ShellThemePreferencePath))
            {
                using var document = JsonDocument.Parse(File.ReadAllText(ShellThemePreferencePath));
                if (document.RootElement.TryGetProperty("preference", out var value))
                {
                    var stored = value.GetString();
                    if (stored is "system" or "light" or "dark") preference = stored;
                }
            }
        }
        catch
        {
            // Fall through to the system preference.
        }

        return (preference, preference == "dark" || (preference == "system" && IsSystemDarkTheme()));
    }

    private static bool IsSystemDarkTheme()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            return key?.GetValue("AppsUseLightTheme") is int value && value == 0;
        }
        catch
        {
            return false;
        }
    }

    private void ApplyShellTheme(string preference, bool dark, bool persist)
    {
        _shellThemePreference = preference;
        _shellDark = dark;
        var colors = dark
            ? new[] { "#15171a", "#1d2024", "#484c52", "#eceff3", "#aeb4bd", "#30353c", "#3a4048", "#263a38", "#70cbbd", "#484c52", "#6b727c" }
            : new[] { "#dde1de", "#f4f5f2", "#adb9b4", "#17211d", "#4f5d57", "#d3dad6", "#c2cbc6", "#d8ebe7", "#0b7068", "#adb9b4", "#63756d" };
        var keys = new[] { "ShellWindowBrush", "ShellTitleBarBrush", "ShellBorderBrush", "ShellTextBrush", "ShellMutedTextBrush", "ShellHoverBrush", "ShellPressedBrush", "ShellAccentSoftBrush", "ShellAccentTextBrush", "ShellProgressTrackBrush", "ShellWindowFrameBrush" };
        for (var index = 0; index < keys.Length; index++) Resources[keys[index]] = Brush(colors[index]);

        var background = Brush(colors[0]);
        foreach (Window window in Application.Current.Windows)
        {
            window.Background = background;
            DarkTitleBar.TryApply(window, dark);
        }
        WebView.DefaultBackgroundColor = WorkspaceBackgroundColor();
        foreach (var tab in _browserTabs.Values)
            if (tab.Core is not null) tab.View.DefaultBackgroundColor = WorkspaceBackgroundColor();

        if (!persist) return;
        try
        {
            var directory = Path.GetDirectoryName(ShellThemePreferencePath);
            if (!string.IsNullOrWhiteSpace(directory)) Directory.CreateDirectory(directory);
            File.WriteAllText(ShellThemePreferencePath, JsonSerializer.Serialize(new { preference }));
        }
        catch
        {
            // The live shell still matches the workspace for this run.
        }
    }

    private static System.Windows.Media.SolidColorBrush Brush(string color) =>
        new((System.Windows.Media.Color)System.Windows.Media.ColorConverter.ConvertFromString(color));

    private System.Drawing.Color WorkspaceBackgroundColor() => _shellDark
        ? System.Drawing.Color.FromArgb(255, 0x15, 0x17, 0x1a)
        : System.Drawing.Color.FromArgb(255, 0xdd, 0xe1, 0xde);

    private static bool LoadMinimizeToTrayPreference()
    {
        try
        {
            if (!File.Exists(TrayPreferencePath)) return true;
            using var document = JsonDocument.Parse(File.ReadAllText(TrayPreferencePath));
            return !document.RootElement.TryGetProperty("minimizeToTrayOnClose", out var value)
                || value.ValueKind != JsonValueKind.False;
        }
        catch
        {
            return true;
        }
    }

    private static (bool Enabled, int IntervalMs) LoadUpdateSettings()
    {
        try
        {
            using var document = JsonDocument.Parse(File.ReadAllText(TrayPreferencePath));
            var root = document.RootElement;
            var enabled = !root.TryGetProperty("updateAutoCheckEnabled", out var autoCheck) || autoCheck.ValueKind != JsonValueKind.False;
            var interval = root.TryGetProperty("updatePollIntervalMs", out var intervalMs)
                && intervalMs.ValueKind == JsonValueKind.Number && intervalMs.TryGetInt32(out var stored)
                && stored is 900_000 or 1_800_000 or 3_600_000 ? stored : UpdatePollingService.DefaultPollMs;
            return (enabled, interval);
        }
        catch { return (true, UpdatePollingService.DefaultPollMs); }
    }

    private void SaveShellSettings()
    {
        try
        {
            var directory = Path.GetDirectoryName(TrayPreferencePath);
            if (!string.IsNullOrWhiteSpace(directory)) Directory.CreateDirectory(directory);
            var temporaryPath = TrayPreferencePath + $".{Environment.ProcessId}.tmp";
            File.WriteAllText(temporaryPath, JsonSerializer.Serialize(new
            {
                minimizeToTrayOnClose = _minimizeToTrayOnClose,
                updateAutoCheckEnabled = _updateSettings.Enabled,
                updatePollIntervalMs = _updateSettings.IntervalMs,
            }));
            File.Move(temporaryPath, TrayPreferencePath, overwrite: true);
        }
        catch
        {
            // The in-memory preference still applies for this run.
        }
    }

    private void SetMinimizeToTrayOnClose(bool enabled)
    {
        _minimizeToTrayOnClose = enabled;
        SaveShellSettings();
        if (enabled) EnsureTrayIcon();
        else DisposeTrayIcon();
    }

    private void EnsureTrayIcon()
    {
        if (_trayIcon is not null) return;

        _trayMenu = new Forms.ContextMenuStrip();
        _trayMenu.Items.Add("MY Agent 열기", null, (_, _) => Dispatcher.Invoke(RestoreFromTray));
        _trayMenu.Items.Add("담당자에게 보낼 기록 저장", null, (_, _) => Dispatcher.Invoke(CollectDiagnosticsInteractive));
        _trayMenu.Items.Add(new Forms.ToolStripSeparator());
        _trayMenu.Items.Add("종료", null, (_, _) => Dispatcher.Invoke(ExitFromTray));

        var icon = !string.IsNullOrWhiteSpace(Environment.ProcessPath)
            ? System.Drawing.Icon.ExtractAssociatedIcon(Environment.ProcessPath)
            : null;
        _trayIcon = new Forms.NotifyIcon
        {
            Text = "MY Agent",
            Icon = icon ?? SystemIcons.Application,
            Visible = true,
        };
        _trayIcon.MouseUp += OnTrayIconMouseUp;
        _trayIcon.DoubleClick += (_, _) => Dispatcher.Invoke(RestoreFromTray);
        _trayIcon.BalloonTipClicked += (_, _) => Dispatcher.Invoke(RestoreFromTray);
    }

    private void OnTrayIconMouseUp(object? sender, Forms.MouseEventArgs e)
    {
        if (e.Button != Forms.MouseButtons.Right || _trayMenu is null) return;
        _trayMenu.Show(Forms.Cursor.Position);
    }

    private void ShowSystemNotification(JsonElement message)
    {
        EnsureTrayIcon();
        if (_trayIcon is null) return;

        var title = message.TryGetProperty("title", out var titleProperty)
            ? titleProperty.GetString() ?? "MY Agent"
            : "MY Agent";
        var body = message.TryGetProperty("message", out var messageProperty)
            ? messageProperty.GetString() ?? string.Empty
            : string.Empty;
        var kind = message.TryGetProperty("kind", out var kindProperty)
            ? kindProperty.GetString()
            : null;

        _trayIcon.BalloonTipTitle = title.Length > 63 ? title[..63] : title;
        _trayIcon.BalloonTipText = body.Length > 255 ? body[..255] : body;
        _trayIcon.BalloonTipIcon = kind is "approval" or "error"
            ? Forms.ToolTipIcon.Warning
            : Forms.ToolTipIcon.Info;
        _trayIcon.ShowBalloonTip(kind == "approval" ? 10_000 : 5_000);
    }

    private void DisposeTrayIcon()
    {
        if (_trayIcon is null) return;
        _trayIcon.Visible = false;
        _trayIcon.MouseUp -= OnTrayIconMouseUp;
        _trayMenu?.Dispose();
        _trayMenu = null;
        _trayIcon.Icon?.Dispose();
        _trayIcon.Dispose();
        _trayIcon = null;
    }

    internal void RestoreFromTray()
    {
        Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        Activate();
        Topmost = true;
        Topmost = false;
        Focus();
    }

    internal void PrepareForUpdateExit()
    {
        // Tray close must not swallow Application.Shutdown during an accepted update.
        _allowExit = true;
        DisposeTrayIcon();
    }

    private void ExitFromTray() => _ = RequestFullExitAsync();

    /// <summary>
    /// Full exit asked by the user (tray 「종료」, or X while "minimize to tray" is off). Live chat
    /// runs are confirmed first and stopped like the stop button, so each keeps a stopped record
    /// and can be continued with 「이어서」; only then is the core process ended (App.OnExit).
    /// </summary>
    private async Task RequestFullExitAsync()
    {
        if (_exitRequestInFlight) return;
        _exitRequestInFlight = true;
        try
        {
            // Never call Close() from inside a Closing handler.
            await Task.Yield();
            if (_api.OwnedProcessRunning)
            {
                var active = await ShellRunStopper.CountActiveRunsDetailAsync(_port);
                var count = active.Total;
                if (count > 0)
                {
                    if (!IsVisible) RestoreFromTray();
                    var scheduled = active.Automation > 0 ? $"(예약 작업 {active.Automation}개 포함)" : "";
                    var answer = System.Windows.MessageBox.Show(
                        this,
                        $"작업 {count}개가 진행 중입니다{scheduled}.\n\n"
                        + "종료하면 진행 중인 작업이 중지되며, 나중에 같은 대화에서 「이어서」로 계속할 수 있습니다.\n\n"
                        + (active.Automation > 0 ? "중지된 예약 작업은 다음 예약 시각에 평소대로 다시 실행됩니다.\n\n" : "")
                        + "지금 종료할까요?",
                        "MY Agent 종료",
                        MessageBoxButton.YesNo,
                        MessageBoxImage.Warning,
                        MessageBoxResult.No);
                    if (answer != MessageBoxResult.Yes) return;
                    IsEnabled = false;
                    Mouse.OverrideCursor = System.Windows.Input.Cursors.Wait;
                    try
                    {
                        var unconfirmed = await ShellRunStopper.StopAllAsync(_port, ShellRunStopper.ConfirmedWaitMs);
                        ShellStartupLog.Write($"exit: user confirmed, stopped {count} chat run(s) (unconfirmed={unconfirmed})");
                    }
                    finally
                    {
                        Mouse.OverrideCursor = null;
                    }
                }
            }
            _allowExit = true;
            DisposeTrayIcon();
            Close();
        }
        finally
        {
            _exitRequestInFlight = false;
        }
    }

    private void OnWindowClosing(object? sender, CancelEventArgs e)
    {
        // User close during normal work hides to tray. Confirmed exits, Windows session end
        // and accepted updates set _allowExit so the process can actually stop.
        if (_allowExit)
        {
            DisposeTrayIcon();
            return;
        }

        e.Cancel = true;
        if (!_minimizeToTrayOnClose)
        {
            // X without tray mode is a full exit: confirm live runs first.
            _ = RequestFullExitAsync();
            return;
        }
        EnsureTrayIcon();
        Hide();
    }

    private void OnCloseClick(object sender, RoutedEventArgs e) => Close();

    private void OnWindowStateChanged(object sender, EventArgs e)
    {
        MaximizeWorkArea.OnStateChanged(this, RootLayout, _restoredBorderThickness);
        UpdateMaximizeGlyph();
    }

    private void UpdateMaximizeGlyph()
    {
        if (MaximizeButton is null) return;
        var maximized = MaximizeWorkArea.IsWorkAreaFilled || WindowState == WindowState.Maximized;
        MaximizeButton.Content = maximized ? "\uE923" : "\uE922";
        MaximizeButton.ToolTip = maximized ? "이전 크기로" : "최대화";
    }
}
