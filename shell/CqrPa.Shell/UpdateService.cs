using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace CqrPa.Shell;

public readonly record struct UpdateDownloadProgress(
    long ReceivedBytes,
    long TotalBytes,
    string Phase);

internal sealed record DownloadedUpdate(
    AvailableUpdate Update,
    string Directory,
    string FeedPath,
    string ZipPath,
    string UpdaterPath);

internal sealed class UpdateTooOldException(string message) : InvalidOperationException(message);

internal sealed class UpdateService
{
    private const int MaxFeedBytes = 1024 * 1024;
    private readonly string _root;
    private readonly Uri _feedUri;
    private readonly string _repository;
    private readonly string _channel;
    private readonly int _currentSequence;
    private readonly string _publicKeyPath;
    private readonly string _installedUpdaterPath;
    private readonly string? _assetUrlTemplate;
    private readonly string? _assetTemplateHost;
    private readonly HttpClient _http;

    private UpdateService(
        string root,
        Uri feedUri,
        string repository,
        string channel,
        int currentSequence,
        string? assetUrlTemplate = null)
    {
        _root = root;
        _feedUri = feedUri;
        _repository = repository;
        _channel = channel;
        _currentSequence = currentSequence;
        _assetUrlTemplate = string.IsNullOrWhiteSpace(assetUrlTemplate) ? null : assetUrlTemplate.Trim();
        _assetTemplateHost = _assetUrlTemplate is null ? null : GetTemplateHost(_assetUrlTemplate);
        _publicKeyPath = Path.Combine(root, "core", "config", "defaults", "update-public.pem");
        _installedUpdaterPath = new[]
        {
            Path.Combine(root, "MYAgent.Updater.exe"),
            Path.Combine(root, "bin", "my-agent", "MYAgent.Updater.exe"),
        }.FirstOrDefault(File.Exists) ?? Path.Combine(root, "MYAgent.Updater.exe");
        _http = new HttpClient(new HttpClientHandler
        {
            AllowAutoRedirect = true,
            MaxAutomaticRedirections = 5,
            AutomaticDecompression = DecompressionMethods.All,
        })
        {
            // Feed checks use a short linked token. Zip download can be hundreds of MB
            // and must not inherit a 10-second HttpClient timeout.
            Timeout = System.Threading.Timeout.InfiniteTimeSpan,
        };
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("MYAgent-Updater/1");
    }

    public static UpdateService? TryCreate(string root)
    {
        if (string.Equals(
                Environment.GetEnvironmentVariable("MY_AGENT_UPDATE_CHECK"),
                "0",
                StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }
        // Per-install opt-out (trial/side-by-side builds): a local marker file disables the
        // core update stream without needing an environment variable or launcher wrapper.
        if (File.Exists(Path.Combine(root, "data", "runtime", "update-check.disabled")))
        {
            return null;
        }
        try
        {
            using var document = JsonDocument.Parse(
                File.ReadAllBytes(Path.Combine(root, "manifest.json")));
            var manifest = document.RootElement;
            var repository = RequireString(manifest, "update_repository");
            var channel = RequireString(manifest, "update_channel");
            var feedUrl = RequireString(manifest, "update_feed_url");
            var currentSequence = manifest.GetProperty("update_sequence").GetInt32();
            if (currentSequence < 1) return null;
            var feedUri = new Uri(feedUrl, UriKind.Absolute);
            if (!string.Equals(feedUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)
                || !IsTrustedFeedHost(feedUri.Host, feedUri.Host))
            {
                return null;
            }
            // Optional per-install asset URL template (placeholders {owner}/{repo}/{repository}/{tag}/{name}).
            // Priority at download time: MY_AGENT_UPDATE_ASSET_URL_TEMPLATE env > manifest template > GitHub default.
            string? assetUrlTemplate = null;
            if (manifest.TryGetProperty("update_asset_url_template", out var templateValue)
                && templateValue.ValueKind == JsonValueKind.String)
            {
                var trimmed = templateValue.GetString()?.Trim();
                if (!string.IsNullOrEmpty(trimmed))
                {
                    if (!trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                    {
                        return null;
                    }
                    assetUrlTemplate = trimmed;
                }
            }
            var service = new UpdateService(root, feedUri, repository, channel, currentSequence, assetUrlTemplate);
            if (!File.Exists(service._publicKeyPath) || !File.Exists(service._installedUpdaterPath))
                return null;
            return service;
        }
        catch
        {
            return null;
        }
    }

    public async Task<AvailableUpdate?> CheckAsync(CancellationToken cancellationToken)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(20));
        using var response = await _http.GetAsync(
            _feedUri,
            HttpCompletionOption.ResponseHeadersRead,
            timeout.Token);
        if (response.StatusCode == HttpStatusCode.NotFound) return null;
        response.EnsureSuccessStatusCode();
        EnsureFeedResponseUri(response.RequestMessage?.RequestUri);
        if (response.Content.Headers.ContentLength is > MaxFeedBytes)
            throw new InvalidDataException("Update feed is too large.");
        var feedBytes = await ReadLimitedAsync(
            await response.Content.ReadAsStreamAsync(timeout.Token),
            MaxFeedBytes,
            timeout.Token);
        var update = UpdateFeedVerifier.Verify(
            feedBytes,
            File.ReadAllText(_publicKeyPath, Encoding.UTF8),
            _repository,
            _channel);
        if (update.Sequence <= _currentSequence) return null;
        if (_currentSequence < update.MinimumSupportedSequence)
        {
            throw new UpdateTooOldException(
                "현재 설치된 버전이 오래되어 자동 업데이트를 지원하지 않습니다. 최신 설치 파일(ZIP)을 내려받아 설치해 주세요.");
        }
        return update;
    }

    public async Task<DownloadedUpdate> DownloadAsync(
        AvailableUpdate update,
        CancellationToken cancellationToken,
        IProgress<UpdateDownloadProgress>? progress = null)
    {
        if (update.Sequence <= _currentSequence)
            throw new InvalidOperationException("Update is not newer than this installation.");
        var downloadUri = BuildReleaseAssetUri(update.Asset);
        var updateDirectory = Path.Combine(
            Path.GetTempPath(),
            "MYAgent",
            "updates",
            $"{update.Sequence}-{Guid.NewGuid():N}");
        Directory.CreateDirectory(updateDirectory);
        var feedPath = Path.Combine(updateDirectory, $"update-feed-{update.Channel}.json");
        var zipPath = Path.Combine(updateDirectory, update.Asset.Name);
        var updaterPath = Path.Combine(updateDirectory, "MYAgent.Updater.exe");
        try
        {
            progress?.Report(new UpdateDownloadProgress(0, update.Asset.Size, "업데이트 파일을 다운로드하는 중…"));
            await File.WriteAllBytesAsync(feedPath, update.FeedBytes, cancellationToken);
            using var response = await _http.GetAsync(
                downloadUri,
                HttpCompletionOption.ResponseHeadersRead,
                cancellationToken);
            response.EnsureSuccessStatusCode();
            EnsureReleaseResponseUri(response.RequestMessage?.RequestUri);
            if (response.Content.Headers.ContentLength is long contentLength
                && contentLength != update.Asset.Size)
            {
                throw new InvalidDataException("Downloaded update size does not match signed feed.");
            }

            await using (var input = await response.Content.ReadAsStreamAsync(cancellationToken))
            await using (var output = new FileStream(
                zipPath,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None,
                bufferSize: 128 * 1024,
                useAsync: true))
            using (var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256))
            {
                var buffer = new byte[128 * 1024];
                long total = 0;
                long lastReported = 0;
                while (true)
                {
                    var read = await input.ReadAsync(buffer, cancellationToken);
                    if (read == 0) break;
                    total = checked(total + read);
                    if (total > update.Asset.Size)
                        throw new InvalidDataException("Downloaded update exceeded its signed size.");
                    hash.AppendData(buffer, 0, read);
                    await output.WriteAsync(buffer.AsMemory(0, read), cancellationToken);
                    if (total - lastReported >= 512 * 1024 || total == update.Asset.Size)
                    {
                        lastReported = total;
                        progress?.Report(new UpdateDownloadProgress(
                            total,
                            update.Asset.Size,
                            "업데이트 파일을 다운로드하는 중…"));
                    }
                }
                if (total != update.Asset.Size)
                    throw new InvalidDataException("Downloaded update size does not match signed feed.");
                var actualHash = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
                if (!FixedEquals(actualHash, update.Asset.Sha256))
                    throw new InvalidDataException("Downloaded update hash does not match signed feed.");
            }

            progress?.Report(new UpdateDownloadProgress(
                update.Asset.Size,
                update.Asset.Size,
                "내려받은 파일을 검증하고 설치를 준비하는 중…"));
            File.Copy(_installedUpdaterPath, updaterPath, overwrite: false);
            return new DownloadedUpdate(
                update,
                updateDirectory,
                feedPath,
                zipPath,
                updaterPath);
        }
        catch
        {
            TryDeleteDirectory(updateDirectory);
            throw;
        }
    }

    public void DiscardDownload(DownloadedUpdate downloaded) => TryDeleteDirectory(downloaded.Directory);

    public Process LaunchUpdater(DownloadedUpdate downloaded)
    {
        var start = new ProcessStartInfo
        {
            FileName = downloaded.UpdaterPath,
            WorkingDirectory = downloaded.Directory,
            UseShellExecute = true,
            CreateNoWindow = true,
        };
        start.ArgumentList.Add("--root");
        start.ArgumentList.Add(_root);
        start.ArgumentList.Add("--feed");
        start.ArgumentList.Add(downloaded.FeedPath);
        start.ArgumentList.Add("--zip");
        start.ArgumentList.Add(downloaded.ZipPath);
        start.ArgumentList.Add("--public-key");
        start.ArgumentList.Add(_publicKeyPath);
        start.ArgumentList.Add("--parent-pid");
        start.ArgumentList.Add(Environment.ProcessId.ToString());
        start.ArgumentList.Add("--restart-exe");
        start.ArgumentList.Add(Path.Combine(_root, "MYAgent.exe"));
        return Process.Start(start)
            ?? throw new InvalidOperationException("Updater.exe를 시작하지 못했습니다.");
    }

    public void LogFailure(string category, Exception error)
    {
        try
        {
            var logDirectory = Path.Combine(_root, "data", "logs");
            Directory.CreateDirectory(logDirectory);
            File.AppendAllText(
                Path.Combine(logDirectory, "update-check.log"),
                $"{DateTimeOffset.UtcNow:O} {category}: {error.GetType().Name}: {error.Message}{Environment.NewLine}",
                new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
        }
        catch
        {
            // Update logging must never block application startup.
        }
    }

    private Uri BuildReleaseAssetUri(UpdateFeedAsset asset)
    {
        var repositoryParts = asset.Repository.Split('/');
        if (repositoryParts.Length != 2)
            throw new InvalidDataException("Signed update repository is invalid.");
        var template = Environment.GetEnvironmentVariable("MY_AGENT_UPDATE_ASSET_URL_TEMPLATE");
        if (string.IsNullOrWhiteSpace(template))
        {
            template = _assetUrlTemplate;
        }
        if (!string.IsNullOrWhiteSpace(template))
        {
            var filled = template
                .Replace("{owner}", Uri.EscapeDataString(repositoryParts[0]), StringComparison.Ordinal)
                .Replace("{repo}", Uri.EscapeDataString(repositoryParts[1]), StringComparison.Ordinal)
                .Replace(
                    "{repository}",
                    $"{Uri.EscapeDataString(repositoryParts[0])}/{Uri.EscapeDataString(repositoryParts[1])}",
                    StringComparison.Ordinal)
                .Replace("{tag}", Uri.EscapeDataString(asset.ReleaseTag), StringComparison.Ordinal)
                .Replace("{name}", Uri.EscapeDataString(asset.Name), StringComparison.Ordinal);
            return new Uri(filled, UriKind.Absolute);
        }
        // Backward-compatible default: GitHub release downloads.
        return new Uri(
            $"https://github.com/{Uri.EscapeDataString(repositoryParts[0])}/"
            + $"{Uri.EscapeDataString(repositoryParts[1])}/releases/download/"
            + $"{Uri.EscapeDataString(asset.ReleaseTag)}/{Uri.EscapeDataString(asset.Name)}");
    }

    private void EnsureFeedResponseUri(Uri? uri)
    {
        if (uri is null
            || !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)
            || !IsTrustedFeedHost(uri.Host, _feedUri.Host))
        {
            throw new InvalidDataException(
                "Update feed redirected outside trusted hosts. Set MY_AGENT_UPDATE_TRUSTED_HOSTS if using a non-GitHub feed.");
        }
    }

    private void EnsureReleaseResponseUri(Uri? uri)
    {
        if (uri is null || !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Update download did not use HTTPS.");
        if (!IsTrustedAssetHost(uri.Host, _feedUri.Host, _assetTemplateHost))
        {
            throw new InvalidDataException(
                "Update download redirected outside trusted hosts. Set MY_AGENT_UPDATE_TRUSTED_HOSTS / MY_AGENT_UPDATE_ASSET_HOSTS.");
        }
    }

    /// <summary>
    /// Host allowlist: configured feed host, optional env lists, GitHub defaults.
    /// Env: MY_AGENT_UPDATE_TRUSTED_HOSTS, MY_AGENT_UPDATE_FEED_HOSTS, MY_AGENT_UPDATE_ASSET_HOSTS (comma-separated; *.suffix ok).
    /// </summary>
    private static bool IsTrustedFeedHost(string host, string configuredFeedHost)
    {
        if (HostEquals(host, configuredFeedHost)) return true;
        if (HostEquals(host, "raw.githubusercontent.com")) return true;
        return HostInEnvList(host, "MY_AGENT_UPDATE_TRUSTED_HOSTS")
            || HostInEnvList(host, "MY_AGENT_UPDATE_FEED_HOSTS");
    }

    private static bool IsTrustedAssetHost(string host, string configuredFeedHost, string? assetTemplateHost = null)
    {
        if (HostEquals(host, configuredFeedHost)) return true;
        if (assetTemplateHost is not null && HostEquals(host, assetTemplateHost)) return true;
        if (HostEquals(host, "github.com")
            || HostEquals(host, "objects.githubusercontent.com")
            || HostEquals(host, "release-assets.githubusercontent.com")
            || host.EndsWith(".githubusercontent.com", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return HostInEnvList(host, "MY_AGENT_UPDATE_TRUSTED_HOSTS")
            || HostInEnvList(host, "MY_AGENT_UPDATE_ASSET_HOSTS");
    }

    private static bool HostEquals(string left, string right) =>
        string.Equals(left, right, StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Extract the lowercase-free host from an absolute URL template that still contains
    /// {placeholder} segments in its path (not valid for System.Uri parsing).
    /// Returns null when the template has no usable scheme://host prefix.
    /// </summary>
    private static string? GetTemplateHost(string template)
    {
        var schemeIndex = template.IndexOf("://", StringComparison.Ordinal);
        if (schemeIndex < 0) return null;
        var authorityStart = schemeIndex + 3;
        var slashIndex = template.IndexOf('/', authorityStart);
        var authority = slashIndex >= 0
            ? template[authorityStart..slashIndex]
            : template[authorityStart..];
        var atIndex = authority.LastIndexOf('@');
        if (atIndex >= 0) authority = authority[(atIndex + 1)..];
        var colonIndex = authority.IndexOf(':');
        if (colonIndex >= 0) authority = authority[..colonIndex];
        return authority.Length == 0 ? null : authority;
    }

    private static bool HostInEnvList(string host, string envName)
    {
        var raw = Environment.GetEnvironmentVariable(envName);
        if (string.IsNullOrWhiteSpace(raw)) return false;
        foreach (var part in raw.Split(new[] { ',', ';', ' ' }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            if (HostMatchesPattern(host, part)) return true;
        }
        return false;
    }

    private static bool HostMatchesPattern(string host, string pattern)
    {
        if (string.IsNullOrWhiteSpace(pattern)) return false;
        if (pattern.StartsWith("*.", StringComparison.Ordinal) || pattern.StartsWith('.'))
        {
            var suffix = pattern.StartsWith("*.", StringComparison.Ordinal) ? pattern[1..] : pattern;
            return HostEquals(host, suffix.TrimStart('.'))
                || host.EndsWith(suffix, StringComparison.OrdinalIgnoreCase);
        }
        return HostEquals(host, pattern)
            || host.EndsWith("." + pattern, StringComparison.OrdinalIgnoreCase);
    }

    private static async Task<byte[]> ReadLimitedAsync(
        Stream input,
        int limit,
        CancellationToken cancellationToken)
    {
        using var output = new MemoryStream();
        var buffer = new byte[16 * 1024];
        while (true)
        {
            var read = await input.ReadAsync(buffer, cancellationToken);
            if (read == 0) break;
            if (output.Length + read > limit)
                throw new InvalidDataException("Update feed exceeded its size limit.");
            output.Write(buffer, 0, read);
        }
        return output.ToArray();
    }

    private static bool FixedEquals(string left, string right) =>
        CryptographicOperations.FixedTimeEquals(
            Encoding.ASCII.GetBytes(left.ToLowerInvariant()),
            Encoding.ASCII.GetBytes(right.ToLowerInvariant()));

    private static string RequireString(JsonElement element, string name)
    {
        if (!element.TryGetProperty(name, out var value)
            || value.ValueKind != JsonValueKind.String
            || string.IsNullOrWhiteSpace(value.GetString()))
        {
            throw new InvalidDataException($"{name} is missing from manifest.json.");
        }
        return value.GetString()!;
    }

    private static void TryDeleteDirectory(string directory)
    {
        try
        {
            if (Directory.Exists(directory)) Directory.Delete(directory, recursive: true);
        }
        catch
        {
            // Temp cleanup is best effort.
        }
    }
}
